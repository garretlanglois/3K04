/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issues:
 *   #38 [HMS-NFR-010] Adding of ADCs
 *       https://github.com/garretlanglois/3K04/issues/38
 *   #21 [HMS-FR-017] ADC Registry
 *       https://github.com/garretlanglois/3K04/issues/21
 * Purpose: Verifies HMS-NFR-010: "Adding or replacing ADCs shall require
 * only an edit to the ADC registry. No source code shall be modified and
 * no restart shall occur."
 *
 * Verification from #38: "Given 10 running ADCs, a new ADC is registered
 * from the dashboard; once it starts sending heartbeats the dashboard tracks
 * it within one T_HB. No source change or restart is required."
 *
 * The test runs the real ZeroMQ proxy and HMS link with 10 fake ADCs
 * sending heartbeats, then registers an 11th through the registry (the same
 * function the Cabinets page calls) and checks the dashboard data tracks it
 * within T_HB, while the same link and database connection keep running.
 * It also replaces an ADC (register a new one, retire the old one) and
 * checks the registry rules from #21. Heartbeats are sent every second
 * rather than every 10 s to keep the test short.
 * Uses a temporary database file. Run with: npm test
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";
import { Dealer, Proxy, Router } from "zeromq";
import type { SessionUser } from "../lib/accounts/auth";
import { DASHBOARD_REFRESH_MS, T_HB_SECONDS } from "../conf/constants";

const RUNNING = Array.from(
  { length: 10 },
  (_, i) => `ADC-${String(i + 1).padStart(2, "0")}`,
);
const HEARTBEAT_EVERY_MS = 1000;
const WAIT_MS = 8000;

let tempDir: string;
let proxy: Proxy;
let proxyRun: Promise<void>;
let db: Database;
let registry: typeof import("../lib/adc/registry");
let cabinets: typeof import("../lib/dashboard/cabinets");
let alarms: typeof import("../lib/dashboard/alarms");
let stopAdcLink: () => Promise<void>;
let closeDb: () => Promise<void>;
let getDb: () => Promise<Database>;
let admin: SessionUser;
let nurse: SessionUser;
const adcs = new Map<string, FakeAdc>();

// One fake ADC: a DEALER socket whose routing ID is its cabinet ID.
class FakeAdc {
  socket: Dealer;
  private timer?: ReturnType<typeof setInterval>;
  private count = 0;

  constructor(
    readonly cabinetId: string,
    endpoint: string,
  ) {
    this.socket = new Dealer({
      routingId: cabinetId,
      receiveTimeout: WAIT_MS,
      linger: 0,
    });
    this.socket.connect(endpoint);
  }

  async send(type: string, payload?: object): Promise<void> {
    // Signed with the key the registry gave this cabinet (INT-NFR-001).
    const registered = await db.get(
      "SELECT credential_ref FROM cabinets WHERE cabinet_id = ?",
      this.cabinetId,
    );
    return this.socket.send(
      JSON.stringify({
        message_id: `${this.cabinetId}-${type}-${++this.count}`,
        message_type: type,
        protocol_version: 1,
        occurred_at: Math.floor(Date.now() / 1000),
        credential: registered?.credential_ref,
        ...(payload ? { payload } : {}),
      }),
    );
  }

  async reply(): Promise<{
    message_type: string;
    payload: Record<string, unknown>;
  }> {
    const [frame] = await this.socket.receive();
    return JSON.parse(frame.toString());
  }

  startHeartbeats(): void {
    void this.send("HEARTBEAT");
    this.timer = setInterval(
      () => void this.send("HEARTBEAT"),
      HEARTBEAT_EVERY_MS,
    );
  }

  close(): void {
    clearInterval(this.timer);
    this.socket.close();
  }
}

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "hms-adding-adcs-test-"));

  const router = new Router();
  router.handover = true;
  proxy = new Proxy(router, new Dealer());
  await proxy.frontEnd.bind("tcp://127.0.0.1:*");
  await proxy.backEnd.bind("tcp://127.0.0.1:*");
  proxyRun = proxy.run();

  process.env.DB_FILE = path.join(tempDir, "hms-adding-adcs-test.db");
  process.env.ZMQ_PROXY_ENDPOINT = proxy.backEnd.lastEndpoint!;

  const dbModule = await import("../lib/db");
  const link = await import("../lib/adc/adcLink");
  const auth = await import("../lib/accounts/auth");
  registry = await import("../lib/adc/registry");
  cabinets = await import("../lib/dashboard/cabinets");
  alarms = await import("../lib/dashboard/alarms");
  getDb = dbModule.getDb;
  closeDb = dbModule.closeDb;
  stopAdcLink = link.stopAdcLink;
  db = await getDb();

  admin = await signIn(auth, "it.admin", "IT_ADMIN");
  nurse = await signIn(auth, "ward.nurse", "NURSE");

  // The 10 running ADCs, registered through the registry like any other.
  for (const cabinetId of RUNNING) {
    await registry.registerCabinet(admin, {
      cabinetId,
      newWardName: "Ward 4B",
    });
  }
  link.startAdcLink();
  for (const cabinetId of RUNNING) {
    const adc = new FakeAdc(cabinetId, proxy.frontEnd.lastEndpoint!);
    adcs.set(cabinetId, adc);
    adc.startHeartbeats();
  }
  await waitFor(async () => {
    const { cabinets: list } = await cabinets.getCabinetOverview();
    return (
      list.filter((c) => c.connection === "ONLINE").length === RUNNING.length
    );
  });
}, 30_000);

afterAll(async () => {
  for (const adc of adcs.values()) adc.close();
  await stopAdcLink?.();
  proxy?.terminate();
  await proxyRun;
  await closeDb?.();
  rmSync(tempDir, { recursive: true, force: true });
});

async function signIn(
  auth: typeof import("../lib/accounts/auth"),
  username: string,
  role: string,
): Promise<SessionUser> {
  await auth.createUser({ username, password: "Test-Password-2026", role });
  const result = await auth.login(username, "Test-Password-2026");
  if (!result.ok) throw new Error(`Could not sign in ${username}`);
  return result.user;
}

async function waitFor(check: () => Promise<boolean>): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < WAIT_MS) {
    if (await check()) return Date.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Condition not met within ${WAIT_MS} ms`);
}

async function overviewOf(cabinetId: string) {
  const { cabinets: list } = await cabinets.getCabinetOverview();
  return list.find((c) => c.cabinetId === cabinetId);
}

function linkSocket(): unknown {
  return (globalThis as { hmsAdcLink?: { socket: unknown } }).hmsAdcLink
    ?.socket;
}

describe("#38 HMS-NFR-010: Adding of ADCs", () => {
  test("a heartbeat from an ADC that isn't registered yet is rejected", async () => {
    const adc = new FakeAdc("ADC-11", proxy.frontEnd.lastEndpoint!);
    adcs.set("ADC-11", adc);

    await adc.send("HEARTBEAT");
    const reply = await adc.reply();
    expect(reply.message_type).toBe("NACK");
    expect(reply.payload).toMatchObject({
      error_code: "DATA_ERROR",
      error: "Cabinet ADC-11 is not registered.",
    });
    expect(await overviewOf("ADC-11")).toBeUndefined();
  });

  test("with 10 ADCs running, a new ADC is registered and tracked within one T_HB, with no restart", async () => {
    // The running link and database connection, to show neither restarts.
    const socketBefore = linkSocket();
    const dbBefore = await getDb();

    await registry.registerCabinet(admin, {
      cabinetId: "ADC-11",
      newWardName: "Ward 4B",
    });
    // Listed straight away, as Offline until it sends a valid message.
    expect((await overviewOf("ADC-11"))?.connection).toBe("OFFLINE");

    adcs.get("ADC-11")!.startHeartbeats();
    const trackedAfterMs = await waitFor(
      async () => (await overviewOf("ADC-11"))?.connection === "ONLINE",
    );

    // The dashboard reloads every DASHBOARD_REFRESH_MS, so in the worst
    // case it shows the new ADC that much later than the data has it.
    expect(trackedAfterMs + DASHBOARD_REFRESH_MS).toBeLessThan(
      T_HB_SECONDS * 1000,
    );
    expect(await overviewOf("ADC-11")).toMatchObject({
      wardName: "Ward 4B",
      connection: "ONLINE",
    });

    // The other 10 stayed online, and nothing restarted.
    const { cabinets: list } = await cabinets.getCabinetOverview();
    expect(list.filter((c) => c.connection === "ONLINE")).toHaveLength(11);
    expect(linkSocket()).toBe(socketBefore);
    expect(await getDb()).toBe(dbBefore);
  });

  test("an ADC is replaced with registry edits only: register the new one, retire the old one", async () => {
    // Give ADC-03 an active alarm, so we can check it leaves that list too.
    const old = adcs.get("ADC-03")!;
    await old.send("ALARM", {
      alarm_id: "ADC-03-door",
      type: "DOOR_AJAR",
      severity: "WARNING",
    });
    expect((await old.reply()).message_type).toBe("ACK");
    await waitFor(async () =>
      (await alarms.getActiveAlarms()).alarms.some(
        (a) => a.alarmId === "ADC-03-door",
      ),
    );

    await registry.registerCabinet(admin, {
      cabinetId: "ADC-03B",
      newWardName: "ICU",
    });
    const replacement = new FakeAdc("ADC-03B", proxy.frontEnd.lastEndpoint!);
    adcs.set("ADC-03B", replacement);
    replacement.startHeartbeats();
    await registry.retireCabinet(admin, "ADC-03");

    // The replacement is tracked; the old one is gone from every list.
    await waitFor(
      async () => (await overviewOf("ADC-03B"))?.connection === "ONLINE",
    );
    expect(await overviewOf("ADC-03")).toBeUndefined();
    expect(
      (await alarms.getActiveAlarms()).alarms.map((a) => a.alarmId),
    ).not.toContain("ADC-03-door");

    // The old ADC's messages are now rejected, but its history is kept.
    const reply = await old.reply();
    expect(reply.message_type).toBe("NACK");
    const { count } = (await db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM received_messages WHERE cabinet_id = 'ADC-03'",
    ))!;
    expect(count).toBeGreaterThan(0);

    const { cabinets: listed } = await registry.getRegistry();
    expect(listed.find((c) => c.cabinetId === "ADC-03")).toMatchObject({
      active: false,
      retiredAt: expect.any(Number),
    });
  });

  test("moving an ADC to another ward shows on the dashboard", async () => {
    const { wards } = await registry.getRegistry();
    const icu = wards.find((w) => w.name === "ICU")!;
    await registry.changeCabinetWard(admin, {
      cabinetId: "ADC-05",
      wardId: icu.wardId,
    });
    expect((await overviewOf("ADC-05"))?.wardName).toBe("ICU");
  });
});

describe("#21 HMS-FR-017: ADC Registry rules", () => {
  test("registering a cabinet ID that's already registered is rejected", async () => {
    // Cabinet IDs are compared without regard to case.
    for (const cabinetId of ["ADC-01", "adc-01"]) {
      await expect(
        registry.registerCabinet(admin, { cabinetId, newWardName: "Ward 4B" }),
      ).rejects.toThrow(`${cabinetId} is already registered.`);
    }
  });

  test("a retired cabinet ID can't be registered again", async () => {
    await expect(
      registry.registerCabinet(admin, {
        cabinetId: "ADC-03",
        newWardName: "ICU",
      }),
    ).rejects.toThrow(/was retired/);
  });

  test("only IT Admins can edit the registry; others are refused and logged as ACCESS_DENIED", async () => {
    await expect(
      registry.registerCabinet(nurse, {
        cabinetId: "ADC-99",
        newWardName: "ICU",
      }),
    ).rejects.toThrow(registry.AccessDeniedError);
    await expect(registry.retireCabinet(nurse, "ADC-01")).rejects.toThrow(
      registry.AccessDeniedError,
    );

    expect(await overviewOf("ADC-99")).toBeUndefined();
    expect((await overviewOf("ADC-01"))?.connection).toBe("ONLINE");
    const denied = await db.all(
      `SELECT user_id, target_id, outcome FROM user_action_logs
       WHERE action = 'ACCESS_DENIED' ORDER BY log_id`,
    );
    expect(denied).toEqual([
      { user_id: nurse.userId, target_id: "ADC-99", outcome: "DENIED" },
      { user_id: nurse.userId, target_id: "ADC-01", outcome: "DENIED" },
    ]);
  });

  test("every registry edit is logged with who made it", async () => {
    const edits = await db.all<{ action: string; user_id: string }[]>(
      `SELECT action, user_id FROM user_action_logs
       WHERE action IN ('ADC_REGISTERED', 'ADC_RETIRED', 'ADC_WARD_CHANGED', 'WARD_CREATED')`,
    );
    const counts = edits.reduce<Record<string, number>>((acc, e) => {
      acc[e.action] = (acc[e.action] ?? 0) + 1;
      return acc;
    }, {});
    // 10 running + ADC-11 + ADC-03B; two new wards; one retire; one move.
    expect(counts).toEqual({
      ADC_REGISTERED: 12,
      WARD_CREATED: 2,
      ADC_RETIRED: 1,
      ADC_WARD_CHANGED: 1,
    });
    expect(edits.every((e) => e.user_id === admin.userId)).toBe(true);
  });
});

/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issue: #8 [HMS-FR-004] Display Alarms
 *   https://github.com/garretlanglois/3K04/issues/8
 * Purpose: Verifies HMS-FR-004: "The HMS shall display alarms received
 * from any ADC registered to the HMS within T_ALARM of receiving the
 * message. The HMS shall display the cabinet ID, the hospital ward, the
 * type of the alarm, the severity of the alarm, the timestamp at which the
 * alarm occurred, and the state of the ADC."
 *
 * Verification from the issue:
 * - "Given an open dashboard, when the HMS receives an alarm from a
 *   registered ADC, then it displays the required fields within T_ALARM
 *   (10 s)."
 * - "Each alarm shows: cabinet ID, hospital ward, alarm type, severity,
 *   timestamp of occurrence, and ADC state."
 * - "Alarms are ordered by severity, then event timestamp, with the most
 *   severe first (see HMS-NFR-003)."
 *
 * Fake ADCs send ALARM messages through a ZeroMQ proxy to the HMS. The test
 * reads the active alarm list the dashboard shows (lib/dashboard/alarms.ts). The
 * dashboard reloads that list every DASHBOARD_REFRESH_MS, so an alarm is
 * on screen within the time to store it plus one reload, which must be
 * within T_ALARM. Uses its own proxy and a temporary database file.
 * Run with: npm test
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";
import { Dealer, Proxy, Router } from "zeromq";
import { DASHBOARD_REFRESH_MS, T_ALARM_MS } from "../conf/constants";

const WARD_ID = "WARD-3C";
const WARD_NAME = "Ward 3C";
const ADC_A = "ADC-A1";
const ADC_B = "ADC-B1";

let tempDir: string;
let proxy: Proxy;
let proxyRun: Promise<void>;
let db: Database;
let alarms: typeof import("../lib/dashboard/alarms");
let stopAdcLink: () => Promise<void>;
let closeDb: () => Promise<void>;
const sockets: Dealer[] = [];

const now = () => Math.floor(Date.now() / 1000);
let counter = 0;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "hms-alarm-test-"));

  // Proxy: ADCs connect to the ROUTER, the HMS connects to the DEALER.
  const router = new Router();
  router.handover = true;
  proxy = new Proxy(router, new Dealer());
  await proxy.frontEnd.bind("tcp://127.0.0.1:*");
  await proxy.backEnd.bind("tcp://127.0.0.1:*");
  proxyRun = proxy.run();

  // config.ts reads these when the HMS modules are first imported.
  process.env.DB_FILE = path.join(tempDir, "hms-alarm-test.db");
  process.env.ZMQ_PROXY_ENDPOINT = proxy.backEnd.lastEndpoint!;

  const dbModule = await import("../lib/db");
  const linkModule = await import("../lib/adc/adcLink");
  alarms = await import("../lib/dashboard/alarms");
  closeDb = dbModule.closeDb;
  stopAdcLink = linkModule.stopAdcLink;

  db = await dbModule.getDb();
  const t = now() - 3600;
  await db.run(
    "INSERT INTO wards (ward_id, name) VALUES (?, ?)",
    WARD_ID,
    WARD_NAME,
  );
  for (const cabinetId of [ADC_A, ADC_B]) {
    await db.run(
      `INSERT INTO cabinets (cabinet_id, ward_id, registered_at, credential_ref)
       VALUES (?, ?, ?, 'test-key')`,
      cabinetId,
      WARD_ID,
      t,
    );
  }
  linkModule.startAdcLink();
});

afterAll(async () => {
  for (const socket of sockets) socket.close();
  await stopAdcLink?.();
  proxy?.terminate();
  await proxyRun;
  await closeDb?.();
  rmSync(tempDir, { recursive: true, force: true });
});

// A fake ADC; its routing ID is its cabinet ID.
function connectAdc(cabinetId: string): Dealer {
  const socket = new Dealer({
    routingId: cabinetId,
    receiveTimeout: 5000,
    sendTimeout: 5000,
    linger: 0,
  });
  socket.connect(proxy.frontEnd.lastEndpoint!);
  sockets.push(socket);
  return socket;
}

// Sends a message from a fake ADC.
async function post(
  adc: Dealer,
  type: string,
  payload?: object,
): Promise<void> {
  await adc.send(
    JSON.stringify({
      message_id: `${type}-${++counter}`,
      message_type: type,
      protocol_version: 1,
      occurred_at: now(),
      credential: "test-key",
      payload,
    }),
  );
}

// Sends an ALARM and returns the HMS reply (ACK or NACK).
async function sendAlarm(
  adc: Dealer,
  payload: object,
): Promise<{ message_type: string }> {
  await post(adc, "ALARM", payload);
  const [frame] = await adc.receive();
  return JSON.parse(frame.toString());
}

// Waits until the dashboard's alarm list includes the alarm.
async function waitForAlarm(alarmId: string) {
  const deadline = Date.now() + T_ALARM_MS;
  while (Date.now() < deadline) {
    const found = (await alarms.getActiveAlarms()).alarms.find(
      (a) => a.alarmId === alarmId,
    );
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${alarmId} was not listed within ${T_ALARM_MS} ms`);
}

describe("#8 HMS-FR-004: Display Alarms", () => {
  test("an alarm from a registered ADC is listed within T_ALARM with every required field", async () => {
    const adc = connectAdc(ADC_A);
    // The ADC reports Fault mode before its alarm. STATUS gets no reply,
    // so wait until it's stored.
    await post(adc, "STATUS", { mode: "FAULT" });
    while (
      !(await db.get("SELECT 1 FROM cabinet_status WHERE mode = 'FAULT'"))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const raisedAt = now() - 2;
    const sentAt = Date.now();
    const reply = await sendAlarm(adc, {
      alarm_id: "ALM-DRAWER-1",
      type: "DRAWER_OPEN_TIMEOUT",
      severity: "CRITICAL",
      raised_at: raisedAt,
    });
    expect(reply.message_type).toBe("ACK");

    const alarm = await waitForAlarm("ALM-DRAWER-1");
    // Stored and listed, plus at most one dashboard reload.
    expect(Date.now() - sentAt + DASHBOARD_REFRESH_MS).toBeLessThanOrEqual(
      T_ALARM_MS,
    );

    expect(alarm).toMatchObject({
      cabinetId: ADC_A,
      wardName: WARD_NAME,
      type: "DRAWER_OPEN_TIMEOUT",
      severity: "CRITICAL",
      // When the alarm occurred on the ADC, not when the HMS stored it.
      raisedAt,
      adcState: { connection: "ONLINE", mode: "FAULT" },
    });
  });

  test("the ADC state shows Offline once the ADC goes silent", async () => {
    // Make ADC-A1's last message older than N_MISS heartbeats.
    await db.run(
      "UPDATE cabinet_status SET last_valid_message_at = ? WHERE cabinet_id = ?",
      now() - 3600,
      ADC_A,
    );
    const alarm = await waitForAlarm("ALM-DRAWER-1");
    expect(alarm.adcState).toEqual({ connection: "OFFLINE", mode: "FAULT" });
  });

  test("alarms from an unregistered ADC are refused and not listed", async () => {
    const stranger = connectAdc("ADC-NOT-REGISTERED");
    const reply = await sendAlarm(stranger, {
      alarm_id: "ALM-STRANGER",
      type: "TAMPER",
      severity: "CRITICAL",
    });
    expect(reply.message_type).toBe("NACK");
    const { alarms: listed } = await alarms.getActiveAlarms();
    expect(listed.map((a) => a.alarmId)).not.toContain("ALM-STRANGER");
  });

  test("alarms are ordered by severity, most severe first, then by time", async () => {
    const adc = connectAdc(ADC_B);
    const base = now() - 600;
    // Sent out of order on purpose.
    const sent = [
      { alarm_id: "ORDER-INFO", severity: "INFO", raised_at: base + 50 },
      { alarm_id: "ORDER-WARN-OLD", severity: "WARNING", raised_at: base + 10 },
      {
        alarm_id: "ORDER-CRIT-OLD",
        severity: "CRITICAL",
        raised_at: base + 20,
      },
      { alarm_id: "ORDER-WARN-NEW", severity: "WARNING", raised_at: base + 40 },
      {
        alarm_id: "ORDER-CRIT-NEW",
        severity: "CRITICAL",
        raised_at: base + 30,
      },
    ];
    for (const alarm of sent) {
      const reply = await sendAlarm(adc, { ...alarm, type: "TEST_ALARM" });
      expect(reply.message_type).toBe("ACK");
    }
    await waitForAlarm("ORDER-CRIT-NEW");

    const listed = (await alarms.getActiveAlarms()).alarms
      .filter((a) => a.alarmId.startsWith("ORDER-"))
      .map((a) => a.alarmId);
    // Within a severity, the newest comes first.
    expect(listed).toEqual([
      "ORDER-CRIT-NEW",
      "ORDER-CRIT-OLD",
      "ORDER-WARN-NEW",
      "ORDER-WARN-OLD",
      "ORDER-INFO",
    ]);
  });
});

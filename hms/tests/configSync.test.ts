/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issues:
 *   #18 [HMS-FR-014] Distribution of Configurations
 *   #19 [HMS-FR-015] Provide Answers to ADC Requests
 *   #40 [HMS-NFR-012] Commands that are Unconfirmed
 *   #54 [HMS-SETUP] ADC connection state machine (configChanged)
 * Purpose: Verifies that a change to the user list reaches every Online
 * ADC within T_ACK, that an Offline ADC is flagged out of date until it
 * reconnects and acknowledges, that CONFIG_REQUEST and SYNC_BATCH get the
 * right answers, and that unacknowledged updates are resent every T_ACK.
 * Fake ADCs talk to the HMS through a real ZeroMQ proxy. Run with: npm test
 */

import { T_ACK_SECONDS } from "../conf/constants";
import type { SessionUser } from "../lib/accounts/auth";
import {
  startHarness,
  type Harness,
  type HmsMessage,
} from "./support/adcHarness";
import type { Dealer } from "zeromq";

let h: Harness;
let configSync: typeof import("../lib/adc/configSync");
let link: typeof import("../lib/adc/adcLink");
let accounts: typeof import("../lib/accounts/accounts");
let cabinets: typeof import("../lib/dashboard/cabinets");
let auth: typeof import("../lib/accounts/auth");
let admin: SessionUser;
let adcs: Record<string, Dealer>;

beforeAll(async () => {
  h = await startHarness("config");
  configSync = await import("../lib/adc/configSync");
  link = await import("../lib/adc/adcLink");
  accounts = await import("../lib/accounts/accounts");
  cabinets = await import("../lib/dashboard/cabinets");
  auth = await import("../lib/accounts/auth");
  const ingest = await import("../lib/adc/adcIngest");
  const monitor = await import("../lib/adc/connectionMonitor");

  await auth.createUser({
    username: "it.admin",
    password: "Config-Test-2026!",
    role: "IT_ADMIN",
  });
  await auth.createUser({
    username: "nurse.z",
    password: "Config-Test-2026!",
    role: "NURSE",
    badgeId: "B-9",
  });
  const result = await auth.login("it.admin", "Config-Test-2026!");
  if (!result.ok) throw new Error("login");
  admin = result.user;
  await h.db.run(
    "INSERT INTO medications (medication_id, name, max_dispense) VALUES ('MED-1', 'Morphine', 1)",
  );
  await h.register("WARD-1", "ADC-1", "ADC-2", "ADC-3", "ADC-4");

  // ADC-1 to ADC-3 are Online.
  adcs = {};
  for (const id of ["ADC-1", "ADC-2", "ADC-3"]) {
    adcs[id] = await h.adc(id);
    await adcs[id].send(h.message("HEARTBEAT"));
  }
  await h.waitFor(
    async () =>
      (await cabinets.getCabinetOverview()).cabinets.filter(
        (c) => c.connection === "ONLINE",
      ).length === 3,
  );
  // ADC-4 was Online but has gone silent, so it's Offline.
  const t = h.now();
  await ingest.ingestAdcMessage(
    "ADC-4",
    h.message("HEARTBEAT", undefined, { occurred_at: t - 100 }),
    t - 100,
  );
  await monitor.checkConnections(t);
});

afterAll(() => h?.stop());

// What the timers do every second: queue new versions, send the outbox.
async function tick(now = h.now()) {
  await configSync.queueConfigUpdates(now);
  await link.sendQueued(now);
}

async function configCurrent(cabinetId: string) {
  const { cabinets: list } = await cabinets.getCabinetOverview();
  return list.find((c) => c.cabinetId === cabinetId)?.configCurrent;
}

// The two CONFIG_UPDATEs (users and medications) an ADC receives.
async function receiveUpdates(adc: Dealer, cabinetId: string) {
  const updates: HmsMessage[] = [];
  while (updates.length < 2) {
    const message = await h.receive(adc);
    expect(message.cabinet_id).toBe(cabinetId);
    if (message.message_type === "CONFIG_UPDATE") updates.push(message);
  }
  return updates;
}

const ack = (adc: Dealer, message: HmsMessage) =>
  adc.send(h.message("ACK", { reply_to: message.message_id }));

test("a revoked user reaches every Online ADC within T_ACK; the Offline one is flagged until it reconnects and acknowledges", async () => {
  const z = (await accounts.listAccounts()).find(
    (a) => a.username === "nurse.z",
  )!;
  const started = Date.now();
  await accounts.updateAccount(admin, z.userId, {
    role: "NURSE",
    password: "",
    active: false,
  });
  await tick();

  for (const id of ["ADC-1", "ADC-2", "ADC-3"]) {
    const updates = await receiveUpdates(adcs[id], id);
    const users = updates.find(
      (u) => u.payload.config_type === "AUTHORIZED_USERS",
    )!;
    const items = users.payload.items as { user_id: string }[];
    expect(items.map((u) => u.user_id)).not.toContain(z.userId);
    expect(items.map((u) => u.user_id)).toContain(admin.userId);
    for (const update of updates) await ack(adcs[id], update);
  }
  expect(Date.now() - started).toBeLessThan(T_ACK_SECONDS * 1000);
  for (const id of ["ADC-1", "ADC-2", "ADC-3"]) {
    await h.waitFor(async () => (await configCurrent(id)) === true);
  }
  expect(await configCurrent("ADC-4")).toBe(false);
  const change = await h.db.get(
    "SELECT user_id FROM user_action_logs WHERE action = 'CONFIG_CHANGE' AND target_id = 'AUTHORIZED_USERS'",
  );
  expect(change).toEqual({ user_id: admin.userId });

  // ADC-4 reconnects: it gets the new versions straight away.
  adcs["ADC-4"] = await h.adc("ADC-4");
  await adcs["ADC-4"].send(h.message("HEARTBEAT"));
  for (const update of await receiveUpdates(adcs["ADC-4"], "ADC-4")) {
    await ack(adcs["ADC-4"], update);
  }
  await h.waitFor(async () => (await configCurrent("ADC-4")) === true);
});

test("CONFIG_REQUEST with an older version gets CONFIG_UPDATE, only that ADC; with the current one gets ACK", async () => {
  const sentTo = async (id: string) =>
    (
      await h.db.get(
        "SELECT COUNT(*) AS n FROM outbound_messages WHERE cabinet_id = ?",
        id,
      )
    ).n;
  const adc2Before = await sentTo("ADC-2");

  const request = (version: number) =>
    h.message("CONFIG_REQUEST", { config_type: "AUTHORIZED_USERS", version });
  const started = Date.now();
  await adcs["ADC-1"].send(request(0));
  const update = await h.receive(adcs["ADC-1"]);
  expect(update).toMatchObject({
    message_type: "CONFIG_UPDATE",
    cabinet_id: "ADC-1",
  });
  expect(update.payload.config_type).toBe("AUTHORIZED_USERS");
  expect(Date.now() - started).toBeLessThan(T_ACK_SECONDS * 1000);
  expect(await sentTo("ADC-2")).toBe(adc2Before);
  await ack(adcs["ADC-1"], update);
  await h.waitFor(async () => (await configCurrent("ADC-1")) === true);

  const current = request(update.payload.version as number);
  await adcs["ADC-2"].send(current);
  expect(await h.receive(adcs["ADC-2"])).toMatchObject({
    message_type: "ACK",
    cabinet_id: "ADC-2",
    payload: { reply_to: JSON.parse(current).message_id },
  });
  expect(await configCurrent("ADC-2")).toBe(true);
});

test("a SYNC_BATCH gets an ACK or NACK naming the batch within T_ACK", async () => {
  const event = () =>
    JSON.parse(
      h.message("EVENT", { records: [{ event_type: "DOOR_OPENED" }] }),
    );
  const started = Date.now();
  await adcs["ADC-3"].send(
    h.message("SYNC_BATCH", { batch_id: "B-OK", messages: [event()] }),
  );
  expect(await h.receive(adcs["ADC-3"])).toMatchObject({
    message_type: "ACK",
    payload: { batch_id: "B-OK" },
  });
  const twice = event();
  await adcs["ADC-3"].send(
    h.message("SYNC_BATCH", { batch_id: "B-BAD", messages: [twice, twice] }),
  );
  expect(await h.receive(adcs["ADC-3"])).toMatchObject({
    message_type: "NACK",
    payload: { batch_id: "B-BAD", error_code: "DATA_ERROR" },
  });
  expect(Date.now() - started).toBeLessThan(T_ACK_SECONDS * 1000);
});

test("an update the ADC doesn't acknowledge is resent every T_ACK", async () => {
  await accounts.createAccount(
    admin,
    "nurse.new",
    "Config-Test-2026!",
    "NURSE",
  );
  const now = h.now();
  await tick(now);
  const first = (await h.receive(adcs["ADC-1"])) as HmsMessage;
  expect(first.message_type).toBe("CONFIG_UPDATE");
  const reference = { reply_to: first.message_id };
  for (const [header, code] of [
    [{ cabinet_id: "ADC-2" }, "WRONG_CABINET"],
    [{ protocol_version: 3 }, "MALFORMED"],
    [{ occurred_at: h.now() + 120 }, "DATA_ERROR"],
    [{ credential: "incorrect-key" }, "DATA_ERROR"],
  ] as const) {
    const invalid = h.message("ACK", reference, header);
    await adcs["ADC-1"].send(invalid);
    expect(await h.receive(adcs["ADC-1"])).toMatchObject({
      message_type: "NACK",
      payload: { reply_to: JSON.parse(invalid).message_id, error_code: code },
    });
  }
  await adcs["ADC-1"].send(
    h.message("NACK", {
      ...reference,
      error_code: "DATA_ERROR",
      error: "Invalid update",
    }),
  );
  const delivery = () =>
    h.db.get(
      "SELECT status, last_error FROM outbound_messages WHERE message_id = ?",
      first.message_id,
    );
  await h.waitFor(async () => (await delivery()).last_error === "DATA_ERROR");
  expect((await delivery()).status).toBe("SENT");
  const attempts = async () =>
    (
      await h.db.get(
        "SELECT attempt_count FROM outbound_messages WHERE message_id = ?",
        first.message_id,
      )
    ).attempt_count;

  await link.sendQueued(now + T_ACK_SECONDS - 1);
  expect(await attempts()).toBe(1);
  await link.sendQueued(now + T_ACK_SECONDS);
  const again = await h.receive(adcs["ADC-1"]);
  expect(again.message_id).toBe(first.message_id);
  expect(await attempts()).toBe(2);

  await ack(adcs["ADC-1"], again);
  await h.waitFor(async () => (await configCurrent("ADC-1")) === true);
  expect(await delivery()).toEqual({
    status: "ACKNOWLEDGED",
    last_error: null,
  });
});

test("concurrent publishers assign one new medication version and reject unknown future versions", async () => {
  const latest = async () =>
    (
      await h.db.get(
        "SELECT MAX(version) AS version FROM configuration_versions WHERE config_type='MEDICATIONS'",
      )
    ).version;
  const before = await latest();
  await h.db.run(
    "UPDATE medications SET par_min = par_min + 1 WHERE medication_id = 'MED-1'",
  );
  await Promise.all([
    configSync.publishConfigs(admin),
    configSync.publishConfigs(admin),
  ]);
  expect(await latest()).toBe(before + 1);
  const request = h.message("CONFIG_REQUEST", {
    config_type: "MEDICATIONS",
    version: before + 2,
  });
  await adcs["ADC-1"].send(request);
  expect(await h.receive(adcs["ADC-1"])).toMatchObject({
    message_type: "NACK",
    payload: {
      reply_to: JSON.parse(request).message_id,
      error_code: "DATA_ERROR",
    },
  });
});

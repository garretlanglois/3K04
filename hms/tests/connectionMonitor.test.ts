/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issues:
 *   #10 [HMS-FR-006] Offline ADC
 *   #11 [HMS-FR-007] Reconnect and Diagnose Issue
 *   #22 [HMS-FR-018] Outage Alarm
 *   #39 [HMS-NFR-011] Labelling Data as Stale
 *   #44 [HMS-NFR-016] Recovery after Restart
 *   #54 [HMS-SETUP] ADC connection state machine
 *   #61 [US-HMS-05] Identify disconnected cabinets
 * Purpose: Verifies how the HMS tracks ADC connections: silent ADCs go
 * Offline with an ADC_OFFLINE alarm (or one NETWORK_OUTAGE for a whole
 * ward), the HMS keeps trying to reach them, and their next message brings
 * them back. The clock is passed to the monitor and to message storage, so
 * a 3-minute outage takes milliseconds. Run with: npm test
 */

import {
  DASHBOARD_REFRESH_MS,
  N_MISS,
  T_DASH_SECONDS,
  T_HB_SECONDS,
} from "../conf/constants";
import { startHarness, type Harness } from "./support/adcHarness";

let h: Harness;
let monitor: typeof import("../lib/adc/connectionMonitor");
let ingest: typeof import("../lib/adc/adcIngest");
let cabinets: typeof import("../lib/dashboard/cabinets");
let alarms: typeof import("../lib/dashboard/alarms");

beforeAll(async () => {
  h = await startHarness("monitor");
  monitor = await import("../lib/adc/connectionMonitor");
  ingest = await import("../lib/adc/adcIngest");
  cabinets = await import("../lib/dashboard/cabinets");
  alarms = await import("../lib/dashboard/alarms");
});

afterAll(() => h?.stop());

// Stores a message from the ADC as if received at time `at`.
async function receive(cabinetId: string, at: number, type = "HEARTBEAT") {
  const raw = h.message(
    type,
    type === "STATUS" ? { mode: "NORMAL" } : undefined,
    {
      occurred_at: at,
    },
  );
  expect((await ingest.ingestAdcMessage(cabinetId, raw, at)).kind).toBe(
    "stored",
  );
}

// The alarms the dashboard lists for a ward, as "TYPE cabinet".
async function listed(wardId: string): Promise<string[]> {
  return (await alarms.getActiveAlarms()).alarms
    .filter((a) => a.wardName === wardId)
    .map((a) => `${a.type} ${a.cabinetId ?? "whole ward"}`)
    .sort();
}

async function connection(cabinetId: string) {
  const { cabinets: list } = await cabinets.getCabinetOverview();
  return list.find((c) => c.cabinetId === cabinetId)?.connection;
}

test("an ADC silent for N_MISS x T_HB is marked Offline and raises one ADC_OFFLINE", async () => {
  await h.register("WARD-A", "ADC-A1", "ADC-A2");
  const t = h.now();
  await receive("ADC-A1", t);
  await receive("ADC-A2", t);

  await monitor.checkConnections(t + N_MISS * T_HB_SECONDS);
  expect(await listed("WARD-A")).toEqual([]);

  // ADC-A2 keeps reporting; ADC-A1 stays silent.
  await receive("ADC-A2", t + 25);
  await monitor.checkConnections(t + 31);
  await monitor.checkConnections(t + 40);
  expect(await listed("WARD-A")).toEqual(["ADC_OFFLINE ADC-A1"]);
  // Offline ADCs leave the available list on the dashboard.
  expect(await connection("ADC-A1")).toBe("OFFLINE");
  expect(await connection("ADC-A2")).toBe("ONLINE");
});

test("a whole ward going silent within N_MISS x T_HB raises one NETWORK_OUTAGE instead", async () => {
  await h.register("WARD-B", "ADC-B1", "ADC-B2", "ADC-B3");
  const t = h.now();
  await receive("ADC-B1", t);
  await receive("ADC-B2", t);
  await receive("ADC-B3", t + 10);

  await monitor.checkConnections(t + 31);
  expect(await listed("WARD-B")).toEqual([
    "ADC_OFFLINE ADC-B1",
    "ADC_OFFLINE ADC-B2",
  ]);

  // The last ADC on the ward goes silent 10 s later.
  await monitor.checkConnections(t + 41);
  expect(await listed("WARD-B")).toEqual(["NETWORK_OUTAGE whole ward"]);
  for (const id of ["ADC-B1", "ADC-B2", "ADC-B3"]) {
    expect(await connection(id)).toBe("OFFLINE");
  }
});

test("the HMS tries an Offline ADC every T_RETRY; its next message brings it back and logs the outage", async () => {
  await h.register("WARD-D", "ADC-D1");
  const adc = await h.adc("ADC-D1");
  const t = h.now();
  await receive("ADC-D1", t - 180);

  // 2.5 minutes of once-a-second checks while the ADC is silent.
  for (let at = t - 149; at < t; at++) await monitor.checkConnections(at);
  const attempts = [];
  for (let i = 0; i < 15; i++) attempts.push(await h.receive(adc));
  expect(attempts.every((m) => m.message_type === "STATUS_REQUEST")).toBe(true);
  expect(attempts.every((m) => m.cabinet_id === "ADC-D1")).toBe(true);

  // The connection comes back: its next message is accepted right away.
  await adc.send(h.message("HEARTBEAT"));
  expect((await h.receive(adc)).message_type).toBe("STATUS_REQUEST");
  expect(await connection("ADC-D1")).toBe("ONLINE");
  const cleared = await h.db.get(
    "SELECT cleared_at FROM alarms WHERE type = 'ADC_OFFLINE' AND cabinet_id = 'ADC-D1'",
  );
  expect(cleared.cleared_at).toBeGreaterThanOrEqual(t);
  const log = await h.db.get(
    "SELECT details_json FROM user_action_logs WHERE action = 'RECONNECT' AND cabinet_id = 'ADC-D1'",
  );
  const { outage_seconds } = JSON.parse(log.details_json);
  expect(outage_seconds).toBeGreaterThanOrEqual(180);
  expect(outage_seconds).toBeLessThan(185);

  // Its buffered messages are accepted at well over 1000 a minute.
  const started = Date.now();
  const messages = Array.from({ length: 1000 }, (_, i) =>
    JSON.parse(
      h.message(
        "EVENT",
        { records: [{ event_type: "DOOR_OPENED" }] },
        {
          occurred_at: t - 170 + Math.floor(i / 10),
        },
      ),
    ),
  );
  const batch = h.message("SYNC_BATCH", { batch_id: "D1-BATCH", messages });
  await adc.send(batch);
  const ack = await h.receive(adc);
  expect(ack.message_type).toBe("ACK");
  expect(ack.payload.reply_to).toBe(JSON.parse(batch).message_id);
  expect(Date.now() - started).toBeLessThan(60_000);
  const { n } = await h.db.get(
    "SELECT COUNT(*) AS n FROM event_records WHERE cabinet_id = 'ADC-D1'",
  );
  expect(n).toBe(1000);
});

test("no value is shown as current once it is N_MISS x T_HB + T_DASH old", () => {
  const silentFor = (seconds: number) =>
    cabinets.connectionState(
      { connection_state: "ONLINE", last_valid_message_at: 1000 },
      1000 + seconds,
    );
  expect(silentFor(N_MISS * T_HB_SECONDS)).toBe("ONLINE");
  // From 31 s it's Offline, which labels every value stale.
  expect(silentFor(N_MISS * T_HB_SECONDS + 1)).toBe("OFFLINE");
  // The dashboard reloads in time to show that before 32 s.
  expect(1 + DASHBOARD_REFRESH_MS / 1000).toBeLessThanOrEqual(T_DASH_SECONDS);
});

test("after a restart the registry, active alarms and heartbeat tracking come back within 60 s", async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `ADC-R${i + 1}`);
  await h.register("WARD-R", ...ids);
  const t = h.now();
  for (const id of ids) await receive(id, t, "STATUS");
  for (const [i, id] of ids.slice(0, 5).entries()) {
    const raw = h.message("ALARM", {
      alarm_id: `R-ALARM-${i}`,
      type: "DRAWER_OPEN_TIMEOUT",
      severity: i % 2 ? "WARNING" : "CRITICAL",
    });
    expect((await ingest.ingestAdcMessage(id, raw, t)).kind).toBe("stored");
  }
  const snapshot = async () => ({
    cabinets: (await cabinets.getCabinetOverview()).cabinets.filter(
      (c) => c.wardId === "WARD-R",
    ),
    alarms: (await alarms.getActiveAlarms()).alarms.filter(
      (a) => a.wardName === "WARD-R",
    ),
  });
  const before = await snapshot();
  expect(before.cabinets).toHaveLength(10);
  expect(before.alarms).toHaveLength(5);

  const started = Date.now();
  await h.restartHms();
  expect(await snapshot()).toEqual(before);
  expect(Date.now() - started).toBeLessThan(60_000);

  // Heartbeat tracking resumes: the silent ward goes down together...
  await monitor.checkConnections(t + 31);
  expect(await listed("WARD-R")).toContain("NETWORK_OUTAGE whole ward");
  // ...and a message brings an ADC straight back.
  await receive("ADC-R1", h.now());
  expect(await connection("ADC-R1")).toBe("ONLINE");
});

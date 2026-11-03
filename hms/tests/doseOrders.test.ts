/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issues:
 *   #13 [HMS-FR-009] Missed Dose
 *   #24 [HMS-FR-020] Manage Doses
 *   #64 [US-HMS-08] Detect missed dispensing
 *   #106 [US-HMS-13] Maintain dose orders
 * Purpose: Verifies that pharmacists manage dose orders (each change logged
 * as SCHEDULE_CHANGE) and that a dose with no matching dispense within
 * T_DOSE_WINDOW raises MISSED_DOSE, but a dispensed, cancelled, moved or
 * offline-buffered one doesn't. The clock is simulated. Run with: npm test
 */

import { T_DOSE_WINDOW_SECONDS as WINDOW } from "../conf/constants";
import type { SessionUser } from "../lib/accounts/auth";
import { startHarness, type Harness } from "./support/adcHarness";

let h: Harness;
let doses: typeof import("../lib/doses/doseOrders");
let ingest: typeof import("../lib/adc/adcIngest");
let pharmacist: SessionUser;
let nurse: SessionUser;
let T: number;

beforeAll(async () => {
  h = await startHarness("doses");
  doses = await import("../lib/doses/doseOrders");
  ingest = await import("../lib/adc/adcIngest");
  const auth = await import("../lib/accounts/auth");
  const signIn = async (username: string, role: string) => {
    await auth.createUser({ username, password: "Dose-Test-2026!", role });
    const result = await auth.login(username, "Dose-Test-2026!");
    if (!result.ok) throw new Error(username);
    return result.user;
  };
  pharmacist = await signIn("test.pharmacist", "PHARMACIST");
  nurse = await signIn("test.nurse", "NURSE");
  await h.register("WARD-1", "ADC-1", "ADC-2");
  await h.db.run(
    "INSERT INTO medications (medication_id, name, max_dispense) VALUES ('MED-1', 'Heparin', 1)",
  );
  T = h.now();
});

afterAll(() => h?.stop());

// Stores a message from an ADC received at time `at`.
async function receive(
  cabinetId: string,
  type: string,
  payload: object | undefined,
  at: number,
) {
  const raw = h.message(type, payload, { occurred_at: at });
  expect((await ingest.ingestAdcMessage(cabinetId, raw, at)).kind).toBe(
    "stored",
  );
}
const beat = (at: number, cabinetId = "ADC-1") =>
  receive(cabinetId, "HEARTBEAT", undefined, at);
const dispenseRecord = (at: number) => ({
  event_type: "DISPENSE_COMPLETED",
  medication_id: "MED-1",
  quantity: 1,
  occurred_at: at,
});
const order = (scheduledAt: number, cabinetId = "ADC-1") =>
  doses.createDoseOrder(pharmacist, {
    cabinetId,
    medicationId: "MED-1",
    quantity: 1,
    scheduledAt,
  });

async function state(orderId: string) {
  const row = await h.db.get(
    "SELECT status, scheduled_at FROM dose_orders WHERE order_id = ?",
    orderId,
  );
  const alarm = await h.db.get(
    "SELECT 1 FROM alarms WHERE type = 'MISSED_DOSE' AND order_id = ?",
    orderId,
  );
  return { ...row, missedDoseAlarm: Boolean(alarm) };
}

test("a dose with no dispense by T_DOSE_WINDOW after its time raises MISSED_DOSE", async () => {
  const id = await order(T);
  await beat(T + WINDOW - 5);
  await doses.checkMissedDoses(T + WINDOW - 1);
  expect(await state(id)).toMatchObject({
    status: "SCHEDULED",
    missedDoseAlarm: false,
  });
  await doses.checkMissedDoses(T + WINDOW);
  expect(await state(id)).toMatchObject({
    status: "MISSED",
    missedDoseAlarm: true,
  });
});

test("a dose dispensed 10 minutes after its time is dispensed, with no alarm", async () => {
  const id = await order(T);
  await receive(
    "ADC-1",
    "EVENT",
    { records: [dispenseRecord(T + 600)] },
    T + 600,
  );
  await beat(T + WINDOW - 5);
  await doses.checkMissedDoses(T + WINDOW);
  expect(await state(id)).toMatchObject({
    status: "DISPENSED",
    missedDoseAlarm: false,
  });
});

test("a dose cancelled before its time raises no alarm", async () => {
  const id = await order(T);
  await doses.changeDoseOrder(pharmacist, id, null, T - 600);
  await beat(T + WINDOW - 5);
  await doses.checkMissedDoses(T + WINDOW);
  expect(await state(id)).toMatchObject({
    status: "CANCELLED",
    missedDoseAlarm: false,
  });
});

test("a moved dose is checked at its new time; every change is logged as SCHEDULE_CHANGE", async () => {
  const id = await order(T);
  await doses.changeDoseOrder(pharmacist, id, T + 3600);
  await beat(T + WINDOW - 5);
  await doses.checkMissedDoses(T + WINDOW);
  expect(await state(id)).toMatchObject({
    status: "SCHEDULED",
    missedDoseAlarm: false,
  });
  await beat(T + 3600 + WINDOW - 5);
  await doses.checkMissedDoses(T + 3600 + WINDOW);
  expect(await state(id)).toMatchObject({
    status: "MISSED",
    missedDoseAlarm: true,
  });

  const logs = await h.db.all(
    `SELECT user_id, target_type, occurred_at, details_json FROM user_action_logs
     WHERE action = 'SCHEDULE_CHANGE' AND target_id = ? ORDER BY log_id`,
    id,
  );
  expect(logs.map((l) => JSON.parse(l.details_json).change)).toEqual([
    "CREATED",
    "RESCHEDULED",
  ]);
  for (const log of logs) {
    expect(log).toMatchObject({
      user_id: pharmacist.userId,
      target_type: "DOSE_ORDER",
      occurred_at: expect.any(Number),
    });
  }
});

test("a dispense an Offline ADC buffered is counted once it syncs, with no alarm", async () => {
  const id = await order(T, "ADC-2");
  // ADC-2 went silent 15 minutes before the dose, so it's Offline at T+30.
  await beat(T - 900, "ADC-2");
  await doses.checkMissedDoses(T + WINDOW);
  expect(await state(id)).toMatchObject({
    status: "AWAITING_SYNC",
    missedDoseAlarm: false,
  });

  // It reconnects at T+45 min and syncs the dispense it made at T+5 min.
  const buffered = JSON.parse(
    h.message(
      "EVENT",
      { records: [dispenseRecord(T + 300)] },
      { occurred_at: T + 300 },
    ),
  );
  await receive(
    "ADC-2",
    "SYNC_BATCH",
    { batch_id: "ADC-2-BATCH", messages: [buffered] },
    T + 2700,
  );
  await doses.checkMissedDoses(T + 2701);
  expect(await state(id)).toMatchObject({
    status: "DISPENSED",
    missedDoseAlarm: false,
  });
});

test("a nurse can't create or change orders: refused, ACCESS_DENIED logged, nothing changes", async () => {
  const id = await order(T + 7200);
  await expect(doses.changeDoseOrder(nurse, id, T + 9000)).rejects.toThrow(
    /^Access denied\./,
  );
  await expect(
    doses.createDoseOrder(nurse, {
      cabinetId: "ADC-1",
      medicationId: "MED-1",
      quantity: 1,
      scheduledAt: T,
    }),
  ).rejects.toThrow(/^Access denied\./);
  expect(await state(id)).toMatchObject({
    status: "SCHEDULED",
    scheduled_at: T + 7200,
  });
  const denied = await h.db.get(
    "SELECT outcome FROM user_action_logs WHERE action = 'ACCESS_DENIED' AND user_id = ? AND target_id = ?",
    nurse.userId,
    id,
  );
  expect(denied).toEqual({ outcome: "DENIED" });
});

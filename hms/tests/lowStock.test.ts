/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issues:
 *   #14 [HMS-FR-010] Inventory Tracking & Low-stock Alarm
 *   #65 [US-HMS-09] Identify low stock
 * Purpose: Verifies that the HMS keeps each ADC's medication counts from
 * its INVENTORY messages, raises LOW_STOCK and lists the ADC as needing
 * restocking when a count reaches PAR_MIN, clears both when it is
 * restocked above it, and labels an Offline ADC's counts stale.
 * Run with: npm test
 */

import type { SessionUser } from "../lib/accounts/auth";
import { startHarness, type Harness } from "./support/adcHarness";

const PAR_MIN = 5;

let h: Harness;
let ingest: typeof import("../lib/adc/adcIngest");
let inventory: typeof import("../lib/dashboard/inventory");
let alarms: typeof import("../lib/dashboard/alarms");
let pharmacist: SessionUser;

beforeAll(async () => {
  h = await startHarness("low-stock");
  ingest = await import("../lib/adc/adcIngest");
  inventory = await import("../lib/dashboard/inventory");
  alarms = await import("../lib/dashboard/alarms");
  const auth = await import("../lib/accounts/auth");
  await auth.createUser({
    username: "test.pharmacist",
    password: "Stock-Test-2026!",
    role: "PHARMACIST",
  });
  const result = await auth.login("test.pharmacist", "Stock-Test-2026!");
  if (!result.ok) throw new Error("login");
  pharmacist = result.user;
  await h.register("WARD-1", "ADC-1", "ADC-2");
  await h.db.run(
    "INSERT INTO medications (medication_id, name, par_min, max_dispense) VALUES ('MED-1', 'Morphine', ?, 1)",
    PAR_MIN,
  );
});

afterAll(() => h?.stop());

let clock = 0;
// The ADC reports its current count for MED-1 in drawer D1.
async function report(quantity: number, cabinetId = "ADC-1") {
  const at = h.now() + clock++;
  const raw = h.message(
    "INVENTORY",
    { drawers: [{ drawer_id: "D1", medication_id: "MED-1", quantity }] },
    { occurred_at: at },
  );
  expect((await ingest.ingestAdcMessage(cabinetId, raw, at)).kind).toBe(
    "stored",
  );
}

async function stored(cabinetId = "ADC-1") {
  const row = await h.db.get(
    "SELECT quantity FROM inventory WHERE cabinet_id = ? AND medication_id = 'MED-1'",
    cabinetId,
  );
  return row.quantity;
}

async function lowStockAlarm(cabinetId = "ADC-1") {
  return h.db.get(
    `SELECT alarm_id FROM alarms WHERE type = 'LOW_STOCK' AND cabinet_id = ?
       AND cleared_at IS NULL`,
    cabinetId,
  );
}

test("the HMS count matches the ADC after each of 10 dispenses and 10 restocks in random order", async () => {
  const changes = [
    ...Array.from({ length: 10 }, () => -1 - Math.floor(Math.random() * 2)),
    ...Array.from({ length: 10 }, () => 1 + Math.floor(Math.random() * 3)),
  ].sort(() => Math.random() - 0.5);
  let count = 25;
  await report(count);
  for (const change of changes) {
    count += change;
    await report(count);
    expect(await stored()).toBe(count);
    // LOW_STOCK is active exactly while the count is at or below PAR_MIN.
    expect(Boolean(await lowStockAlarm())).toBe(count <= PAR_MIN);
  }
});

test("a dispense down to PAR_MIN raises LOW_STOCK and lists the ADC; a restock above it clears both", async () => {
  await report(PAR_MIN + 1);
  expect(await lowStockAlarm()).toBeUndefined();
  expect(await inventory.getRestockList(pharmacist)).toEqual([]);

  await report(PAR_MIN);
  const raised = await lowStockAlarm();
  expect(raised).toBeDefined();
  expect(await inventory.getRestockList(pharmacist)).toEqual([
    {
      cabinetId: "ADC-1",
      wardName: "WARD-1",
      medication: "Morphine",
      quantity: PAR_MIN,
      parMin: PAR_MIN,
      stale: false,
    },
  ]);

  await report(PAR_MIN + 4);
  expect(await lowStockAlarm()).toBeUndefined();
  expect(await inventory.getRestockList(pharmacist)).toEqual([]);
  // The alarm itself closes once acknowledged too (HMS-FR-012).
  const alarm = (await alarms.getActiveAlarms()).alarms.find(
    (a) => a.alarmId === raised.alarm_id,
  );
  expect(alarm).toMatchObject({
    clearedAt: expect.any(Number),
    acknowledgedAt: null,
  });
});

test("an Offline ADC's low count is listed as stale", async () => {
  await report(2, "ADC-2");
  // ADC-2 then goes silent for over N_MISS x T_HB.
  const list = await inventory.getRestockList(pharmacist, h.now() + clock + 60);
  expect(list.find((item) => item.cabinetId === "ADC-2")).toMatchObject({
    quantity: 2,
    stale: true,
  });
});

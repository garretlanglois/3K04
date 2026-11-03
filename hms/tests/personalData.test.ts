/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issue: #37 [HMS-NFR-009] Minimization of Personal Data
 * Purpose: Verifies HMS-NFR-009: "On inspection, the HMS database contains
 * no patient names, health card information, patient IDs, etc." No table
 * has a column for patient information, and an ADC message carrying any
 * is refused, so nothing from it is stored. Run with: npm test
 */

import { startHarness, type Harness } from "./support/adcHarness";

const PATIENT = /patient|health_?card|mrn|birth|dob/i;

let h: Harness;

beforeAll(async () => {
  h = await startHarness("privacy");
  await h.register("WARD-1", "ADC-1");
});

afterAll(() => h?.stop());

test("no table has a column for patient information", async () => {
  const tables = await h.db.all<{ name: string }[]>(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  );
  expect(tables.length).toBeGreaterThan(15);
  for (const { name } of tables) {
    const columns = await h.db.all<{ name: string }[]>(
      `PRAGMA table_info(${name})`,
    );
    expect(columns.map((c) => c.name).filter((c) => PATIENT.test(c))).toEqual(
      [],
    );
  }
});

test("ADC messages carrying patient information are refused and nothing from them is stored", async () => {
  const ingest = await import("../lib/adc/adcIngest");
  const messages = [
    h.message("EVENT", {
      records: [
        {
          event_type: "DISPENSE_COMPLETED",
          details: { patient_name: "Jane Doe" },
        },
      ],
    }),
    h.message("ALARM", {
      alarm_id: "P-1",
      type: "TEST",
      severity: "INFO",
      patient_id: "12345",
    }),
    h.message("STATUS", {
      mode: "NORMAL",
      health: { health_card: "1234-567-890" },
    }),
  ];
  for (const raw of messages) {
    const result = await ingest.ingestAdcMessage("ADC-1", raw);
    expect(result.kind).toBe("rejected");
  }
  const stored = await h.db.get("SELECT COUNT(*) AS n FROM received_messages");
  expect(stored.n).toBe(0);
  // The rejection log keeps the reason, not the patient details.
  const logs = await h.db.all("SELECT details_json FROM user_action_logs");
  for (const { details_json } of logs) {
    expect(details_json).not.toMatch(/Jane Doe|12345|1234-567-890/);
  }
});

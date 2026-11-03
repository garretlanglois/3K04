/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * GitHub issue: #45 [HMS-NFR-017] Evidence of Record Tampering
 *   https://github.com/garretlanglois/3K04/issues/45
 * Purpose: Verifies HMS-NFR-017: "No function on the HMS shall be able to
 * edit or delete stored events or any user action logs that have been
 * entered. These records shall be kept on the HMS for a minimum of 2 years."
 *
 * Verification from the issue:
 *   - "Inspection confirms no role has any way to edit or delete events or
 *     user action entries in the HMS database." The test stores real
 *     records, then tries every way SQL can change or remove them on the
 *     main connection and checks each is rejected and nothing changed. It
 *     also checks the history connection is read-only, and scans the HMS
 *     source code for any statement that edits or deletes these tables.
 *   - "The HMS retention setting is at least 2 years."
 * Uses a temporary database file. Run with: npm test
 */

import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";

let tempDir: string;
let db: Database;
let PROTECTED_TABLES: readonly string[];
let dbModule: typeof import("../lib/db");
let ingest: typeof import("../lib/adc/adcIngest");
let closeDb: () => Promise<void>;

const now = Math.floor(Date.now() / 1000);

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "hms-tamper-test-"));
  process.env.DB_FILE = path.join(tempDir, "hms-tamper-test.db");

  dbModule = await import("../lib/db");
  const auth = await import("../lib/accounts/auth");
  ingest = await import("../lib/adc/adcIngest");
  closeDb = dbModule.closeDb;
  PROTECTED_TABLES = dbModule.PROTECTED_TABLES;
  db = await dbModule.getDb();

  // A registered cabinet and a user, then one record in every protected
  // table: an ADC event, a sync batch, and logged user actions.
  await db.run("INSERT INTO wards VALUES ('W1', 'Ward 1')");
  await db.run(
    `INSERT INTO cabinets (cabinet_id, ward_id, registered_at, credential_ref)
     VALUES ('ADC-1', 'W1', ?, 'test-key')`,
    now - 100,
  );
  await auth.createUser({
    username: "auditor",
    password: "Auditor-Password-2026",
    role: "IT_ADMIN",
  });
  await auth.login("auditor", "wrong-password-here");

  await storeMessage({
    message_id: "event-1",
    message_type: "EVENT",
    protocol_version: 1,
    credential: "test-key",
    occurred_at: now - 50,
    payload: { records: [{ event_type: "DISPENSE", quantity: 2 }] },
  });
  await storeMessage({
    message_id: "batch-1",
    message_type: "SYNC_BATCH",
    protocol_version: 1,
    credential: "test-key",
    occurred_at: now - 10,
    payload: {
      batch_id: "B1",
      messages: [
        {
          message_id: "event-2",
          message_type: "EVENT",
          protocol_version: 1,
          occurred_at: now - 40,
          payload: { records: [{ event_type: "RESTOCK", quantity: 5 }] },
        },
      ],
    },
  });
});

afterAll(async () => {
  await dbModule?.closeHistoryDb();
  await closeDb?.();
  rmSync(tempDir, { recursive: true, force: true });
});

async function storeMessage(message: object): Promise<void> {
  const result = await ingest.ingestAdcMessage(
    "ADC-1",
    JSON.stringify(message),
  );
  if (result.kind !== "stored") throw new Error(`Not stored: ${result.kind}`);
}

function snapshot(table: string) {
  return db.all(`SELECT * FROM ${table} ORDER BY rowid`);
}

describe("#45 HMS-NFR-017: stored events and action logs can't be edited or deleted", () => {
  test("every protected table has records to protect", async () => {
    for (const table of PROTECTED_TABLES) {
      expect((await snapshot(table)).length).toBeGreaterThan(0);
    }
  });

  // Each way SQL can change or remove an existing row.
  const attempts: [string, (table: string) => string][] = [
    [
      "UPDATE one row",
      (t) =>
        `UPDATE ${t} SET rowid = rowid WHERE rowid = (SELECT MIN(rowid) FROM ${t})`,
    ],
    ["UPDATE every row", (t) => `UPDATE ${t} SET rowid = rowid`],
    [
      "DELETE one row",
      (t) => `DELETE FROM ${t} WHERE rowid = (SELECT MIN(rowid) FROM ${t})`,
    ],
    ["DELETE every row", (t) => `DELETE FROM ${t}`],
    [
      "INSERT OR REPLACE over an existing row",
      (t) =>
        `INSERT OR REPLACE INTO ${t} SELECT * FROM ${t} WHERE rowid = (SELECT MIN(rowid) FROM ${t})`,
    ],
    [
      "REPLACE INTO over an existing row",
      (t) =>
        `REPLACE INTO ${t} SELECT * FROM ${t} WHERE rowid = (SELECT MIN(rowid) FROM ${t})`,
    ],
  ];

  for (const [name, sql] of attempts) {
    test(`${name} is rejected on every protected table, and nothing changes`, async () => {
      for (const table of PROTECTED_TABLES) {
        const before = await snapshot(table);
        await expect(db.run(sql(table))).rejects.toThrow(
          /cannot be edited or deleted/,
        );
        expect(await snapshot(table)).toEqual(before);
      }
    });
  }

  test("new records can still be added", async () => {
    const before = (await snapshot("event_records")).length;
    await storeMessage({
      message_id: "event-3",
      message_type: "EVENT",
      protocol_version: 1,
      credential: "test-key",
      occurred_at: now - 5,
      payload: { records: [{ event_type: "WASTE", quantity: 1 }] },
    });
    expect((await snapshot("event_records")).length).toBe(before + 1);
  });

  test("the history connection can't write at all", async () => {
    const historyDb = await dbModule.getHistoryDb();
    for (const table of PROTECTED_TABLES) {
      await expect(historyDb.run(`DELETE FROM ${table}`)).rejects.toThrow(
        /readonly|read-only|attempt to write/i,
      );
    }
  });

  test("no HMS source code edits or deletes these tables", () => {
    const tables = PROTECTED_TABLES.join("|");
    const forbidden = new RegExp(
      `\\b(UPDATE|DELETE\\s+FROM|REPLACE\\s+INTO|INSERT\\s+OR\\s+REPLACE\\s+INTO)\\s+(${tables})\\b`,
      "i",
    );

    const root = path.join(__dirname, "..");
    const sources = ["app", "components", "lib", "scripts", "zmq"].flatMap(
      (dir) => listSourceFiles(path.join(root, dir)),
    );
    expect(sources.length).toBeGreaterThan(10);

    const offenders = sources.filter((file) =>
      forbidden.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});

describe("#45 HMS-NFR-017: retention", () => {
  test("the HMS retention setting is at least 2 years", async () => {
    const { RECORD_RETENTION_MIN_YEARS } = await import("../conf/constants");
    expect(RECORD_RETENTION_MIN_YEARS).toBeGreaterThanOrEqual(2);
  });
});

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return listSourceFiles(file);
    return /\.(ts|tsx|mts)$/.test(name) ? [file] : [];
  });
}

/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * GitHub issues:
 *   #9  [HMS-FR-005] Retrieve Records
 *       https://github.com/garretlanglois/3K04/issues/9
 *   #60 [US-HMS-04] Centralized historical log viewing
 *       https://github.com/garretlanglois/3K04/issues/60
 * Purpose: Verifies the history search behind the Reports & History page,
 * signed in as a pharmacist.
 * Seeds 30 days of ADC events and HMS actions for 10 cabinets, then calls
 * the /api/history route handler and checks:
 *   - #9: filtering one cabinet and one medication over 30 days returns
 *     exactly the matching records, sorted by cabinet and time, within
 *     T_HISTORY (10 seconds).
 *   - #9 and #60: an end date before the start date returns an error and
 *     the database is not queried.
 *   - #60: records an ADC buffered while offline are included.
 *   - #60: a database timeout or disconnect returns a system error that
 *     asks the user to retry, and the retry works.
 * Uses a temporary database file. Run with: npm test
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";
import { HISTORY_MAX_RECORDS } from "../conf/constants";
import type { HistoryRecord, HistoryResult } from "../lib/history/history";

const DAY = 24 * 60 * 60;
const CABINETS = Array.from(
  { length: 10 },
  (_, i) => `ADC-${String(i + 1).padStart(2, "0")}`,
);
const MEDICATIONS = ["MED-1", "MED-2", "MED-3", "MED-4", "MED-5"];
const USERS = ["USER-1", "USER-2", "USER-3"];
const EVENT_TYPES = ["DISPENSE", "RESTOCK", "WASTE"];
const EVENTS_PER_CABINET_PER_DAY = 300;
const T_HISTORY_MS = 10_000;

// The search window: the 30 days up to the start of the test.
const end = Math.floor(Date.now() / 1000) - 60;
const start = end - 30 * DAY;

type SeededRecord = {
  source: "ADC_EVENT" | "HMS_ACTION";
  cabinet_id: string;
  user_id: string;
  medication_id: string;
  event_type: string;
  occurred_at: number;
};

let tempDir: string;
let db: Database;
let seeded: SeededRecord[] = [];

let GET: (request: Request) => Promise<Response>;
let history: typeof import("../lib/history/history");
let dbModule: typeof import("../lib/db");
let ingest: typeof import("../lib/adc/adcIngest");
let closeDb: () => Promise<void>;
// Session cookie for a signed-in pharmacist; searches need one.
let sessionCookie: string;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "hms-history-test-"));
  // config.ts reads this when the HMS modules are first imported.
  process.env.DB_FILE = path.join(tempDir, "hms-history-test.db");

  dbModule = await import("../lib/db");
  history = await import("../lib/history/history");
  ingest = await import("../lib/adc/adcIngest");
  ({ GET } = await import("../app/api/history/route"));
  closeDb = dbModule.closeDb;

  db = await dbModule.getDb();
  await seedRegistry();
  seeded = await seedHistory();

  const auth = await import("../lib/accounts/auth");
  await auth.createUser({
    username: "pharmacist",
    password: "Test-Pharmacist-Password",
    role: "PHARMACIST",
  });
  const signedIn = await auth.login("pharmacist", "Test-Pharmacist-Password");
  if (!signedIn.ok) throw new Error("Could not sign in the test pharmacist.");
  sessionCookie = `hms_session=${signedIn.token}`;
}, 60_000);

afterAll(async () => {
  await dbModule?.closeHistoryDb();
  await closeDb?.();
  rmSync(tempDir, { recursive: true, force: true });
});

async function seedRegistry(): Promise<void> {
  const t = start - DAY;
  await db.run(
    "INSERT INTO wards VALUES ('WARD-A', 'Ward A'), ('WARD-B', 'Ward B')",
  );
  await db.run("INSERT INTO roles VALUES (1, 'PHARMACIST')");
  for (const [i, userId] of USERS.entries()) {
    await db.run(
      `INSERT INTO users (user_id, username, password_hash, role_id, created_at, updated_at)
       VALUES (?, ?, 'not-a-real-hash', 1, ?, ?)`,
      userId,
      `user${i + 1}`,
      t,
      t,
    );
  }
  for (const [i, cabinetId] of CABINETS.entries()) {
    await db.run(
      `INSERT INTO cabinets (cabinet_id, ward_id, registered_at, credential_ref)
       VALUES (?, ?, ?, 'test-key')`,
      cabinetId,
      i < 5 ? "WARD-A" : "WARD-B",
      t,
    );
  }
  for (const [i, medicationId] of MEDICATIONS.entries()) {
    await db.run(
      "INSERT INTO medications (medication_id, name, max_dispense) VALUES (?, ?, 4)",
      medicationId,
      `Medication ${i + 1}`,
    );
  }
}

// Inserts 90,000 ADC events (300 per cabinet per day for 30 days) and 300
// HMS actions, and returns them so the test knows what each search should
// find. Values follow a fixed pattern so every run is the same.
async function seedHistory(): Promise<SeededRecord[]> {
  const records: SeededRecord[] = [];
  const step = Math.floor(DAY / EVENTS_PER_CABINET_PER_DAY);

  await db.exec("BEGIN;");
  for (const [c, cabinetId] of CABINETS.entries()) {
    const ward = c < 5 ? "WARD-A" : "WARD-B";
    // One message per cabinet per day holds that day's events.
    for (let day = 0; day < 30; day++) {
      const messageId = `${cabinetId}-day-${day}`;
      const dayStart = start + day * DAY;
      await db.run(
        `INSERT INTO received_messages VALUES (?, ?, 'EVENT', 1, ?, ?, '{}')`,
        messageId,
        cabinetId,
        dayStart,
        dayStart + 5,
      );

      const rows: (string | number)[][] = [];
      for (let i = 0; i < EVENTS_PER_CABINET_PER_DAY; i++) {
        const n = c * 7 + day * 13 + i;
        const record: SeededRecord = {
          source: "ADC_EVENT",
          cabinet_id: cabinetId,
          user_id: USERS[n % USERS.length],
          medication_id: MEDICATIONS[(n * 3) % MEDICATIONS.length],
          event_type: EVENT_TYPES[(n * 5) % EVENT_TYPES.length],
          occurred_at: dayStart + i * step + c,
        };
        records.push(record);
        rows.push([
          messageId,
          i,
          cabinetId,
          ward,
          record.user_id,
          record.medication_id,
          record.event_type,
          (n % 4) + 1,
          record.occurred_at,
          record.occurred_at + 2,
        ]);
      }
      await insertEvents(rows);
    }
  }

  // HMS actions, such as creating dose orders, with a cabinet and medication.
  for (let i = 0; i < 300; i++) {
    const record: SeededRecord = {
      source: "HMS_ACTION",
      cabinet_id: CABINETS[i % CABINETS.length],
      user_id: USERS[i % USERS.length],
      // Changes every 10 actions, so each cabinet gets every medication.
      medication_id: MEDICATIONS[Math.floor(i / 10) % MEDICATIONS.length],
      event_type: "DOSE_ORDER_CREATED",
      occurred_at: start + i * 8000 + 17,
    };
    records.push(record);
    await db.run(
      `INSERT INTO user_action_logs
         (user_id, cabinet_id, medication_id, action, target_type, target_id,
          occurred_at, outcome)
       VALUES (?, ?, ?, ?, 'DOSE_ORDER', ?, ?, 'SUCCESS')`,
      record.user_id,
      record.cabinet_id,
      record.medication_id,
      record.event_type,
      `ORDER-${i}`,
      record.occurred_at,
    );
  }
  await db.exec("COMMIT;");
  return records;
}

async function insertEvents(rows: (string | number)[][]): Promise<void> {
  const placeholders = rows
    .map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .join(", ");
  await db.run(
    `INSERT INTO event_records
       (message_id, record_index, cabinet_id, ward_id_at_event, user_id,
        medication_id, event_type, quantity, occurred_at, received_at)
     VALUES ${placeholders}`,
    ...rows.flat(),
  );
}

async function search(
  params: Record<string, string | number>,
  cookie: string | null = sessionCookie,
) {
  const query = new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)]),
  );
  const response = await GET(
    new Request(`http://localhost/api/history?${query}`, {
      headers: cookie ? { cookie } : {},
    }),
  );
  return { status: response.status, body: await response.json() };
}

// A search result in the same form as a seeded record, to compare them.
function summary(record: HistoryRecord): SeededRecord {
  return {
    source: record.source,
    cabinet_id: record.cabinetId!,
    user_id: record.userId!,
    medication_id: record.medicationId!,
    event_type: record.eventType,
    occurred_at: record.occurredAt,
  };
}

// Sorted by cabinet and then time, the same as the search.
function byCabinetAndTime(a: SeededRecord, b: SeededRecord): number {
  return (
    a.cabinet_id.localeCompare(b.cabinet_id) ||
    a.occurred_at - b.occurred_at ||
    a.source.localeCompare(b.source)
  );
}

describe("#9 HMS-FR-005: Retrieve Records", () => {
  test("only signed-in users can search", async () => {
    const params = { from: start, to: end, cabinetId: "ADC-01" };

    const anonymous = await search(params, null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).not.toHaveProperty("records");

    const forged = await search(params, "hms_session=made-up-token");
    expect(forged.status).toBe(401);
  });

  test("one cabinet and one medication over 30 days returns exactly the matching records, sorted, within T_HISTORY", async () => {
    const expected = seeded
      .filter((r) => r.cabinet_id === "ADC-03" && r.medication_id === "MED-2")
      .sort(byCabinetAndTime);

    const startedAt = performance.now();
    const { status, body } = await search({
      from: start,
      to: end,
      cabinetId: "ADC-03",
      medicationId: "MED-2",
    });
    const elapsedMs = performance.now() - startedAt;

    expect(status).toBe(200);
    const result = body as HistoryResult;
    expect(result.truncated).toBe(false);
    expect(result.records.length).toBe(expected.length);
    expect(result.records.map(summary)).toEqual(expected);
    // Both ADC events and HMS actions are included.
    expect(result.records.some((r) => r.source === "HMS_ACTION")).toBe(true);
    expect(elapsedMs).toBeLessThan(T_HISTORY_MS);
  });

  test("results across cabinets are sorted by cabinet and then time, up to the record limit", async () => {
    // About 6,000 records match, more than one search returns.
    const expected = seeded
      .filter(
        (r) =>
          r.medication_id === "MED-4" &&
          r.user_id === "USER-1" &&
          r.event_type === "DISPENSE",
      )
      .sort(byCabinetAndTime);
    expect(expected.length).toBeGreaterThan(HISTORY_MAX_RECORDS);

    const { status, body } = await search({
      from: start,
      to: end,
      medicationId: "MED-4",
      userId: "USER-1",
      eventType: "DISPENSE",
    });

    expect(status).toBe(200);
    const result = body as HistoryResult;
    expect(result.truncated).toBe(true);
    // The first records in cabinet and time order.
    expect(result.records.map(summary)).toEqual(
      expected.slice(0, HISTORY_MAX_RECORDS),
    );
    expect(
      new Set(result.records.map((r) => r.cabinetId)).size,
    ).toBeGreaterThan(1);
  });

  test("the event type filter also finds HMS action records", async () => {
    const expected = seeded
      .filter(
        (r) => r.event_type === "DOSE_ORDER_CREATED" && r.user_id === "USER-2",
      )
      .sort(byCabinetAndTime);

    const { body } = await search({
      from: start,
      to: end,
      userId: "USER-2",
      eventType: "DOSE_ORDER_CREATED",
    });

    const records = (body as HistoryResult).records;
    expect(records.map(summary)).toEqual(expected);
    expect(records[0]).toMatchObject({
      source: "HMS_ACTION",
      username: "user2",
      outcome: "SUCCESS",
    });
  });

  test("a range longer than 30 days is rejected", async () => {
    const { status, body } = await search({ from: start - 2 * DAY, to: end });
    expect(status).toBe(400);
    expect(body.error).toMatch(/30 days or less/);
  });
});

describe("#9 and #60: invalid date range", () => {
  test("an end date before the start date shows an error and the database is not queried", async () => {
    // Watch every SQL statement the history connection runs.
    const historyDb = await dbModule.getHistoryDb();
    const statements: string[] = [];
    const listener = (sql: string) => statements.push(sql);
    historyDb.getDatabaseInstance().on("trace", listener);

    const { status, body } = await search({
      from: end,
      to: end - 7 * DAY,
      cabinetId: "ADC-01",
    });

    historyDb.getDatabaseInstance().removeListener("trace", listener);
    expect(status).toBe(400);
    expect(body).toEqual({ error: "The end date is before the start date." });
    expect(statements).toEqual([]);
  });
});

describe("#60 US-HMS-04: Centralized historical log viewing", () => {
  test("events a cabinet buffered while offline are included", async () => {
    // ADC-07 was offline 5 days ago and sends its buffered dispense now.
    const occurredAt = end - 5 * DAY;
    const batch = {
      message_id: "offline-batch-1",
      message_type: "SYNC_BATCH",
      protocol_version: 1,
      credential: "test-key",
      occurred_at: end,
      payload: {
        batch_id: "OFFLINE-1",
        messages: [
          {
            message_id: "offline-event-1",
            message_type: "EVENT",
            protocol_version: 1,
            occurred_at: occurredAt,
            payload: {
              records: [
                {
                  event_type: "OFFLINE_DISPENSE",
                  user_id: "USER-3",
                  medication_id: "MED-5",
                  quantity: 1,
                },
              ],
            },
          },
        ],
      },
    };
    const result = await ingest.ingestAdcMessage(
      "ADC-07",
      JSON.stringify(batch),
    );
    expect(result.kind).toBe("stored");

    const { status, body } = await search({
      from: end - 6 * DAY,
      to: end,
      cabinetId: "ADC-07",
      eventType: "OFFLINE_DISPENSE",
    });

    expect(status).toBe(200);
    const records = (body as HistoryResult).records;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      source: "ADC_EVENT",
      cabinetId: "ADC-07",
      wardId: "WARD-B",
      userId: "USER-3",
      username: "user3",
      medicationId: "MED-5",
      medicationName: "Medication 5",
      eventType: "OFFLINE_DISPENSE",
      quantity: 1,
      occurredAt: occurredAt,
    });
    // Stored when the cabinet reconnected, days after it happened.
    expect(records[0].receivedAt).toBeGreaterThanOrEqual(end);
  });

  test("a search that times out returns an error that asks to retry", async () => {
    // A broad search sorts every record, so a 0 ms limit stops it.
    await expect(
      history.searchHistory({ from: start, to: end }, { timeoutMs: 0 }),
    ).rejects.toThrow(dbModule.HistoryUnavailableError);

    // The connection still works for the next search.
    const { status } = await search({
      from: start,
      to: end,
      cabinetId: "ADC-01",
    });
    expect(status).toBe(200);
  });

  test("a database disconnect returns a system error, and retrying works", async () => {
    // Drop the connection out from under the search.
    await (await dbModule.getHistoryDb()).close();

    const failed = await search({ from: start, to: end, cabinetId: "ADC-02" });
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({
      error: "The history database is unavailable. Please try again.",
      retry: true,
    });

    const retried = await search({ from: start, to: end, cabinetId: "ADC-02" });
    expect(retried.status).toBe(200);
    expect((retried.body as HistoryResult).records.length).toBeGreaterThan(0);
  });
});

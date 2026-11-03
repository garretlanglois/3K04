/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Searches stored ADC events and HMS action records for the
 * Reports & History page (HMS-FR-005, US-HMS-04). Searches use their own
 * read-only connection: it can never edit or delete records (HMS-NFR-017),
 * and a search that runs past T_HISTORY can be stopped without touching
 * ADC messages being stored on the main connection.
 */

import { Database, open } from "sqlite";
import sqlite3 from "sqlite3";
import { config } from "../conf/config";
import { HISTORY_MAX_RECORDS, T_HISTORY_MS } from "../conf/constants";
import { getDb } from "./db";
import type { HistoryFilters } from "./historyFilters";

export type HistoryRecord = {
  // ADC_EVENT rows come from event_records, HMS_ACTION rows from
  // user_action_logs.
  source: "ADC_EVENT" | "HMS_ACTION";
  record_id: number;
  cabinet_id: string | null;
  ward_id: string | null;
  user_id: string | null;
  username: string | null;
  medication_id: string | null;
  medication_name: string | null;
  order_id: string | null;
  event_type: string;
  quantity: number | null;
  // SUCCESS, DENIED or FAILED for HMS actions; null for ADC events.
  outcome: string | null;
  // When it happened on the ADC or HMS, in Unix seconds.
  occurred_at: number;
  // When the HMS stored it. Much later than occurred_at for events the ADC
  // buffered while offline.
  received_at: number;
  details_json: string;
};

export type HistoryResult = {
  records: HistoryRecord[];
  // True when more records matched than HISTORY_MAX_RECORDS.
  truncated: boolean;
};

export type HistoryFilterOptions = {
  cabinets: { cabinet_id: string; ward_id: string }[];
  users: { user_id: string; username: string }[];
  medications: { medication_id: string; name: string }[];
  eventTypes: string[];
};

// The database timed out or failed during a search. The search can be
// tried again.
export class HistoryUnavailableError extends Error {}

const globalForHistory = globalThis as typeof globalThis & {
  hmsHistoryDb?: Promise<Database>;
};

// Returns the read-only connection, opening it on first use.
export function getHistoryDb(): Promise<Database> {
  if (!globalForHistory.hmsHistoryDb) {
    globalForHistory.hmsHistoryDb = openHistoryDb().catch((err) => {
      globalForHistory.hmsHistoryDb = undefined;
      throw err;
    });
  }
  return globalForHistory.hmsHistoryDb;
}

// Closes the read-only connection. Used by tests and after a failure.
export async function closeHistoryDb(): Promise<void> {
  const pending = globalForHistory.hmsHistoryDb;
  globalForHistory.hmsHistoryDb = undefined;
  if (pending) await (await pending).close().catch(() => {});
}

async function openHistoryDb(): Promise<Database> {
  // The main connection creates the tables, so it must open first.
  await getDb();
  const db = await open({
    filename: config.dbFile,
    driver: sqlite3.Database,
    mode: sqlite3.OPEN_READONLY,
  });
  await db.exec("PRAGMA query_only = ON;");
  return db;
}

// Finds the records matching the filters, sorted by cabinet and then by
// time. HMS actions with no cabinet come last.
export async function searchHistory(
  filters: HistoryFilters,
  { timeoutMs = T_HISTORY_MS }: { timeoutMs?: number } = {},
): Promise<HistoryResult> {
  const { sql, params } = buildSearch(filters);
  const rows = await runWithTimeout<HistoryRecord[]>(
    (db) => db.all<HistoryRecord[]>(sql, params),
    timeoutMs,
  );
  return {
    records: rows.slice(0, HISTORY_MAX_RECORDS),
    truncated: rows.length > HISTORY_MAX_RECORDS,
  };
}

// The values offered in the page's filter lists.
export async function getHistoryFilterOptions(): Promise<HistoryFilterOptions> {
  return runWithTimeout(async (db) => {
    const [cabinets, users, medications, types] = await Promise.all([
      db.all("SELECT cabinet_id, ward_id FROM cabinets ORDER BY cabinet_id"),
      db.all("SELECT user_id, username FROM users ORDER BY username"),
      db.all("SELECT medication_id, name FROM medications ORDER BY name"),
      db.all<{ event_type: string }[]>(
        `SELECT event_type FROM event_records
         UNION
         SELECT action FROM user_action_logs
         ORDER BY 1`,
      ),
    ]);
    return {
      cabinets,
      users,
      medications,
      eventTypes: types.map((row) => row.event_type),
    };
  }, T_HISTORY_MS);
}

function buildSearch(filters: HistoryFilters): {
  sql: string;
  params: Record<string, string | number>;
} {
  const params: Record<string, string | number> = {
    $from: filters.from,
    $to: filters.to,
    // One extra row shows whether there were more than the limit.
    $limit: HISTORY_MAX_RECORDS + 1,
  };
  const events = ["e.occurred_at >= $from", "e.occurred_at < $to"];
  const actions = ["l.occurred_at >= $from", "l.occurred_at < $to"];

  if (filters.cabinetId) {
    params.$cabinetId = filters.cabinetId;
    events.push("e.cabinet_id = $cabinetId");
    actions.push("l.cabinet_id = $cabinetId");
  }
  if (filters.userId) {
    params.$userId = filters.userId;
    events.push("e.user_id = $userId");
    actions.push("l.user_id = $userId");
  }
  if (filters.medicationId) {
    params.$medicationId = filters.medicationId;
    events.push("e.medication_id = $medicationId");
    actions.push("l.medication_id = $medicationId");
  }
  if (filters.eventType) {
    params.$eventType = filters.eventType;
    events.push("e.event_type = $eventType");
    actions.push("l.action = $eventType");
  }

  const sql = `
    SELECT * FROM (
      SELECT
        'ADC_EVENT' AS source,
        e.event_id AS record_id,
        e.cabinet_id,
        e.ward_id_at_event AS ward_id,
        e.user_id,
        u.username,
        e.medication_id,
        m.name AS medication_name,
        e.order_id,
        e.event_type,
        e.quantity,
        NULL AS outcome,
        e.occurred_at,
        e.received_at,
        e.details_json
      FROM event_records e
      LEFT JOIN users u ON u.user_id = e.user_id
      LEFT JOIN medications m ON m.medication_id = e.medication_id
      WHERE ${events.join(" AND ")}

      UNION ALL

      SELECT
        'HMS_ACTION',
        l.log_id,
        l.cabinet_id,
        c.ward_id,
        l.user_id,
        COALESCE(u.username, l.attempted_username),
        l.medication_id,
        m.name,
        NULL,
        l.action,
        NULL,
        l.outcome,
        l.occurred_at,
        l.occurred_at,
        l.details_json
      FROM user_action_logs l
      LEFT JOIN users u ON u.user_id = l.user_id
      LEFT JOIN medications m ON m.medication_id = l.medication_id
      LEFT JOIN cabinets c ON c.cabinet_id = l.cabinet_id
      WHERE ${actions.join(" AND ")}
    )
    ORDER BY cabinet_id IS NULL, cabinet_id, occurred_at, source, record_id
    LIMIT $limit`;

  return { sql, params };
}

// Runs a read on the read-only connection (also used by inventory
// reports), stopping it if it takes longer than timeoutMs. Any failure
// becomes a HistoryUnavailableError so the page can offer a retry.
export async function runWithTimeout<T>(
  read: (db: Database) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let db: Database;
  try {
    db = await getHistoryDb();
  } catch (err) {
    console.error("[history] could not open the database:", err);
    throw new HistoryUnavailableError("The history database is unavailable.");
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // Stops the running query; it then fails with SQLITE_INTERRUPT.
    db.getDatabaseInstance().interrupt();
  }, timeoutMs);

  try {
    return await read(db);
  } catch (err) {
    if (timedOut) {
      throw new HistoryUnavailableError(
        "The history search took too long and was stopped.",
      );
    }
    console.error("[history] search failed:", err);
    // Reopen on the next search in case the connection broke.
    await closeHistoryDb();
    throw new HistoryUnavailableError("The history database is unavailable.");
  } finally {
    clearTimeout(timer);
  }
}

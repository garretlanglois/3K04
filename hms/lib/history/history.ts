/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Searches stored ADC events and HMS action records for the
 * Reports & History page (HMS-FR-005, US-HMS-04). The queries run on the
 * read-only connection in db.ts, and a search that runs past T_HISTORY is
 * stopped.
 */

import { HISTORY_MAX_RECORDS, T_HISTORY_MS } from "../../conf/constants";
import {
  logAction,
  selectHistory,
  selectHistoryFilterOptions,
  withTransaction,
  type HistoryRow,
} from "../db";
import type { HistoryFilters } from "./historyFilters";

export type HistoryRecord = {
  // ADC_EVENT: an event an ADC reported. HMS_ACTION: something done on the
  // HMS, such as a login or a registry edit.
  source: "ADC_EVENT" | "HMS_ACTION";
  recordId: number;
  cabinetId: string | null;
  wardId: string | null;
  userId: string | null;
  username: string | null;
  medicationId: string | null;
  medicationName: string | null;
  orderId: string | null;
  eventType: string;
  quantity: number | null;
  // SUCCESS, DENIED or FAILED for HMS actions; null for ADC events.
  outcome: string | null;
  // When it happened on the ADC or HMS, in Unix seconds.
  occurredAt: number;
  // When the HMS stored it. Much later than occurredAt for events the ADC
  // buffered while offline.
  receivedAt: number;
  details: Record<string, unknown>;
};

export type HistoryResult = {
  records: HistoryRecord[];
  // True when more records matched than HISTORY_MAX_RECORDS.
  truncated: boolean;
};

export type HistoryFilterOptions = {
  cabinets: { cabinetId: string; wardId: string }[];
  users: { userId: string; username: string }[];
  medications: { medicationId: string; name: string }[];
  eventTypes: string[];
};

// Finds the records matching the filters, sorted by cabinet and then by
// time. HMS actions with no cabinet come last. A search made for a user
// is logged as HISTORY_QUERY (HMS-FR-019).
export async function searchHistory(
  filters: HistoryFilters,
  {
    timeoutMs = T_HISTORY_MS,
    requestedBy,
  }: { timeoutMs?: number; requestedBy?: string } = {},
): Promise<HistoryResult> {
  if (requestedBy) {
    await withTransaction((db) =>
      logAction(db, {
        userId: requestedBy,
        cabinetId: filters.cabinetId,
        action: "HISTORY_QUERY",
        targetType: "HISTORY",
        outcome: "SUCCESS",
        details: filters,
        now: Math.floor(Date.now() / 1000),
      }),
    );
  }
  // One extra row shows whether there were more than the limit.
  const rows = await selectHistory(filters, HISTORY_MAX_RECORDS + 1, timeoutMs);
  return {
    records: rows.slice(0, HISTORY_MAX_RECORDS).map(toRecord),
    truncated: rows.length > HISTORY_MAX_RECORDS,
  };
}

// The values offered in the page's filter lists.
export async function getHistoryFilterOptions(): Promise<HistoryFilterOptions> {
  const rows = await selectHistoryFilterOptions(T_HISTORY_MS);
  return {
    cabinets: rows.cabinets.map((c) => ({
      cabinetId: c.cabinet_id,
      wardId: c.ward_id,
    })),
    users: rows.users.map((u) => ({ userId: u.user_id, username: u.username })),
    medications: rows.medications.map((m) => ({
      medicationId: m.medication_id,
      name: m.name,
    })),
    eventTypes: rows.eventTypes,
  };
}

function toRecord(row: HistoryRow): HistoryRecord {
  return {
    source: row.source,
    recordId: row.record_id,
    cabinetId: row.cabinet_id,
    wardId: row.ward_id,
    userId: row.user_id,
    username: row.username,
    medicationId: row.medication_id,
    medicationName: row.medication_name,
    orderId: row.order_id,
    eventType: row.event_type,
    quantity: row.quantity,
    outcome: row.outcome,
    occurredAt: row.occurred_at,
    receivedAt: row.received_at,
    details: JSON.parse(row.details_json),
  };
}

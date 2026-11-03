/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Searches stored ADC events and HMS action records for the
 * Reports & History page (HMS-FR-005, US-HMS-04). The queries run on the
 * read-only connection in db.ts, and a search that runs past T_HISTORY is
 * stopped.
 */

import { HISTORY_MAX_RECORDS, T_HISTORY_MS } from "../../conf/constants";
import { selectHistory, selectHistoryFilterOptions } from "../db";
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

// Finds the records matching the filters, sorted by cabinet and then by
// time. HMS actions with no cabinet come last.
export async function searchHistory(
  filters: HistoryFilters,
  { timeoutMs = T_HISTORY_MS }: { timeoutMs?: number } = {},
): Promise<HistoryResult> {
  // One extra row shows whether there were more than the limit.
  const rows = await selectHistory(filters, HISTORY_MAX_RECORDS + 1, timeoutMs);
  return {
    records: rows.slice(0, HISTORY_MAX_RECORDS),
    truncated: rows.length > HISTORY_MAX_RECORDS,
  };
}

// The values offered in the page's filter lists.
export function getHistoryFilterOptions(): Promise<HistoryFilterOptions> {
  return selectHistoryFilterOptions(T_HISTORY_MS);
}

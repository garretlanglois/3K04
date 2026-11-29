/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: The filters for a history search (HMS-FR-005) and the checks on
 * them. Shared by the Reports & History page and the /api/history route,
 * so an invalid search is stopped before it reaches the database.
 */

import { HISTORY_MAX_RANGE_DAYS } from "../../conf/constants";

export type HistoryFilters = {
  // Unix seconds. from is inclusive, to is exclusive.
  from: number;
  to: number;
  cabinetId?: string;
  userId?: string;
  medicationId?: string;
  eventType?: string;
};

export type FilterCheck =
  { ok: true; filters: HistoryFilters } | { ok: false; error: string };

const DAY_SECONDS = 24 * 60 * 60;

// A range of whole local days can be an hour longer when clocks change
// for daylight saving time.
const MAX_RANGE_SECONDS = HISTORY_MAX_RANGE_DAYS * DAY_SECONDS + 60 * 60;

const OPTIONAL_FIELDS = [
  "cabinetId",
  "userId",
  "medicationId",
  "eventType",
] as const;

// Reads and checks filters from URL search parameters.
export function parseHistoryFilters(params: URLSearchParams): FilterCheck {
  const from = readTime(params.get("from"));
  const to = readTime(params.get("to"));
  if (from === null || to === null) {
    return { ok: false, error: "Choose a start date and an end date." };
  }

  const filters: HistoryFilters = { from, to };
  for (const field of OPTIONAL_FIELDS) {
    const value = params.get(field)?.trim();
    if (value) filters[field] = value;
  }
  return checkHistoryFilters(filters);
}

export function checkHistoryFilters(filters: HistoryFilters): FilterCheck {
  if (filters.to <= filters.from) {
    return { ok: false, error: "The end date is before the start date." };
  }
  if (filters.to - filters.from > MAX_RANGE_SECONDS) {
    return {
      ok: false,
      error: `Choose a date range of ${HISTORY_MAX_RANGE_DAYS} days or less.`,
    };
  }
  return { ok: true, filters };
}

export function toSearchParams(filters: HistoryFilters): URLSearchParams {
  const params = new URLSearchParams({
    from: String(filters.from),
    to: String(filters.to),
  });
  for (const field of OPTIONAL_FIELDS) {
    const value = filters[field];
    if (value) params.set(field, value);
  }
  return params;
}

// Converts dates picked on the page ("YYYY-MM-DD", local time) to a range
// covering both whole days.
export function rangeFromDates(
  startDate: string,
  endDate: string,
): { from: number; to: number } | null {
  const start = parseLocalDate(startDate);
  const end = parseLocalDate(endDate);
  if (!start || !end) return null;

  // The day after the end date, so the whole end date is included.
  end.setDate(end.getDate() + 1);
  return {
    from: Math.floor(start.getTime() / 1000),
    to: Math.floor(end.getTime() / 1000),
  };
}

function parseLocalDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [, year, month, day] = match.map(Number);
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? null : date;
}

function readTime(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const time = Number(value);
  return Number.isSafeInteger(time) ? time : null;
}

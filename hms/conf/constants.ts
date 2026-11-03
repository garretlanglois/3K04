/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Fixed system constants from the SRS. Unlike config.ts, nothing
 * here comes from the environment, so browser code can import it too.
 */

// T_HISTORY (HMS-FR-005): longest a history search may take, in ms.
export const T_HISTORY_MS = 10_000;

// Longest date range one history search may cover (HMS-FR-005).
export const HISTORY_MAX_RANGE_DAYS = 30;

// T_REPORT (HMS-FR-001): longest an inventory report may take, in ms.
export const T_REPORT_MS = 10_000;

// Inventory reports list the faults from this many days back.
export const REPORT_FAULT_DAYS = 30;

// Most records one history search returns. Narrower filters show the rest.
export const HISTORY_MAX_RECORDS = 5000;

// T_HB (HMS-FR-006): time between ADC heartbeats, in seconds.
export const T_HB_SECONDS = 10;

// N_MISS (HMS-FR-006): heartbeats an ADC can miss before it is Offline.
export const N_MISS = 3;

// T_ALARM (HMS-FR-004): longest from receiving an alarm until the
// dashboard shows it, in ms.
export const T_ALARM_MS = 10_000;

// How often the dashboard reloads its data (HMS-FR-011: within 5 s).
export const DASHBOARD_REFRESH_MS = 5000;

// T_HMS_SESSION (HMS-NFR-004): a session locks after this long, in
// seconds, without user input.
export const T_HMS_SESSION_SECONDS = 5 * 60;

// Name of the cookie that holds the browser's session token.
export const SESSION_COOKIE = "hms_session";

// HMS-NFR-017: the minimum time stored events and action logs are kept.
// The HMS never deletes them (database triggers block it), so in practice
// they are kept permanently, which is longer than this minimum.
export const RECORD_RETENTION_MIN_YEARS = 2;

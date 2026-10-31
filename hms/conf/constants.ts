/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Fixed system constants from the SRS. Unlike config.ts, nothing
 * here comes from the environment, so browser code can import it too.
 */

// T_HISTORY (HMS-FR-005): longest a history search may take, in ms.
export const T_HISTORY_MS = 10_000;

// Longest date range one history search may cover (HMS-FR-005).
export const HISTORY_MAX_RANGE_DAYS = 30;

// Most records one history search returns. Narrower filters show the rest.
export const HISTORY_MAX_RECORDS = 5000;

// T_HB (HMS-FR-006): time between ADC heartbeats, in seconds.
export const T_HB_SECONDS = 10;

// N_MISS (HMS-FR-006): heartbeats an ADC can miss before it is Offline.
export const N_MISS = 3;

// How often the dashboard reloads its data (HMS-FR-011: within 5 s).
export const DASHBOARD_REFRESH_MS = 5000;

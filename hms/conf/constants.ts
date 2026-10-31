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

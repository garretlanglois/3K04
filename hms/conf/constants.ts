/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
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

// T_TELEM (HMS-NFR-002): time between ADC STATUS messages, in seconds.
export const T_TELEM_SECONDS = 10;

// T_INGEST (HMS-NFR-005): longest from an ADC creating a log entry until
// the HMS stores it, while connected, in seconds.
export const T_INGEST_SECONDS = 30;

// T_SYNC (HMS-FR-007): the lowest rate the HMS must accept buffered
// messages at after a reconnection, in messages per minute.
export const T_SYNC_PER_MINUTE = 1000;

// T_CLOCK: the largest allowed difference between an ADC's clock and the
// HMS's, in seconds. Messages more than a minute ahead are refused
// (HMS-FR-016, MAX_CLOCK_AHEAD_SECONDS in lib/adc/adcProtocol.ts).
export const T_CLOCK_SECONDS = 5;

// PAR_MIN (HMS-FR-010): the default minimum stock for a medication. Each
// medication can set its own (medications.par_min), as can MAX_DISPENSE
// (medications.max_dispense).
export const PAR_MIN_DEFAULT = 5;

// N_MISS (HMS-FR-006): heartbeats an ADC can miss before it is Offline.
export const N_MISS = 3;

// T_ALARM (HMS-FR-004): longest from receiving an alarm until the
// dashboard shows it, in ms.
export const T_ALARM_MS = 10_000;

// T_DOSE_WINDOW (HMS-FR-009): how long after its scheduled time a dose can
// be dispensed before it counts as missed, in seconds.
export const T_DOSE_WINDOW_SECONDS = 30 * 60;

// T_ESCALATE (HMS-FR-013): how long a critical alarm can go unacknowledged
// before it is escalated to charge nurses, in seconds.
export const T_ESCALATE_SECONDS = 60;

// T_ACK (INT-FR-002, HMS-NFR-012): how long to wait for an ACK before a
// message is resent, in seconds.
export const T_ACK_SECONDS = 10;

// T_RETRY (HMS-FR-007): how often the HMS tries to reach an Offline ADC,
// in seconds.
export const T_RETRY_SECONDS = 10;

// T_DASH (HMS-FR-011, HMS-NFR-006): longest from the HMS receiving an
// update until the dashboard shows it, in seconds.
export const T_DASH_SECONDS = 2;

// How often the dashboard reloads its data. Well under T_DASH, so a change
// shows within T_DASH and a silent ADC is labelled stale within
// N_MISS x T_HB + T_DASH (HMS-NFR-011).
export const DASHBOARD_REFRESH_MS = 1000;

// T_HMS_SESSION (HMS-NFR-004): a session locks after this long, in
// seconds, without user input.
export const T_HMS_SESSION_SECONDS = 5 * 60;

// Name of the cookie that holds the browser's session token.
export const SESSION_COOKIE = "hms_session";

// HMS-NFR-017: the minimum time stored events and action logs are kept.
// The HMS never deletes them (database triggers block it), so in practice
// they are kept permanently, which is longer than this minimum.
export const RECORD_RETENTION_MIN_YEARS = 2;

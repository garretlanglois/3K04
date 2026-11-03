/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Reads the registered ADCs and their latest status for the
 * dashboard (HMS-FR-011): ward, connection state, mode, active alarm
 * count, last message time and whether their configuration is current.
 */

import { N_MISS, T_HB_SECONDS } from "../conf/constants";
import { getDb } from "./db";

export type ConnectionState = "ONLINE" | "OFFLINE" | "DATA_ERROR";

export type CabinetOverview = {
  cabinetId: string;
  wardId: string;
  wardName: string;
  connection: ConnectionState;
  // Last mode the ADC reported; null if it never sent a STATUS.
  mode: string | null;
  activeAlarms: number;
  // Unix seconds; null if the ADC never sent a valid message.
  lastMessageAt: number | null;
  // null when the HMS has no configuration to compare against yet.
  configCurrent: boolean | null;
};

type Row = {
  cabinet_id: string;
  ward_id: string;
  ward_name: string;
  connection_state: ConnectionState | null;
  mode: string | null;
  last_valid_message_at: number | null;
  active_alarms: number;
  config_current: 0 | 1 | null;
};

// Every active (not retired) ADC, sorted by cabinet ID, and the time
// (Unix seconds) the overview was read.
export async function getCabinetOverview(): Promise<{
  now: number;
  cabinets: CabinetOverview[];
}> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  const rows = await db.all<Row[]>(`
    SELECT
      c.cabinet_id,
      c.ward_id,
      w.name AS ward_name,
      s.connection_state,
      s.mode,
      s.last_valid_message_at,
      (SELECT COUNT(*) FROM alarms a
       WHERE a.cabinet_id = c.cabinet_id
         AND a.cleared_at IS NULL
         AND a.superseded_by_alarm_id IS NULL) AS active_alarms,
      CASE
        WHEN NOT EXISTS (SELECT 1 FROM configuration_versions) THEN NULL
        WHEN EXISTS (
          SELECT 1
          FROM (SELECT config_type, MAX(config_id) AS latest
                FROM configuration_versions GROUP BY config_type) v
          LEFT JOIN cabinet_config_state cs
            ON cs.cabinet_id = c.cabinet_id AND cs.config_type = v.config_type
          WHERE cs.acknowledged_config_id IS NOT v.latest
        ) THEN 0
        ELSE 1
      END AS config_current
    FROM cabinets c
    JOIN wards w ON w.ward_id = c.ward_id
    LEFT JOIN cabinet_status s ON s.cabinet_id = c.cabinet_id
    WHERE c.is_active = 1
    ORDER BY c.cabinet_id`);

  const cabinets = rows.map((row) => ({
    cabinetId: row.cabinet_id,
    wardId: row.ward_id,
    wardName: row.ward_name,
    connection: connectionState(row, now),
    mode: row.mode,
    activeAlarms: row.active_alarms,
    lastMessageAt: row.last_valid_message_at,
    configCurrent:
      row.config_current === null ? null : row.config_current === 1,
  }));
  return { now, cabinets };
}

// An ADC is Online only if a valid message arrived within N_MISS
// heartbeats (HMS-FR-006). The stored state can't be trusted alone,
// because nothing marks a silent ADC Offline in the database yet.
export function connectionState(
  row: Pick<Row, "connection_state" | "last_valid_message_at">,
  now: number,
): ConnectionState {
  if (row.connection_state === "DATA_ERROR") return "DATA_ERROR";
  const heardRecently =
    row.last_valid_message_at !== null &&
    now - row.last_valid_message_at <= N_MISS * T_HB_SECONDS;
  return row.connection_state === "ONLINE" && heardRecently
    ? "ONLINE"
    : "OFFLINE";
}

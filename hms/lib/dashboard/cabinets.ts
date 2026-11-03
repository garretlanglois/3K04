/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Reads the registered ADCs and their latest status for the
 * dashboard (HMS-FR-011): ward, connection state, mode, active alarm
 * count, last message time and whether their configuration is current.
 */

import { N_MISS, T_HB_SECONDS } from "../../conf/constants";
import { selectCabinetOverview, type CabinetOverviewRow } from "../db";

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

// Every active (not retired) ADC, sorted by cabinet ID, and the time
// (Unix seconds) the overview was read.
export async function getCabinetOverview(): Promise<{
  now: number;
  cabinets: CabinetOverview[];
}> {
  const now = Math.floor(Date.now() / 1000);
  const rows = await selectCabinetOverview();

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
  row: Pick<CabinetOverviewRow, "connection_state" | "last_valid_message_at">,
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

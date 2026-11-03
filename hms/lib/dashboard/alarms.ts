/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Reads the active alarms for the dashboard (HMS-FR-004). An
 * alarm is active until its condition clears or another alarm replaces it,
 * such as one NETWORK_OUTAGE alarm replacing each ADC_OFFLINE on a ward.
 * Alarms from retired cabinets are not shown. Each alarm carries its ADC's
 * current state, worked out the same way as on the cabinet cards.
 */

import { connectionState, type ConnectionState } from "./cabinets";
import { selectActiveAlarms } from "../db";

export type Severity = "CRITICAL" | "WARNING" | "INFO";

export type ActiveAlarm = {
  alarmId: string;
  type: string;
  severity: Severity;
  // null for ward-wide alarms such as NETWORK_OUTAGE.
  cabinetId: string | null;
  wardName: string;
  medicationName: string | null;
  orderId: string | null;
  // Unix seconds.
  raisedAt: number;
  acknowledgedBy: string | null;
  acknowledgedAt: number | null;
  escalatedAt: number | null;
  // The ADC's connection and last reported mode; null for ward-wide alarms.
  adcState: { connection: ConnectionState; mode: string | null } | null;
};

// Active alarms, most severe first and then newest first, and the time
// (Unix seconds) they were read.
export async function getActiveAlarms(): Promise<{
  now: number;
  alarms: ActiveAlarm[];
}> {
  const now = Math.floor(Date.now() / 1000);
  const rows = await selectActiveAlarms();

  const alarms = rows.map((row) => ({
    alarmId: row.alarm_id,
    type: row.type,
    severity: row.severity,
    cabinetId: row.cabinet_id,
    wardName: row.ward_name,
    medicationName: row.medication_name,
    orderId: row.order_id,
    raisedAt: row.raised_at,
    acknowledgedBy: row.acknowledged_by,
    acknowledgedAt: row.acknowledged_at,
    escalatedAt: row.escalated_at,
    adcState: row.cabinet_id
      ? { connection: connectionState(row, now), mode: row.mode }
      : null,
  }));
  return { now, alarms };
}

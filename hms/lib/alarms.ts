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
import { getDb } from "./db";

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

type Row = {
  alarm_id: string;
  type: string;
  severity: Severity;
  cabinet_id: string | null;
  ward_name: string;
  medication_name: string | null;
  order_id: string | null;
  raised_at: number;
  acknowledged_by: string | null;
  acknowledged_at: number | null;
  escalated_at: number | null;
  connection_state: ConnectionState | null;
  last_valid_message_at: number | null;
  mode: string | null;
};

// Active alarms, most severe first and then newest first, and the time
// (Unix seconds) they were read.
export async function getActiveAlarms(): Promise<{
  now: number;
  alarms: ActiveAlarm[];
}> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  const rows = await db.all<Row[]>(`
    SELECT
      a.alarm_id,
      a.type,
      a.severity,
      a.cabinet_id,
      w.name AS ward_name,
      COALESCE(m.name, a.medication_id) AS medication_name,
      a.order_id,
      a.raised_at,
      COALESCE(u.username, a.acknowledged_by) AS acknowledged_by,
      a.acknowledged_at,
      a.escalated_at,
      s.connection_state,
      s.last_valid_message_at,
      s.mode
    FROM alarms a
    JOIN wards w ON w.ward_id = a.ward_id
    LEFT JOIN medications m ON m.medication_id = a.medication_id
    LEFT JOIN users u ON u.user_id = a.acknowledged_by
    LEFT JOIN cabinets c ON c.cabinet_id = a.cabinet_id
    LEFT JOIN cabinet_status s ON s.cabinet_id = a.cabinet_id
    WHERE a.cleared_at IS NULL
      AND a.superseded_by_alarm_id IS NULL
      -- Retired cabinets leave every list (HMS-FR-017).
      AND (a.cabinet_id IS NULL OR c.is_active = 1)
    ORDER BY
      CASE a.severity
        WHEN 'CRITICAL' THEN 0
        WHEN 'WARNING' THEN 1
        ELSE 2
      END,
      a.raised_at DESC,
      a.alarm_id`);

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

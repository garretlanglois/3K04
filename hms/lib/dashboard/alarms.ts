/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: The alarms on the dashboard (HMS-FR-004, HMS-FR-012,
 * HMS-FR-013). An alarm stays listed until it is both acknowledged and
 * cleared, unless another alarm replaces it (such as one NETWORK_OUTAGE
 * replacing each ADC_OFFLINE on a ward). Critical alarms not acknowledged
 * within T_ESCALATE are escalated to charge nurses. Alarms from retired
 * cabinets are not shown. Each alarm carries its ADC's current state,
 * worked out the same way as on the cabinet cards.
 */

import { T_ESCALATE_SECONDS } from "../../conf/constants";
import type { SessionUser } from "../accounts/auth";
import { requirePermission } from "../accounts/permissions";
import { nowSeconds } from "../adc/adcProtocol";
import {
  acknowledgeAlarmRow,
  escalateAlarmRows,
  logAction,
  selectActiveAlarms,
  withTransaction,
} from "../db";
import { connectionState, type ConnectionState } from "./cabinets";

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
  // When the condition cleared; null while it's still happening.
  clearedAt: number | null;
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
    clearedAt: row.cleared_at,
    escalatedAt: row.escalated_at,
    adcState: row.cabinet_id
      ? { connection: connectionState(row, now), mode: row.mode }
      : null,
  }));
  return { now, alarms };
}

// Acknowledges an alarm for the user, logged as ALARM_ACK. Roles that may
// not are refused and logged as ACCESS_DENIED. If the alarm has already
// cleared it leaves the list, logged as ALARM_CLOSED (by a trigger in
// db.ts).
export async function acknowledgeAlarm(
  user: SessionUser,
  alarmId: string,
  now: number = nowSeconds(),
): Promise<void> {
  await requirePermission(
    user,
    "ACKNOWLEDGE_ALARMS",
    { type: "ALARM", id: alarmId },
    now,
  );
  await withTransaction(async (db) => {
    if (!(await acknowledgeAlarmRow(db, alarmId, user.userId, now))) return;
    await logAction(db, {
      userId: user.userId,
      action: "ALARM_ACK",
      targetType: "ALARM",
      targetId: alarmId,
      outcome: "SUCCESS",
      now,
    });
  });
}

// Escalates critical alarms unacknowledged for T_ESCALATE (HMS-FR-013).
export function escalateAlarms(now: number = nowSeconds()): Promise<void> {
  return escalateAlarmRows(now - T_ESCALATE_SECONDS, now);
}

// The escalated, unacknowledged alarms to put in front of this user
// (HMS-FR-013). Only charge nurses receive them; other roles are refused
// and logged as ACCESS_DENIED, so check roleCan first on every page load.
export async function escalatedFor(
  user: SessionUser,
  alarms: ActiveAlarm[],
): Promise<ActiveAlarm[]> {
  await requirePermission(user, "RECEIVE_ESCALATIONS", { type: "ALARM" });
  return alarms.filter((a) => a.escalatedAt && !a.acknowledgedAt);
}

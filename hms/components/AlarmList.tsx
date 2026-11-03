/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: The list of active alarms (HMS-FR-004, HMS-FR-012, HMS-FR-013),
 * shown on the dashboard and the Alarms page: severity by icon, text and
 * colour, the ADC's state, an Acknowledge button for roles that may, a
 * banner of escalated alarms for charge nurses, and a tone while a
 * critical alarm is unacknowledged. Also the time and connection labels
 * the dashboard's ADC cards share.
 */

import { Info, OctagonAlert, TriangleAlert } from "lucide-react";
import { connection } from "next/server";
import { acknowledgeAction } from "@/app/alarmActions";
import { AlarmTone } from "@/components/AlarmTone";
import { Button } from "@/components/ui/button";
import { roleCan } from "@/conf/roles";
import { requireUser } from "@/lib/accounts/session";
import {
  escalatedFor,
  getActiveAlarms,
  type ActiveAlarm,
  type Severity,
} from "@/lib/dashboard/alarms";
import type { ConnectionState } from "@/lib/dashboard/cabinets";

export const CONNECTION_LABELS: Record<ConnectionState, string> = {
  ONLINE: "Online",
  OFFLINE: "Offline",
  DATA_ERROR: "Data error",
};

export function timeSince(time: number | null, now: number): string {
  if (time === null) return "Never";
  const seconds = Math.max(0, now - time);
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} days ago`;
}

export function formatClock(seconds: number): string {
  return new Date(seconds * 1000).toLocaleTimeString();
}

export async function AlarmCards() {
  // Read the database on each request, not once at build time.
  await connection();
  // Only signed-in users see HMS data.
  const user = await requireUser();
  const canAcknowledge = roleCan(user.role, "ACKNOWLEDGE_ALARMS");

  let active: { now: number; alarms: ActiveAlarm[] };
  try {
    active = await getActiveAlarms();
  } catch (err) {
    console.error("[dashboard] could not load alarms:", err);
    return (
      <p role="alert" className="w-80 font-semibold text-red-700">
        The alarms could not be loaded from the HMS database.
      </p>
    );
  }

  const { now, alarms } = active;
  const unacknowledged = alarms.filter((a) => !a.acknowledgedAt);
  // Escalated critical alarms are put in front of charge nurses (HMS-FR-013).
  const escalated = roleCan(user.role, "RECEIVE_ESCALATIONS")
    ? await escalatedFor(user, alarms)
    : [];
  if (alarms.length === 0) {
    return <p className="w-80">No active alarms.</p>;
  }
  return (
    <div className="flex flex-col gap-4">
      <AlarmTone
        active={unacknowledged.some(
          (a) => a.severity === "CRITICAL" && !a.clearedAt,
        )}
      />
      {escalated.length > 0 && (
        <p
          role="alert"
          className="w-80 border-2 border-black bg-red-100 p-3 font-semibold text-black"
        >
          Escalated to you: {escalated.length} critical alarm
          {escalated.length === 1 ? " has" : "s have"} not been acknowledged for
          over a minute.
        </p>
      )}
      {alarms.map((alarm) => (
        <AlarmCard
          key={alarm.alarmId}
          alarm={alarm}
          now={now}
          canAcknowledge={canAcknowledge}
        />
      ))}
    </div>
  );
}

// Severity is shown by icon and text as well as colour (HMS-NFR-008).
const SEVERITY_STYLES: Record<Severity, string> = {
  CRITICAL: "bg-red-100",
  WARNING: "bg-amber-100",
  INFO: "bg-white",
};
const SEVERITY_ICONS = {
  CRITICAL: OctagonAlert,
  WARNING: TriangleAlert,
  INFO: Info,
};

function AlarmCard({
  alarm,
  now,
  canAcknowledge,
}: {
  alarm: ActiveAlarm;
  now: number;
  canAcknowledge: boolean;
}) {
  const Icon = SEVERITY_ICONS[alarm.severity];
  return (
    <div
      // Only unacknowledged critical alarms interrupt screen readers.
      role={
        alarm.severity === "CRITICAL" && !alarm.acknowledgedAt
          ? "alert"
          : undefined
      }
      className={`w-80 border-2 border-black p-4 text-black shadow-lg ${
        SEVERITY_STYLES[alarm.severity]
      }`}
    >
      <p
        className={`flex items-center gap-1 text-xs font-semibold tracking-widest ${
          alarm.severity === "CRITICAL" ? "text-red-700" : ""
        }`}
      >
        <Icon aria-hidden className="size-4" />
        {alarm.severity}
      </p>
      <h2 className="font-semibold">{formatAlarmType(alarm.type)}</h2>
      <p className="text-xs">
        {alarm.cabinetId ? `${alarm.cabinetId} · ` : ""}
        {alarm.wardName}
      </p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 text-xs">
        <dt>Raised</dt>
        <dd>
          {formatClock(alarm.raisedAt)} ({timeSince(alarm.raisedAt, now)})
        </dd>
        {alarm.adcState && (
          <>
            <dt>ADC state</dt>
            <dd>
              {CONNECTION_LABELS[alarm.adcState.connection]}
              {alarm.adcState.mode && ` · ${alarm.adcState.mode} mode`}
            </dd>
          </>
        )}
        {alarm.medicationName && (
          <>
            <dt>Medication</dt>
            <dd>{alarm.medicationName}</dd>
          </>
        )}
        {alarm.orderId && (
          <>
            <dt>Dose order</dt>
            <dd>{alarm.orderId}</dd>
          </>
        )}
        <dt>Status</dt>
        <dd>
          {alarm.clearedAt ? "Resolved, " : ""}
          {alarm.acknowledgedAt
            ? `acknowledged by ${alarm.acknowledgedBy}`
            : "not acknowledged"}
          {alarm.escalatedAt ? " · Escalated" : ""}
        </dd>
      </dl>
      {canAcknowledge && !alarm.acknowledgedAt && (
        <form action={acknowledgeAction} className="mt-3">
          <input type="hidden" name="alarmId" value={alarm.alarmId} />
          <Button type="submit" size="sm">
            Acknowledge
          </Button>
        </form>
      )}
    </div>
  );
}

// "LOW_STOCK" -> "Low stock"
function formatAlarmType(type: string): string {
  const words = type.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

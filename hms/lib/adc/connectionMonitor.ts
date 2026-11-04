/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Watches each ADC's connection (HMS-FR-006, HMS-FR-007,
 * HMS-FR-018). An ADC with no valid message for N_MISS x T_HB is marked
 * Offline and an ADC_OFFLINE alarm is raised; when every ADC on a ward goes
 * down together, one NETWORK_OUTAGE alarm replaces those. Every T_RETRY the
 * HMS sends each Offline ADC a STATUS_REQUEST to try to reach it. Coming
 * back Online is handled when its next valid message is stored
 * (adcIngest.ts).
 */

import { randomUUID } from "node:crypto";
import { N_MISS, T_HB_SECONDS, T_RETRY_SECONDS } from "../../conf/constants";
import {
  hasActiveOutage,
  insertHmsAlarm,
  markCabinetOffline,
  selectMonitoredCabinets,
  supersedeOfflineAlarms,
  withTransaction,
  type MonitoredCabinet,
} from "../db";
import { nowSeconds } from "./adcProtocol";

// Crossing module boundary
import { sendMessage } from "./adcLink";

const OFFLINE_AFTER = N_MISS * T_HB_SECONDS;

// When the HMS last tried to reach each Offline ADC.
const lastAttempt = new Map<string, number>();

// When tracking started. After a restart, silence is counted from then,
// so ADCs get N_MISS x T_HB to report in before they're marked Offline.
let trackingSince = 0;

export function startTracking(now: number = nowSeconds()): void {
  trackingSince = now;
}

export async function checkConnections(
  now: number = nowSeconds(),
): Promise<void> {
  const cabinets = await selectMonitoredCabinets();
  const silent = (c: MonitoredCabinet) =>
    c.last_valid_message_at !== null &&
    now - Math.max(c.last_valid_message_at, trackingSince) > OFFLINE_AFTER;
  const goingOffline = cabinets.filter(
    (c) => c.connection_state === "ONLINE" && silent(c),
  );

  if (goingOffline.length > 0) {
    await withTransaction(async (db) => {
      for (const c of goingOffline) {
        await markCabinetOffline(db, c.cabinet_id, now);
        await insertHmsAlarm(db, {
          alarmId: `HMS-${randomUUID()}`,
          cabinetId: c.cabinet_id,
          wardId: c.ward_id,
          type: "ADC_OFFLINE",
          severity: "CRITICAL",
          raisedAt: now,
        });
      }
      // A whole ward going silent within N_MISS x T_HB is one network
      // outage, not separate ADC failures (HMS-FR-018).
      for (const wardId of new Set(goingOffline.map((c) => c.ward_id))) {
        const ward = cabinets.filter((c) => c.ward_id === wardId);
        const lastHeard = ward.map((c) => c.last_valid_message_at ?? 0);
        const together =
          ward.length > 1 &&
          ward.every(silent) &&
          Math.max(...lastHeard) - Math.min(...lastHeard) <= OFFLINE_AFTER;
        if (together && !(await hasActiveOutage(db, wardId))) {
          const alarmId = `HMS-${randomUUID()}`;
          await insertHmsAlarm(db, {
            alarmId,
            cabinetId: null,
            wardId,
            type: "NETWORK_OUTAGE",
            severity: "CRITICAL",
            raisedAt: now,
          });
          await supersedeOfflineAlarms(db, wardId, alarmId);
        }
      }
    });
  }

  // Try to reach each Offline ADC every T_RETRY (HMS-FR-007).
  for (const c of cabinets) {
    const offline = c.connection_state !== "ONLINE" || silent(c);
    if (!offline) {
      lastAttempt.delete(c.cabinet_id);
      continue;
    }
    const last = lastAttempt.get(c.cabinet_id);
    if (last !== undefined && now - last < T_RETRY_SECONDS) continue;
    lastAttempt.set(c.cabinet_id, now);
    console.log(`[monitor] trying to reach ${c.cabinet_id} (Offline)`);
    await sendMessage(c.cabinet_id, "STATUS_REQUEST", {}).catch(() => {});
  }
}

/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Runs the HMS's time-based checks once a second, starting at
 * server startup: ADC connection timeouts and reconnection attempts, and
 * escalating unacknowledged critical alarms, missed-dose checks, and
 * sending configuration updates (resent until acknowledged). Each
 * check lives in its own module; this only schedules them.
 */

import { sendQueued } from "./adc/adcLink";
import { queueConfigUpdates } from "./adc/configSync";
import { checkConnections, startTracking } from "./adc/connectionMonitor";
import { escalateAlarms } from "./dashboard/alarms";
import { checkMissedDoses } from "./doses/doseOrders";
import { nowSeconds } from "./adc/adcProtocol";

const CHECKS: (() => Promise<void>)[] = [
  () => checkConnections(),
  () => escalateAlarms(),
  () => checkMissedDoses(),
  () => queueConfigUpdates(nowSeconds()),
  () => sendQueued(),
];

const globalForTimers = globalThis as typeof globalThis & {
  hmsTimers?: ReturnType<typeof setInterval>;
};

export function startTimers(): void {
  if (globalForTimers.hmsTimers) return;
  startTracking();
  let running = false;
  globalForTimers.hmsTimers = setInterval(async () => {
    // Skip a tick rather than overlap a slow one.
    if (running) return;
    running = true;
    for (const check of CHECKS) {
      await check().catch((err) =>
        console.error("[timers] check failed:", err),
      );
    }
    running = false;
  }, 1000);
}

export function stopTimers(): void {
  clearInterval(globalForTimers.hmsTimers);
  globalForTimers.hmsTimers = undefined;
}

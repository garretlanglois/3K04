/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Builds inventory reports for chosen ADCs (HMS-FR-001,
 * US-HMS-03): each medication and quantity, the last inventory update, and
 * the ADC's faults. Reads use the read-only connection in db.ts, stopped
 * after T_REPORT. An ADC that isn't Online gives no current
 * report; its stored inventory is marked stale (HMS-NFR-011).
 */

import { REPORT_FAULT_DAYS, T_REPORT_MS } from "../../conf/constants";
import { nowSeconds } from "../adc/adcProtocol";
import { connectionState, type ConnectionState } from "../dashboard/cabinets";
import { logAction, selectInventoryReports, withTransaction } from "../db";

export type InventoryReport = {
  cabinetId: string;
  wardName: string;
  connection: ConnectionState;
  // True when the ADC isn't Online, so the inventory is only last known.
  stale: boolean;
  // Unix seconds; null if the ADC never reported its inventory.
  lastInventoryAt: number | null;
  items: {
    drawerId: string;
    medication: string;
    quantity: number;
    parMin: number;
    // When the ADC counted it, in Unix seconds.
    observedAt: number;
  }[];
  // FAULT_DETECTED events from the last REPORT_FAULT_DAYS, newest first.
  faults: { occurredAt: number; fault: string; drawerId: string | null }[];
};

// One report per cabinet ID that exists, in the order given. Each request
// is logged with the user who made it (HMS-FR-019).
export async function getInventoryReports(
  cabinetIds: string[],
  requestedBy: string,
  now: number = nowSeconds(),
): Promise<InventoryReport[]> {
  const faultsSince = now - REPORT_FAULT_DAYS * 24 * 60 * 60;
  const rows = await selectInventoryReports(
    cabinetIds,
    faultsSince,
    T_REPORT_MS,
  );
  await withTransaction((db) =>
    logAction(db, {
      userId: requestedBy,
      action: "INVENTORY_REPORT",
      targetType: "CABINETS",
      outcome: "SUCCESS",
      details: { cabinet_ids: cabinetIds },
      now,
    }),
  );
  return rows.map(({ cabinet, items, faults }) => {
    const connection = connectionState(cabinet, now);
    return {
      cabinetId: cabinet.cabinet_id,
      wardName: cabinet.ward_name,
      connection,
      stale: connection !== "ONLINE",
      lastInventoryAt: items.length
        ? Math.max(...items.map((item) => item.observed_at))
        : null,
      items: items.map((item) => ({
        drawerId: item.drawer_id,
        medication: item.medication,
        quantity: item.quantity,
        parMin: item.par_min,
        observedAt: item.observed_at,
      })),
      faults: faults.map((f) => ({
        occurredAt: f.occurred_at,
        fault: f.fault,
        drawerId: f.drawer_id,
      })),
    };
  });
}

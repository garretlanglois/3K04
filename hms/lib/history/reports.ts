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
import { selectInventoryReports } from "../db";

export type InventoryReport = {
  cabinet_id: string;
  ward_name: string;
  connection: ConnectionState;
  // True when the ADC isn't Online, so the inventory is only last known.
  stale: boolean;
  // Unix seconds; null if the ADC never reported its inventory.
  last_inventory_at: number | null;
  items: {
    drawer_id: string;
    medication: string;
    quantity: number;
    par_min: number;
    // When the ADC counted it, in Unix seconds.
    observed_at: number;
  }[];
  // FAULT_DETECTED events from the last REPORT_FAULT_DAYS, newest first.
  faults: { occurred_at: number; fault: string; drawer_id: string | null }[];
};

// One report per cabinet ID that exists, in the order given.
export async function getInventoryReports(
  cabinetIds: string[],
  now: number = nowSeconds(),
): Promise<InventoryReport[]> {
  const faultsSince = now - REPORT_FAULT_DAYS * 24 * 60 * 60;
  const rows = await selectInventoryReports(
    cabinetIds,
    faultsSince,
    T_REPORT_MS,
  );
  return rows.map(({ cabinet, items, faults }) => {
    const connection = connectionState(cabinet, now);
    return {
      cabinet_id: cabinet.cabinet_id,
      ward_name: cabinet.ward_name,
      connection,
      stale: connection !== "ONLINE",
      last_inventory_at: items.length
        ? Math.max(...items.map((item) => item.observed_at))
        : null,
      items,
      faults,
    };
  });
}

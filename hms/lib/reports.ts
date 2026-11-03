/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Builds inventory reports for chosen ADCs (HMS-FR-001,
 * US-HMS-03): each medication and quantity, the last inventory update, and
 * the ADC's faults. Reads use the history module's read-only connection,
 * stopped after T_REPORT. An ADC that isn't Online gives no current
 * report; its stored inventory is marked stale (HMS-NFR-011).
 */

import { REPORT_FAULT_DAYS, T_REPORT_MS } from "../conf/constants";
import { nowSeconds } from "./adcProtocol";
import { connectionState, type ConnectionState } from "./cabinets";
import { runWithTimeout } from "./history";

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
export function getInventoryReports(
  cabinetIds: string[],
  now: number = nowSeconds(),
): Promise<InventoryReport[]> {
  return runWithTimeout(async (db) => {
    const reports = await Promise.all(
      cabinetIds.map(async (cabinetId) => {
        const cabinet = await db.get(
          `SELECT c.cabinet_id, w.name AS ward_name, s.connection_state,
                  s.last_valid_message_at
           FROM cabinets c JOIN wards w ON w.ward_id = c.ward_id
           LEFT JOIN cabinet_status s ON s.cabinet_id = c.cabinet_id
           WHERE c.cabinet_id = ?`,
          cabinetId,
        );
        if (!cabinet) return null;
        const items = await db.all(
          `SELECT i.drawer_id, m.name AS medication, i.quantity, m.par_min,
                  i.observed_at
           FROM inventory i
           JOIN medications m ON m.medication_id = i.medication_id
           WHERE i.cabinet_id = ? ORDER BY i.drawer_id`,
          cabinetId,
        );
        const faults = await db.all(
          `SELECT occurred_at,
                  COALESCE(json_extract(details_json, '$.fault'), 'Fault') AS fault,
                  json_extract(details_json, '$.drawer_id') AS drawer_id
           FROM event_records
           WHERE cabinet_id = ? AND event_type = 'FAULT_DETECTED'
             AND occurred_at >= ?
           ORDER BY occurred_at DESC`,
          cabinetId,
          now - REPORT_FAULT_DAYS * 24 * 60 * 60,
        );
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
      }),
    );
    return reports.filter((report) => report !== null);
  }, T_REPORT_MS);
}

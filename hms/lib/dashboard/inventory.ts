/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: The list of ADCs that need restocking (HMS-FR-010): each
 * medication whose count is at or below its PAR_MIN, so has an uncleared
 * LOW_STOCK alarm. Counts from an ADC that isn't Online are marked stale
 * (HMS-NFR-011). Only pharmacy technicians and pharmacists may view it.
 */

import type { SessionUser } from "../accounts/auth";
import { requirePermission } from "../accounts/permissions";
import { nowSeconds } from "../adc/adcProtocol";
import { selectRestockList } from "../db";
import { connectionState } from "./cabinets";

export type RestockItem = {
  cabinetId: string;
  wardName: string;
  medication: string;
  quantity: number;
  parMin: number;
  // The ADC isn't Online, so the count is only the last known.
  stale: boolean;
};

export async function getRestockList(
  user: SessionUser,
  now: number = nowSeconds(),
): Promise<RestockItem[]> {
  await requirePermission(user, "VIEW_INVENTORY", { type: "INVENTORY" }, now);
  return (await selectRestockList()).map((row) => ({
    cabinetId: row.cabinet_id,
    wardName: row.ward_name,
    medication: row.medication,
    quantity: row.quantity,
    parMin: row.par_min,
    stale: connectionState(row, now) !== "ONLINE",
  }));
}

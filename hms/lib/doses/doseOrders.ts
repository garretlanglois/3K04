/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Dose orders (HMS-FR-020) and missed-dose checks (HMS-FR-009).
 * Pharmacists create, reschedule and cancel orders, each logged as
 * SCHEDULE_CHANGE. Once an order's time plus T_DOSE_WINDOW passes, a
 * matching dispense marks it DISPENSED (not that it was given); none
 * raises a MISSED_DOSE alarm. While the order's ADC is Offline the check
 * waits for it to reconnect, since it may have dispensed offline. Orders
 * hold no patient information (HMS-NFR-009).
 */

import { randomUUID } from "node:crypto";
import { T_DOSE_WINDOW_SECONDS } from "../../conf/constants";
import type { SessionUser } from "../accounts/auth";
import { requirePermission } from "../accounts/permissions";
import { nowSeconds } from "../adc/adcProtocol";
import { connectionState } from "../dashboard/cabinets";
import {
  changeDoseOrderRow,
  clearMissedDoseAlarm,
  insertDoseOrder,
  insertHmsAlarm,
  logAction,
  selectDoseOrderOptions,
  selectDoseOrders,
  selectDueDoseOrders,
  setDoseOrderStatus,
  withTransaction,
} from "../db";

export type DoseOrder = {
  orderId: string;
  medication: string;
  quantity: number;
  // Unix seconds.
  scheduledAt: number;
  wardId: string;
  cabinetId: string;
  status: "SCHEDULED" | "AWAITING_SYNC" | "DISPENSED" | "MISSED" | "CANCELLED";
};

// A problem with the details of an order, shown to the pharmacist.
export class DoseOrderError extends Error {}

// The latest orders, and the cabinets and medications a new one can use.
export async function listDoseOrders(user: SessionUser) {
  await requirePermission(user, "VIEW_DOSE_ORDERS", { type: "DOSE_ORDER" });
  const orders: DoseOrder[] = (await selectDoseOrders()).map((o) => ({
    orderId: o.order_id,
    medication: o.medication,
    quantity: o.quantity,
    scheduledAt: o.scheduled_at,
    wardId: o.ward_id,
    cabinetId: o.cabinet_id,
    status: o.status as DoseOrder["status"],
  }));
  return { orders, ...(await selectDoseOrderOptions()) };
}

export async function createDoseOrder(
  user: SessionUser,
  input: {
    cabinetId: string;
    medicationId: string;
    quantity: number;
    scheduledAt: number;
  },
  now: number = nowSeconds(),
): Promise<string> {
  await requirePermission(user, "MANAGE_DOSE_ORDERS", { type: "DOSE_ORDER" });
  if (!(input.quantity > 0) || !Number.isFinite(input.scheduledAt)) {
    throw new DoseOrderError("Enter a quantity of at least 1 and a time.");
  }
  const orderId = `ORD-${randomUUID().slice(0, 8).toUpperCase()}`;
  await withTransaction(async (db) => {
    const added = await insertDoseOrder(db, {
      ...input,
      orderId,
      createdBy: user.userId,
      now,
    });
    if (!added) throw new DoseOrderError("Choose an active ADC.");
    await logChange(db, user, orderId, { change: "CREATED", ...input }, now);
  });
  return orderId;
}

// Moves an order to a new time, or cancels it when scheduledAt is null.
export async function changeDoseOrder(
  user: SessionUser,
  orderId: string,
  scheduledAt: number | null,
  now: number = nowSeconds(),
): Promise<void> {
  await requirePermission(user, "MANAGE_DOSE_ORDERS", {
    type: "DOSE_ORDER",
    id: orderId,
  });
  await withTransaction(async (db) => {
    if (!(await changeDoseOrderRow(db, orderId, scheduledAt, now))) {
      throw new DoseOrderError(
        "Only orders that haven't been dispensed or missed can be changed.",
      );
    }
    const change =
      scheduledAt === null
        ? { change: "CANCELLED" }
        : { change: "RESCHEDULED", scheduledAt };
    await logChange(db, user, orderId, change, now);
  });
}

type Db = Parameters<Parameters<typeof withTransaction>[0]>[0];

function logChange(
  db: Db,
  user: SessionUser,
  orderId: string,
  details: object,
  now: number,
): Promise<void> {
  return logAction(db, {
    userId: user.userId,
    action: "SCHEDULE_CHANGE",
    targetType: "DOSE_ORDER",
    targetId: orderId,
    outcome: "SUCCESS",
    details,
    now,
  });
}

// Settles every order whose time plus T_DOSE_WINDOW has passed.
export async function checkMissedDoses(
  now: number = nowSeconds(),
): Promise<void> {
  const due = await selectDueDoseOrders(now, T_DOSE_WINDOW_SECONDS);
  if (due.length === 0) return;
  await withTransaction(async (db) => {
    for (const o of due) {
      if (o.dispensed) {
        await setDoseOrderStatus(db, o.order_id, "DISPENSED", now);
        await clearMissedDoseAlarm(db, o.order_id, now);
      } else if (connectionState(o, now) !== "ONLINE") {
        // The ADC may have dispensed while Offline; decide once it syncs.
        if (o.status === "SCHEDULED") {
          await setDoseOrderStatus(db, o.order_id, "AWAITING_SYNC", now);
        }
      } else if (o.status !== "MISSED") {
        await setDoseOrderStatus(db, o.order_id, "MISSED", now);
        await insertHmsAlarm(db, {
          alarmId: `HMS-${randomUUID()}`,
          cabinetId: o.cabinet_id,
          wardId: o.ward_id,
          type: "MISSED_DOSE",
          severity: "WARNING",
          medicationId: o.medication_id,
          orderId: o.order_id,
          raisedAt: now,
        });
      }
    }
  });
}

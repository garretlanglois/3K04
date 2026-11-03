/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Dose orders page (HMS-FR-020, HMS-FR-009). Nurses, charge
 * nurses and pharmacists see the orders and whether each was dispensed or
 * missed; pharmacists also create, reschedule and cancel them.
 */

import { connection } from "next/server";
import { Suspense } from "react";
import { DataTable, inputClass, Select, Time } from "@/components/QueryParts";
import { Button } from "@/components/ui/button";
import { roleCan } from "@/conf/roles";
import { checkAccess } from "@/lib/accounts/checkAccess";
import { requireUser } from "@/lib/accounts/session";
import { listDoseOrders, type DoseOrder } from "@/lib/doses/doseOrders";
import { changeOrderAction, createOrderAction } from "./actions";

const STATUS: Record<DoseOrder["status"], string> = {
  SCHEDULED: "Scheduled",
  AWAITING_SYNC: "Waiting for the ADC to reconnect",
  // The HMS only knows the dose left the cabinet, not that it was given.
  DISPENSED: "Dispensed (not confirmed as given)",
  MISSED: "Missed",
  CANCELLED: "Cancelled",
};

export default function DoseOrdersPage({
  searchParams,
}: PageProps<"/dose-orders">) {
  return (
    <main aria-label="Dose orders" className="flex-1 p-5">
      <h1 className="mb-4 text-2xl font-semibold">Dose orders</h1>
      <Suspense fallback={<p>Loading dose orders…</p>}>
        <Orders searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Orders({
  searchParams,
}: {
  searchParams: PageProps<"/dose-orders">["searchParams"];
}) {
  await connection();
  const denied = await checkAccess("VIEW_DOSE_ORDERS", "DOSE_ORDERS");
  if (denied) return denied;
  const user = await requireUser();
  const canManage = roleCan(user.role, "MANAGE_DOSE_ORDERS");
  const { orders, cabinets, medications } = await listDoseOrders(user);
  const { error } = await searchParams;

  return (
    <div className="flex flex-col gap-6">
      {typeof error === "string" && (
        <p
          role="alert"
          className="border-2 border-black bg-amber-100 p-3 font-semibold text-black"
        >
          {error}
        </p>
      )}
      {canManage && (
        <form
          action={createOrderAction}
          aria-label="Create a dose order"
          className="flex flex-wrap gap-3"
        >
          <Select name="cabinetId" aria-label="ADC" required>
            {cabinets.map((id) => (
              <option key={id}>{id}</option>
            ))}
          </Select>
          <Select name="medicationId" aria-label="Medication" required>
            {medications.map((m) => (
              <option key={m.medication_id} value={m.medication_id}>
                {m.name}
              </option>
            ))}
          </Select>
          <input
            name="quantity"
            type="number"
            min={1}
            defaultValue={1}
            required
            aria-label="Quantity"
            className={inputClass}
          />
          <input
            name="scheduledAt"
            type="datetime-local"
            required
            aria-label="Scheduled time"
            className={inputClass}
          />
          <Button type="submit">Create order</Button>
        </form>
      )}
      <DataTable
        caption="Dose orders"
        columns={[
          "Order",
          "Medication",
          "Quantity",
          "Scheduled",
          "Ward",
          "ADC",
          "Status",
          ...(canManage ? ["Change"] : []),
        ]}
        rows={orders.map((o) => ({
          key: o.orderId,
          cells: [
            o.orderId,
            o.medication,
            o.quantity,
            <Time key="time" seconds={o.scheduledAt} />,
            o.wardId,
            o.cabinetId,
            STATUS[o.status],
            ...(canManage && ["SCHEDULED", "AWAITING_SYNC"].includes(o.status)
              ? [
                  <form
                    key="change"
                    action={changeOrderAction}
                    className="flex gap-2"
                  >
                    <input type="hidden" name="orderId" value={o.orderId} />
                    <input
                      name="scheduledAt"
                      type="datetime-local"
                      required
                      aria-label={`New time for ${o.orderId}`}
                      className={inputClass}
                    />
                    <Button type="submit" size="sm">
                      Reschedule
                    </Button>
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      name="cancel"
                      formNoValidate
                    >
                      Cancel
                    </Button>
                  </form>,
                ]
              : canManage
                ? ["—"]
                : []),
          ],
        }))}
      />
    </div>
  );
}

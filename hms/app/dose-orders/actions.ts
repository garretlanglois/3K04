/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Server actions for the Dose orders page (HMS-FR-020). The role
 * is checked on the server. A problem is shown on the page in plain words.
 */

"use server";

import { redirect } from "next/navigation";
import { requireUser } from "@/lib/accounts/session";
import { changeDoseOrder, createDoseOrder } from "@/lib/doses/doseOrders";

// "YYYY-MM-DDTHH:mm" from a datetime-local field, in Unix seconds.
const seconds = (value: FormDataEntryValue | null) =>
  Math.floor(new Date(String(value)).getTime() / 1000);

export async function createOrderAction(form: FormData): Promise<void> {
  await run(async (user) => {
    await createDoseOrder(user, {
      cabinetId: String(form.get("cabinetId")),
      medicationId: String(form.get("medicationId")),
      quantity: Number(form.get("quantity")),
      scheduledAt: seconds(form.get("scheduledAt")),
    });
  });
}

// Reschedules the order, or cancels it when the Cancel button was used.
export async function changeOrderAction(form: FormData): Promise<void> {
  const cancel = form.get("cancel") !== null;
  await run((user) =>
    changeDoseOrder(
      user,
      String(form.get("orderId")),
      cancel ? null : seconds(form.get("scheduledAt")),
    ),
  );
}

async function run(
  change: (user: Awaited<ReturnType<typeof requireUser>>) => Promise<void>,
): Promise<void> {
  const user = await requireUser();
  let error = "";
  try {
    await change(user);
  } catch (err) {
    error =
      err instanceof Error ? err.message : "The change could not be saved.";
  }
  redirect(
    error ? `/dose-orders?error=${encodeURIComponent(error)}` : "/dose-orders",
  );
}

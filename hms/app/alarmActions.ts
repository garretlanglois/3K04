/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Server action for the dashboard's Acknowledge button
 * (HMS-FR-012). The role is checked on the server; a refusal is logged as
 * ACCESS_DENIED.
 */

"use server";

import { refresh } from "next/cache";
import { requireUser } from "@/lib/accounts/session";
import { acknowledgeAlarm } from "@/lib/dashboard/alarms";

export async function acknowledgeAction(form: FormData): Promise<void> {
  const user = await requireUser();
  await acknowledgeAlarm(user, String(form.get("alarmId"))).catch(() => {});
  refresh();
}

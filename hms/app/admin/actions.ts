/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Server actions for the account forms on the Administration page
 * (HMS-FR-008). Each returns a message to show under its form.
 */

"use server";

import { refresh } from "next/cache";
import { createAccount, updateAccount } from "@/lib/accounts/accounts";
import { requireUser } from "@/lib/accounts/session";

export async function createAccountAction(_: string, form: FormData) {
  return run(async (user) => {
    const username = String(form.get("username"));
    await createAccount(
      user,
      username,
      String(form.get("password")),
      String(form.get("role")),
    );
    return `Created ${username}.`;
  });
}

export async function updateAccountAction(_: string, form: FormData) {
  return run(async (user) => {
    await updateAccount(user, String(form.get("userId")), {
      role: String(form.get("role")),
      password: String(form.get("password")),
      active: form.get("active") === "on",
    });
    return "Saved.";
  });
}

// Runs the change as the signed-in user and shows its message, or the
// error's message (such as access denied or a taken username).
async function run(
  change: (user: Awaited<ReturnType<typeof requireUser>>) => Promise<string>,
): Promise<string> {
  try {
    const message = await change(await requireUser());
    refresh();
    return message;
  } catch (err) {
    return err instanceof Error ? err.message : "Something went wrong.";
  }
}

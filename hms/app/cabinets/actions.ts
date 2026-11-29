/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Server actions for the ADC registry on the Cabinets page. Each
 * one checks the session and role on the server, so a request sent without
 * the page can't skip the checks.
 */

"use server";

import { refresh } from "next/cache";
import {
  AccessDeniedError,
  changeCabinetWard,
  registerCabinet,
  RegistryError,
  retireCabinet,
} from "@/lib/adc/registry";
import { requireUser } from "@/lib/accounts/session";

export type RegistryActionState = {
  ok: boolean;
  message: string | null;
};

export async function registerAction(
  _previous: RegistryActionState,
  formData: FormData,
): Promise<RegistryActionState> {
  const cabinetId = String(formData.get("cabinetId") ?? "");
  let credential = "";
  return run(
    async (user) => {
      credential = await registerCabinet(user, {
        cabinetId,
        ...wardInput(formData),
      });
    },
    () =>
      `Registered ${cabinetId.trim()}. Enter this key on the ADC; its messages are accepted when they carry it: ${credential}`,
  );
}

export async function changeWardAction(
  _previous: RegistryActionState,
  formData: FormData,
): Promise<RegistryActionState> {
  const cabinetId = String(formData.get("cabinetId") ?? "");
  return run(
    (user) => changeCabinetWard(user, { cabinetId, ...wardInput(formData) }),
    `Moved ${cabinetId}.`,
  );
}

export async function retireAction(
  _previous: RegistryActionState,
  formData: FormData,
): Promise<RegistryActionState> {
  const cabinetId = String(formData.get("cabinetId") ?? "");
  return run(
    (user) => retireCabinet(user, cabinetId),
    `Retired ${cabinetId}. Its messages are rejected from now on.`,
  );
}

// The form either picks an existing ward or names a new one.
function wardInput(formData: FormData) {
  const wardId = String(formData.get("wardId") ?? "");
  return wardId === "__new__"
    ? { newWardName: String(formData.get("newWardName") ?? "") }
    : { wardId };
}

async function run(
  edit: (user: Awaited<ReturnType<typeof requireUser>>) => Promise<void>,
  // A function when the message depends on the edit's result.
  success: string | (() => string),
): Promise<RegistryActionState> {
  const user = await requireUser();
  try {
    await edit(user);
  } catch (err) {
    if (err instanceof RegistryError || err instanceof AccessDeniedError) {
      return { ok: false, message: err.message };
    }
    console.error("[registry] edit failed:", err);
    return {
      ok: false,
      message: "The HMS server is unavailable. Please try again.",
    };
  }
  // Show the change on this page right away.
  refresh();
  return {
    ok: true,
    message: typeof success === "function" ? success() : success,
  };
}

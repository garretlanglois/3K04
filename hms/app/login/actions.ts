/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Server actions for signing in and out.
 */

"use server";

import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { login, logout } from "@/lib/accounts/auth";
import {
  SESSION_COOKIE,
  clearSessionCookie,
  setSessionCookie,
} from "@/lib/accounts/session";

export type SignInState = { error: string | null; username: string };

export async function signIn(
  _previous: SignInState,
  formData: FormData,
): Promise<SignInState> {
  const username = String(formData.get("username") ?? "");
  const password = String(formData.get("password") ?? "");
  if (!username.trim() || !password) {
    return { error: "Enter your username and password.", username };
  }

  let result;
  try {
    result = await login(username, password);
  } catch (err) {
    console.error("[auth] login failed:", err);
    return {
      error: "The HMS server is unavailable. Please try again.",
      username,
    };
  }
  if (!result.ok) return { error: result.error, username };

  await setSessionCookie(result.token);
  redirect(safeNextPath(formData.get("next")));
}

export async function signOut(): Promise<void> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  await logout(token).catch((err) => {
    console.error("[auth] logout failed:", err);
  });
  await clearSessionCookie();
  redirect("/login");
}

// Only paths on this site, so the login page can't send people elsewhere.
function safeNextPath(value: FormDataEntryValue | null): string {
  const path = typeof value === "string" ? value : "";
  return path.startsWith("/") && !path.startsWith("//") && !path.includes("\\")
    ? path
    : "/";
}

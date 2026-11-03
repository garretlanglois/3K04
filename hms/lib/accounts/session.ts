/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Reads the session cookie in pages, server actions and route
 * handlers, and sets or clears it on login and logout. The session logic
 * itself is in auth.ts.
 */

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { SESSION_COOKIE, T_HMS_SESSION_SECONDS } from "../../conf/constants";
import { getSessionUser, type SessionUser } from "./auth";

export { SESSION_COOKIE };

// The signed-in user, or null. Use in Server Components and actions.
export async function getCurrentUser(): Promise<SessionUser | null> {
  // A session is checked against the current time, so it is never
  // prerendered; it's always read when the request arrives.
  await connection();
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return getSessionUser(token);
}

// The signed-in user; sends anyone else to the login page.
export async function requireUser(): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (user) return user;
  // A cookie for a session that's no longer valid means it locked (or was
  // ended elsewhere); say so on the login page.
  const hadSession = (await cookies()).has(SESSION_COOKIE);
  redirect(hadSession ? "/login?locked=1" : "/login");
}

// The signed-in user for a route handler, read from the request itself.
export async function getRequestUser(
  request: Request,
): Promise<SessionUser | null> {
  return getSessionUser(readSessionToken(request));
}

export function readSessionToken(request: Request): string | undefined {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === SESSION_COOKIE) return value.join("=");
  }
  return undefined;
}

export async function setSessionCookie(token: string): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    // Browsers only send Secure cookies over HTTPS, and dev runs on HTTP.
    secure: process.env.NODE_ENV === "production",
    path: "/",
    // The server locks the session sooner if there's no input; this only
    // stops the browser keeping a dead cookie for long.
    maxAge: 12 * 60 * 60,
  });
}

export async function clearSessionCookie(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}

// Shown on the login page after a session locks.
export const LOCKED_MESSAGE = `Your session was locked after ${
  T_HMS_SESSION_SECONDS / 60
} minutes without activity. Sign in again.`;

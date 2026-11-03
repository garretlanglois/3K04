/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Sends visitors with no session cookie to the login page before
 * anything else runs. This is only a quick first check: pages and API
 * routes still confirm the session against the database (lib/accounts/session.ts),
 * so an old or forged cookie gets no further.
 */

import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE } from "./conf/constants";

export function proxy(request: NextRequest) {
  if (request.cookies.has(SESSION_COOKIE)) return NextResponse.next();

  const { pathname, search } = request.nextUrl;
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  }

  const login = new URL("/login", request.url);
  if (pathname !== "/") login.searchParams.set("next", pathname + search);
  return NextResponse.redirect(login);
}

export const config = {
  // Everything except the login page, Next.js files and public images.
  matcher: [
    "/((?!login|_next/static|_next/image|favicon\\.ico|.*\\.(?:png|jpg|jpeg|svg|ico)$).*)",
  ],
};

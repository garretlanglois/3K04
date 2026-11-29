/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: POST /api/session/activity records user input so the session
 * doesn't lock (HMS-NFR-004). Body: { "idleMs": number }, how long ago the
 * input happened. Page loads and dashboard refreshes don't count as input;
 * only these reports do.
 *
 * Responses: 204 when recorded, 401 when the session has already ended.
 */

import { recordActivity } from "@/lib/accounts/auth";
import { readSessionToken } from "@/lib/accounts/session";

export async function POST(request: Request): Promise<Response> {
  const body = await request.json().catch(() => null);
  const idleMs =
    body && typeof body.idleMs === "number" && Number.isFinite(body.idleMs)
      ? body.idleMs
      : 0;

  const user = await recordActivity(readSessionToken(request), idleMs / 1000);
  return user
    ? new Response(null, { status: 204 })
    : Response.json({ error: "Your session has ended." }, { status: 401 });
}

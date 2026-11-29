/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: The checks every read-only API route shares: the user must be
 * signed in (401) and their role must allow the function (403, logged as
 * ACCESS_DENIED). A database timeout or failure becomes a 503 the page can
 * offer to retry.
 */

import type { FunctionCode } from "../../conf/roles";
import type { SessionUser } from "../accounts/auth";
import { HistoryUnavailableError } from "../db";
import { AccessDeniedError, requirePermission } from "../accounts/permissions";
import { getRequestUser } from "../accounts/session";

export function guardedGet(
  fn: FunctionCode,
  targetType: string,
  handle: (request: Request, user: SessionUser) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const user = await getRequestUser(request);
    if (!user) {
      return Response.json(
        { error: "Your session has ended. Sign in again." },
        { status: 401 },
      );
    }
    try {
      await requirePermission(user, fn, { type: targetType });
      return await handle(request, user);
    } catch (err) {
      if (err instanceof AccessDeniedError) {
        return Response.json({ error: err.message }, { status: 403 });
      }
      if (err instanceof HistoryUnavailableError) {
        return Response.json(
          { error: `${err.message} Please try again.`, retry: true },
          { status: 503 },
        );
      }
      throw err;
    }
  };
}

/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: A permission check for server-rendered pages (HMS-FR-008).
 * Returns the access-denied message to show in place of the page content
 * when the signed-in user's role can't use a function, so each page
 * doesn't repeat the same check. Server only: it reads the session and
 * the database.
 */

import type { ReactNode } from "react";
import type { FunctionCode } from "../../conf/roles";
import { AccessDeniedError, requirePermission } from "./permissions";
import { requireUser } from "./session";

// Returns an access-denied message if the user's role can't use the
// function (the attempt is logged as ACCESS_DENIED), or null if it can.
// targetType names what was refused in the log, such as "HISTORY".
export async function checkAccess(
  fn: FunctionCode,
  targetType: string,
): Promise<ReactNode> {
  const user = await requireUser();
  try {
    await requirePermission(user, fn, { type: targetType });
    return null;
  } catch (err) {
    if (!(err instanceof AccessDeniedError)) throw err;
    return (
      <p
        role="alert"
        className="max-w-2xl border-2 border-black bg-red-100 p-4 font-semibold text-black"
      >
        {err.message}
      </p>
    );
  }
}

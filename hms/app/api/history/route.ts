/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: GET /api/history searches stored ADC events and HMS action
 * records (HMS-FR-005, US-HMS-04).
 *
 * Query parameters: from and to (Unix seconds, required, at most 30 days
 * apart), and optionally cabinetId, userId, medicationId and eventType.
 * Responses:
 *   200 { records, truncated }
 *   400 { error }  invalid filters; the database is not queried
 *   401 { error }  not signed in, or the session has locked
 *   403 { error }  the user's role can't search history (logged)
 *   503 { error, retry: true }  the database timed out or failed
 */

import { HistoryUnavailableError, searchHistory } from "@/lib/history";
import { parseHistoryFilters } from "@/lib/historyFilters";
import { AccessDeniedError, requirePermission } from "@/lib/permissions";
import { getRequestUser } from "@/lib/session";

export async function GET(request: Request): Promise<Response> {
  const user = await getRequestUser(request);
  if (!user) {
    return Response.json(
      { error: "Your session has ended. Sign in again." },
      { status: 401 },
    );
  }

  // Only roles allowed to search history (HMS-FR-005, HMS-FR-008).
  try {
    await requirePermission(user, "SEARCH_HISTORY", { type: "HISTORY" });
  } catch (err) {
    if (err instanceof AccessDeniedError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }

  const check = parseHistoryFilters(new URL(request.url).searchParams);
  if (!check.ok) {
    return Response.json({ error: check.error }, { status: 400 });
  }

  try {
    return Response.json(await searchHistory(check.filters));
  } catch (err) {
    if (err instanceof HistoryUnavailableError) {
      return Response.json(
        {
          error: `${err.message} Please try again.`,
          retry: true,
        },
        { status: 503 },
      );
    }
    throw err;
  }
}

/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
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

import { guardedGet } from "@/lib/history/apiRoute";
import { searchHistory } from "@/lib/history/history";
import { parseHistoryFilters } from "@/lib/history/historyFilters";

export const GET = guardedGet(
  "SEARCH_HISTORY",
  "HISTORY",
  async (request, user) => {
    const check = parseHistoryFilters(new URL(request.url).searchParams);
    if (!check.ok) {
      return Response.json({ error: check.error }, { status: 400 });
    }
    return Response.json(
      await searchHistory(check.filters, { requestedBy: user.userId }),
    );
  },
);

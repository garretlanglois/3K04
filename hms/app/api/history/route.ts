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
 *   503 { error, retry: true }  the database timed out or failed
 */

import { HistoryUnavailableError, searchHistory } from "@/lib/history";
import { parseHistoryFilters } from "@/lib/historyFilters";

export async function GET(request: Request): Promise<Response> {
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

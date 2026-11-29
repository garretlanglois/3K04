/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: GET /api/reports builds inventory reports for chosen ADCs
 * (HMS-FR-001, US-HMS-03). Each request is logged with the user and the
 * ADCs (HMS-FR-019).
 *
 * Query parameter: cabinets, a comma-separated list of cabinet IDs.
 * Responses:
 *   200 { reports }
 *   400 { error }  no cabinets chosen
 *   401, 403 and 503 as for /api/history
 */

import { guardedGet } from "@/lib/history/apiRoute";
import { getInventoryReports } from "@/lib/history/reports";

export const GET = guardedGet(
  "INVENTORY_REPORTS",
  "REPORTS",
  async (request, user) => {
    const cabinetIds = (new URL(request.url).searchParams.get("cabinets") ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    if (cabinetIds.length === 0) {
      return Response.json(
        { error: "Choose at least one cabinet." },
        { status: 400 },
      );
    }
    const reports = await getInventoryReports(cabinetIds, user.userId);
    return Response.json({ reports });
  },
);

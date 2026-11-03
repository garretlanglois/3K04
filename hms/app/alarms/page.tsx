/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Alarms page: the active alarms on their own (HMS-FR-004), with
 * acknowledgement (HMS-FR-012). Refreshes every second, like the dashboard.
 */

import { Suspense } from "react";
import { AlarmCards } from "@/components/AlarmList";
import { AutoRefresh } from "@/components/AutoRefresh";
import { DASHBOARD_REFRESH_MS } from "@/conf/constants";

export default function AlarmsPage() {
  return (
    <main aria-label="Alarms" className="flex-1 p-5">
      <AutoRefresh intervalMs={DASHBOARD_REFRESH_MS} />
      <h1 className="mb-4 text-2xl font-semibold">Alarms</h1>
      <Suspense fallback={<p>Loading alarms…</p>}>
        <AlarmCards />
      </Suspense>
    </main>
  );
}

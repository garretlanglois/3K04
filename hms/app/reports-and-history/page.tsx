/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Reports & History page. Lets staff search stored ADC events and
 * HMS action records by date, cabinet, user, medication and event type
 * (HMS-FR-005, US-HMS-04).
 */

import { connection } from "next/server";
import { Suspense } from "react";
import { HistoryBrowser } from "@/components/HistoryBrowser";
import { requireUser } from "@/lib/session";
import {
  getHistoryFilterOptions,
  type HistoryFilterOptions,
} from "@/lib/history";

export default function ReportsAndHistoryPage() {
  return (
    <main aria-label="Reports & History" className="flex-1 p-5">
      <h1 className="mb-4 text-2xl font-semibold">History</h1>
      <Suspense fallback={<p>Loading search filters…</p>}>
        <HistorySearch />
      </Suspense>
    </main>
  );
}

async function HistorySearch() {
  // Read the database on each request, not once at build time.
  await connection();
  // Only signed-in users can search history.
  await requireUser();

  let options: HistoryFilterOptions | null;
  try {
    options = await getHistoryFilterOptions();
  } catch {
    // The page still loads; it shows an error with a retry button.
    options = null;
  }
  return <HistoryBrowser options={options} />;
}

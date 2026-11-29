/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Reports & History page, in two tabs. History lets staff search
 * stored ADC events and HMS action records by date, cabinet, user,
 * medication and event type (HMS-FR-005, US-HMS-04). Reports builds
 * inventory reports for chosen ADCs (HMS-FR-001, US-HMS-03). The open tab is kept in the URL
 * (?tab=history or ?tab=reports), so each one can be linked to.
 */

import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { HistoryBrowser } from "@/components/HistoryBrowser";
import { ReportBrowser } from "@/components/ReportBrowser";
import { checkAccess } from "@/lib/accounts/checkAccess";
import {
  getHistoryFilterOptions,
  type HistoryFilterOptions,
} from "@/lib/history/history";

const TABS = [
  { id: "history", label: "History" },
  { id: "reports", label: "Reports" },
] as const;

type TabId = (typeof TABS)[number]["id"];

export default function ReportsAndHistoryPage({
  searchParams,
}: PageProps<"/reports-and-history">) {
  return (
    <main aria-label="Reports & History" className="flex-1 p-5">
      <h1 className="mb-4 text-2xl font-semibold">Reports & History</h1>
      <Suspense fallback={<p>Loading…</p>}>
        <TabbedContent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function TabbedContent({
  searchParams,
}: {
  searchParams: PageProps<"/reports-and-history">["searchParams"];
}) {
  const params = await searchParams;
  const tab: TabId = params.tab === "reports" ? "reports" : "history";

  return (
    <>
      <nav aria-label="Reports & History sections" className="mb-5">
        <ul className="flex gap-2 border-b-2 border-black">
          {TABS.map(({ id, label }) => (
            <li key={id}>
              <Link
                href={`/reports-and-history?tab=${id}`}
                aria-current={id === tab ? "page" : undefined}
                className={
                  id === tab
                    ? "-mb-0.5 block border-2 border-b-0 border-black bg-amber-100 px-4 py-2 font-semibold text-black"
                    : "block px-4 py-2 underline"
                }
              >
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {/* The key resets the content when switching tabs. */}
      <Suspense key={tab} fallback={<p>Loading…</p>}>
        {tab === "history" ? <HistoryTab /> : <ReportsTab />}
      </Suspense>
    </>
  );
}

async function HistoryTab() {
  // Read the database on each request, not once at build time.
  await connection();
  // Only signed-in users whose role may search history (HMS-FR-005).
  const denied = await checkAccess("SEARCH_HISTORY", "HISTORY");
  if (denied) return denied;

  return <HistoryBrowser options={await loadOptions()} />;
}

async function ReportsTab() {
  await connection();
  // Only signed-in users whose role may generate reports (HMS-FR-001).
  const denied = await checkAccess("INVENTORY_REPORTS", "REPORTS");
  if (denied) return denied;

  return <ReportBrowser cabinets={(await loadOptions())?.cabinets ?? null} />;
}

// The lists for the forms (cabinets, users...), or null if they couldn't
// be read. The page still loads; it shows an error with a retry button.
async function loadOptions(): Promise<HistoryFilterOptions | null> {
  return getHistoryFilterOptions().catch(() => null);
}

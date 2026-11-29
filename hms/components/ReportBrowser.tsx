/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: The inventory report tool on the Reports & History page
 * (HMS-FR-001, US-HMS-03). The pharmacist picks ADCs and gets, for each,
 * every medication and quantity, the last inventory update and the faults.
 * An ADC that isn't Online gets no current report; its last known
 * inventory is shown marked as stale (HMS-NFR-011).
 */

"use client";

import { useState } from "react";
import {
  DataTable,
  OptionsError,
  QueryStatus,
  Time,
  useApiQuery,
} from "@/components/QueryParts";
import { Button } from "@/components/ui/button";
import { REPORT_FAULT_DAYS } from "@/conf/constants";
import type { HistoryFilterOptions } from "@/lib/history/history";
import type { InventoryReport } from "@/lib/history/reports";

type Props = {
  // null when the cabinet list couldn't be loaded.
  cabinets: HistoryFilterOptions["cabinets"] | null;
};

export function ReportBrowser({ cabinets }: Props) {
  const [chosen, setChosen] = useState<string[]>([]);
  const query = useApiQuery<{ reports: InventoryReport[] }>();

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (chosen.length === 0)
      return query.invalid("Choose at least one cabinet.");
    void query.run(
      `/api/reports?cabinets=${encodeURIComponent(chosen.join(","))}`,
    );
  }

  if (cabinets === null) return <OptionsError />;
  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={onSubmit} aria-label="Generate inventory reports">
        <fieldset className="flex flex-wrap gap-x-5 gap-y-2">
          <legend className="mb-2 text-xs font-semibold">Cabinets</legend>
          {cabinets.map(({ cabinetId, wardId }) => (
            <label key={cabinetId} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={chosen.includes(cabinetId)}
                onChange={(e) =>
                  setChosen(
                    e.target.checked
                      ? [...chosen, cabinetId]
                      : chosen.filter((id) => id !== cabinetId),
                  )
                }
              />
              {cabinetId} ({wardId})
            </label>
          ))}
        </fieldset>
        <div className="mt-4 flex gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => setChosen(cabinets.map((c) => c.cabinetId))}
          >
            Select all
          </Button>
          <Button type="submit" disabled={query.state.status === "loading"}>
            {query.state.status === "loading"
              ? "Generating…"
              : "Generate reports"}
          </Button>
        </div>
      </form>

      <div aria-live="polite" className="flex flex-col gap-8">
        <QueryStatus state={query.state} retry={query.run} />
        {query.state.status === "done" &&
          query.state.data.reports.map((report) => (
            <Report key={report.cabinetId} report={report} />
          ))}
      </div>
    </div>
  );
}

function Report({ report: r }: { report: InventoryReport }) {
  return (
    <section
      aria-labelledby={`report-${r.cabinetId}`}
      className="flex flex-col gap-2"
    >
      <h2 id={`report-${r.cabinetId}`} className="text-xl font-semibold">
        {r.cabinetId} · {r.wardName}
      </h2>
      {r.stale && (
        <p
          role="status"
          className="border-2 border-black bg-amber-100 p-3 font-semibold text-black"
        >
          {r.cabinetId} is{" "}
          {r.connection === "OFFLINE" ? "Offline" : "reporting data errors"}, so
          there is no current report. The inventory below is the last stored and
          may be stale.
        </p>
      )}
      <p className="text-sm">
        Last inventory update:{" "}
        {r.lastInventoryAt ? <Time seconds={r.lastInventoryAt} /> : "never"}
      </p>
      <DataTable
        caption={`Inventory of ${r.cabinetId}`}
        columns={["Drawer", "Medication", "Quantity", "Par level"]}
        rows={r.items.map((item) => ({
          key: `${item.drawerId}-${item.medication}`,
          cells: [
            item.drawerId,
            item.medication,
            item.quantity < item.parMin ? (
              <strong key="low">{item.quantity} (low)</strong>
            ) : (
              item.quantity
            ),
            item.parMin,
          ],
        }))}
      />
      <p className="text-sm font-semibold">
        Faults in the last {REPORT_FAULT_DAYS} days: {r.faults.length}
      </p>
      {r.faults.length > 0 && (
        <DataTable
          caption={`Faults of ${r.cabinetId}`}
          columns={["Time", "Fault", "Drawer"]}
          rows={r.faults.map((f) => ({
            key: `${f.occurredAt}-${f.fault}`,
            cells: [
              <Time key="time" seconds={f.occurredAt} />,
              f.fault,
              f.drawerId ?? "—",
            ],
          }))}
        />
      )}
    </section>
  );
}

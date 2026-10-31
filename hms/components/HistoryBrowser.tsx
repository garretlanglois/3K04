/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: The search form and results table on the Reports & History page
 * (HMS-FR-005, US-HMS-04). Checks the filters before searching, so an
 * invalid date range never reaches the database, and offers a retry when
 * the database times out or fails.
 */

"use client";

import { ChevronDownIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { HISTORY_MAX_RANGE_DAYS, HISTORY_MAX_RECORDS } from "@/conf/constants";
import type {
  HistoryFilterOptions,
  HistoryRecord,
  HistoryResult,
} from "@/lib/history";
import {
  checkHistoryFilters,
  rangeFromDates,
  toSearchParams,
  type HistoryFilters,
} from "@/lib/historyFilters";

type SearchState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; result: HistoryResult }
  // A problem with the filters; fix them and search again.
  | { status: "invalid"; error: string }
  // The database timed out or failed; the same search can be retried.
  | { status: "failed"; error: string; filters: HistoryFilters };

type Props = {
  // null when the filter lists couldn't be loaded.
  options: HistoryFilterOptions | null;
};

export function HistoryBrowser({ options }: Props) {
  const router = useRouter();
  const [startDate, setStartDate] = useState(() => dateInput(-29));
  const [endDate, setEndDate] = useState(() => dateInput(0));
  const [cabinetId, setCabinetId] = useState("");
  const [userId, setUserId] = useState("");
  const [medicationId, setMedicationId] = useState("");
  const [eventType, setEventType] = useState("");
  const [search, setSearch] = useState<SearchState>({ status: "idle" });

  async function runSearch(filters: HistoryFilters) {
    setSearch({ status: "loading" });
    try {
      const response = await fetch(`/api/history?${toSearchParams(filters)}`);
      if (response.status === 401) {
        // The session locked or ended. A full page load (not the router)
        // also drops cached pages, so no HMS data stays in memory.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign("/login?locked=1");
        return;
      }
      const body = await response.json().catch(() => null);
      if (response.ok && body) {
        setSearch({ status: "done", result: body as HistoryResult });
      } else if (
        (response.status === 400 || response.status === 403) &&
        body?.error
      ) {
        // Bad filters, or the role can't search: retrying won't help.
        setSearch({ status: "invalid", error: body.error });
      } else {
        setSearch({
          status: "failed",
          error: body?.error ?? "The history search failed. Please try again.",
          filters,
        });
      }
    } catch {
      setSearch({
        status: "failed",
        error: "The HMS could not be reached. Please try again.",
        filters,
      });
    }
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const range = rangeFromDates(startDate, endDate);
    if (!range) {
      setSearch({
        status: "invalid",
        error: "Choose a start date and an end date.",
      });
      return;
    }

    const check = checkHistoryFilters({
      ...range,
      cabinetId: cabinetId || undefined,
      userId: userId || undefined,
      medicationId: medicationId || undefined,
      eventType: eventType || undefined,
    });
    if (!check.ok) {
      // Stop here: the search is not sent to the HMS.
      setSearch({ status: "invalid", error: check.error });
      return;
    }
    void runSearch(check.filters);
  }

  return (
    <div className="flex flex-col gap-6">
      {options === null && (
        <div
          role="alert"
          className="border-2 border-black bg-red-100 p-4 text-black"
        >
          <p className="font-semibold">
            The filter lists could not be loaded from the HMS database.
          </p>
          {/* Renders the page again on the server, reloading the lists. */}
          <Button className="mt-3" onClick={() => router.refresh()}>
            Retry
          </Button>
        </div>
      )}

      <form
        onSubmit={onSubmit}
        aria-label="Search history"
        className="flex flex-wrap items-end gap-4"
      >
        <Field label="Start date" htmlFor="history-start">
          <input
            id="history-start"
            type="date"
            required
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="End date" htmlFor="history-end">
          <input
            id="history-end"
            type="date"
            required
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Cabinet" htmlFor="history-cabinet">
          <Select
            id="history-cabinet"
            value={cabinetId}
            onChange={(e) => setCabinetId(e.target.value)}
          >
            <option value="">All cabinets</option>
            {options?.cabinets.map((c) => (
              <option key={c.cabinet_id} value={c.cabinet_id}>
                {c.cabinet_id} ({c.ward_id})
              </option>
            ))}
          </Select>
        </Field>
        <Field label="User" htmlFor="history-user">
          <Select
            id="history-user"
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
          >
            <option value="">All users</option>
            {options?.users.map((u) => (
              <option key={u.user_id} value={u.user_id}>
                {u.username}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Medication" htmlFor="history-medication">
          <Select
            id="history-medication"
            value={medicationId}
            onChange={(e) => setMedicationId(e.target.value)}
          >
            <option value="">All medications</option>
            {options?.medications.map((m) => (
              <option key={m.medication_id} value={m.medication_id}>
                {m.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Event type" htmlFor="history-event-type">
          <Select
            id="history-event-type"
            value={eventType}
            onChange={(e) => setEventType(e.target.value)}
          >
            <option value="">All event types</option>
            {options?.eventTypes.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </Select>
        </Field>
        <Button type="submit" disabled={search.status === "loading"}>
          {search.status === "loading" ? "Searching…" : "Search"}
        </Button>
      </form>
      <p className="text-xs text-muted-foreground">
        Searches cover up to {HISTORY_MAX_RANGE_DAYS} days and include events
        that cabinets stored while offline and sent later.
      </p>

      <div aria-live="polite">
        {search.status === "invalid" && (
          <p
            role="alert"
            className="border-2 border-black bg-amber-100 p-4 font-semibold text-black"
          >
            {search.error}
          </p>
        )}
        {search.status === "failed" && (
          <div
            role="alert"
            className="border-2 border-black bg-red-100 p-4 text-black"
          >
            <p className="font-semibold">System error: {search.error}</p>
            <Button
              className="mt-3"
              onClick={() => void runSearch(search.filters)}
            >
              Retry
            </Button>
          </div>
        )}
        {search.status === "done" && <Results result={search.result} />}
      </div>
    </div>
  );
}

function Results({ result }: { result: HistoryResult }) {
  if (result.records.length === 0) {
    return <p>No records match these filters.</p>;
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm">
        {result.records.length.toLocaleString()} record
        {result.records.length === 1 ? "" : "s"}, sorted by cabinet and time.
      </p>
      {result.truncated && (
        <p role="status" className="text-sm font-semibold">
          Only the first {HISTORY_MAX_RECORDS.toLocaleString()} records are
          shown. Narrow the filters to see the rest.
        </p>
      )}
      <div className="overflow-x-auto border-2 border-black">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">History search results</caption>
          <thead className="bg-amber-100 text-black">
            <tr>
              {COLUMNS.map((column) => (
                <th key={column} scope="col" className="px-3 py-2">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.records.map((record) => (
              <Row key={`${record.source}-${record.record_id}`} r={record} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const COLUMNS = [
  "Cabinet",
  "Time",
  "Event",
  "User",
  "Medication",
  "Quantity",
  "Dose order",
  "Source",
  "Stored by HMS",
];

function Row({ r }: { r: HistoryRecord }) {
  return (
    <tr className="border-t border-black/20">
      <td className="px-3 py-2">{r.cabinet_id ?? "HMS"}</td>
      <td className="px-3 py-2 whitespace-nowrap">
        {formatTime(r.occurred_at)}
      </td>
      <td className="px-3 py-2">{r.event_type}</td>
      <td className="px-3 py-2">{r.username ?? r.user_id ?? "—"}</td>
      <td className="px-3 py-2">
        {r.medication_name ?? r.medication_id ?? "—"}
      </td>
      <td className="px-3 py-2">{r.quantity ?? "—"}</td>
      <td className="px-3 py-2">{r.order_id ?? "—"}</td>
      <td className="px-3 py-2">
        {r.source === "ADC_EVENT" ? "ADC event" : `HMS action (${r.outcome})`}
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        {formatTime(r.received_at)}
      </td>
    </tr>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={htmlFor} className="text-xs font-semibold">
        {label}
      </label>
      {children}
    </div>
  );
}

const inputClass = "h-10 border-2 border-black bg-white px-2 text-black";

// A dropdown with its own arrow. The browser's arrow ignores padding, so
// it's hidden and replaced to leave more room before the right border.
function Select(props: React.ComponentProps<"select">) {
  return (
    <div className="relative">
      <select {...props} className={`${inputClass} appearance-none pr-9`} />
      <ChevronDownIcon
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-[13px] size-4 -translate-y-1/2 text-black"
      />
    </div>
  );
}

function formatTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString();
}

// Today plus offsetDays, as "YYYY-MM-DD" in local time.
function dateInput(offsetDays: number): string {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

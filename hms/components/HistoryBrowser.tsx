/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: The search form and results table on the Reports & History page
 * (HMS-FR-005, US-HMS-04). Checks the filters before searching, so an
 * invalid date range never reaches the database, and offers a retry when
 * the database times out or fails.
 */

"use client";

import { useState } from "react";
import {
  DataTable,
  Field,
  inputClass,
  OptionsError,
  QueryStatus,
  Select,
  Time,
  useApiQuery,
} from "@/components/QueryParts";
import { Button } from "@/components/ui/button";
import { HISTORY_MAX_RANGE_DAYS, HISTORY_MAX_RECORDS } from "@/conf/constants";
import type {
  HistoryFilterOptions,
  HistoryResult,
} from "@/lib/history/history";
import {
  checkHistoryFilters,
  rangeFromDates,
  toSearchParams,
} from "@/lib/history/historyFilters";

type Props = {
  // null when the filter lists couldn't be loaded.
  options: HistoryFilterOptions | null;
};

export function HistoryBrowser({ options }: Props) {
  const [startDate, setStartDate] = useState(() => dateInput(-29));
  const [endDate, setEndDate] = useState(() => dateInput(0));
  const [cabinetId, setCabinetId] = useState("");
  const [userId, setUserId] = useState("");
  const [medicationId, setMedicationId] = useState("");
  const [eventType, setEventType] = useState("");
  const query = useApiQuery<HistoryResult>();

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const range = rangeFromDates(startDate, endDate);
    if (!range) return query.invalid("Choose a start date and an end date.");

    const check = checkHistoryFilters({
      ...range,
      cabinetId: cabinetId || undefined,
      userId: userId || undefined,
      medicationId: medicationId || undefined,
      eventType: eventType || undefined,
    });
    // Stop here if invalid: the search is not sent to the HMS.
    if (!check.ok) return query.invalid(check.error);
    void query.run(`/api/history?${toSearchParams(check.filters)}`);
  }

  return (
    <div className="flex flex-col gap-6">
      {options === null && <OptionsError />}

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
        <Button type="submit" disabled={query.state.status === "loading"}>
          {query.state.status === "loading" ? "Searching…" : "Search"}
        </Button>
      </form>
      <p className="text-xs text-muted-foreground">
        Searches cover up to {HISTORY_MAX_RANGE_DAYS} days and include events
        that cabinets stored while offline and sent later.
      </p>

      <div aria-live="polite">
        <QueryStatus state={query.state} retry={query.run} />
        {query.state.status === "done" && <Results result={query.state.data} />}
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
      <DataTable
        caption="History search results"
        columns={[
          "Cabinet",
          "Time",
          "Event",
          "User",
          "Medication",
          "Quantity",
          "Dose order",
          "Source",
          "Stored by HMS",
        ]}
        rows={result.records.map((r) => ({
          key: `${r.source}-${r.record_id}`,
          cells: [
            r.cabinet_id ?? "HMS",
            <Time key="occurred" seconds={r.occurred_at} />,
            r.event_type,
            r.username ?? r.user_id ?? "—",
            r.medication_name ?? r.medication_id ?? "—",
            r.quantity ?? "—",
            r.order_id ?? "—",
            r.source === "ADC_EVENT"
              ? "ADC event"
              : `HMS action (${r.outcome})`,
            <Time key="received" seconds={r.received_at} />,
          ],
        }))}
      />
    </div>
  );
}

// Today plus offsetDays, as "YYYY-MM-DD" in local time.
function dateInput(offsetDays: number): string {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

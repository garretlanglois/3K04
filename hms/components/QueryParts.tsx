/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Pieces shared by the history viewer and the inventory report
 * viewer on the Reports & History page: form fields, a request hook that
 * handles locked sessions and retries, the error messages, and the results
 * table.
 */

"use client";

import { ChevronDownIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";

export type QueryState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; data: T }
  // A problem with the request; fix it and try again.
  | { status: "invalid"; error: string }
  // The database timed out or failed; the same request can be retried.
  | { status: "failed"; error: string; url: string };

// Fetches JSON from an HMS API route and tracks the result.
export function useApiQuery<T>() {
  const [state, setState] = useState<QueryState<T>>({ status: "idle" });

  async function run(url: string) {
    setState({ status: "loading" });
    try {
      const response = await fetch(url);
      if (response.status === 401) {
        // The session locked or ended. A full page load (not the router)
        // also drops cached pages, so no HMS data stays in memory.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign("/login?locked=1");
        return;
      }
      const body = await response.json().catch(() => null);
      if (response.ok && body) {
        setState({ status: "done", data: body as T });
      } else if ([400, 403].includes(response.status) && body?.error) {
        // A bad request, or the role isn't allowed: retrying won't help.
        setState({ status: "invalid", error: body.error });
      } else {
        const error = body?.error ?? "The request failed. Please try again.";
        setState({ status: "failed", error, url });
      }
    } catch {
      const error = "The HMS could not be reached. Please try again.";
      setState({ status: "failed", error, url });
    }
  }

  const invalid = (error: string) => setState({ status: "invalid", error });
  return { state, run, invalid };
}

// The error message for a failed request, with a retry button when
// retrying could help. Nothing while idle, loading or done.
export function QueryStatus<T>({
  state,
  retry,
}: {
  state: QueryState<T>;
  retry: (url: string) => void;
}) {
  if (state.status === "invalid") {
    return (
      <p
        role="alert"
        className="border-2 border-black bg-amber-100 p-4 font-semibold text-black"
      >
        {state.error}
      </p>
    );
  }
  if (state.status === "failed") {
    return (
      <div
        role="alert"
        className="border-2 border-black bg-red-100 p-4 text-black"
      >
        <p className="font-semibold">System error: {state.error}</p>
        <Button className="mt-3" onClick={() => retry(state.url)}>
          Retry
        </Button>
      </div>
    );
  }
  return null;
}

// Shown when the page couldn't load its lists (cabinets, users...).
export function OptionsError() {
  const router = useRouter();
  return (
    <div
      role="alert"
      className="border-2 border-black bg-red-100 p-4 text-black"
    >
      <p className="font-semibold">
        The lists could not be loaded from the HMS database.
      </p>
      {/* Renders the page again on the server, reloading the lists. */}
      <Button className="mt-3" onClick={() => router.refresh()}>
        Retry
      </Button>
    </div>
  );
}

export function DataTable({
  caption,
  columns,
  rows,
}: {
  caption: string;
  columns: string[];
  rows: { key: string; cells: React.ReactNode[] }[];
}) {
  return (
    <div className="overflow-x-auto border-2 border-black">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="bg-amber-100 text-black">
          <tr>
            {columns.map((column) => (
              <th key={column} scope="col" className="px-3 py-2">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className="border-t border-black/20">
              {row.cells.map((cell, i) => (
                <td key={i} className="px-3 py-2">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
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

export const inputClass = "h-10 border-2 border-black bg-white px-2 text-black";

// A dropdown with its own arrow. The browser's arrow ignores padding, so
// it's hidden and replaced to leave more room before the right border.
export function Select(props: React.ComponentProps<"select">) {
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

// A Unix time in seconds, as local date and time on one line.
export function Time({ seconds }: { seconds: number }) {
  return (
    <span className="whitespace-nowrap">
      {new Date(seconds * 1000).toLocaleString()}
    </span>
  );
}

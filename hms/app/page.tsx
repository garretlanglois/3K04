/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Dashboard home page. Shows each registered ADC's status from the
 * database (HMS-FR-011), the HMS's connections to the ZeroMQ proxy and the
 * SQLite database, and the active alarms (HMS-FR-004), which staff can
 * acknowledge (HMS-FR-012). Refreshes every second.
 */

import { connection } from "next/server";
import { Suspense } from "react";
import {
  AlarmCards,
  CONNECTION_LABELS,
  formatClock,
  timeSince,
} from "@/components/AlarmList";
import { AutoRefresh } from "@/components/AutoRefresh";
import { DASHBOARD_REFRESH_MS } from "@/conf/constants";
import { roleCan } from "@/conf/roles";
import {
  getCabinetOverview,
  type CabinetOverview,
} from "@/lib/dashboard/cabinets";
import { requireUser } from "@/lib/accounts/session";
import { getRestockList } from "@/lib/dashboard/inventory";
import {
  checkDatabase,
  getProxyStatus,
  getRecentRejections,
} from "@/lib/dashboard/systemStatus";

export default function DashboardPage() {
  return (
    <main aria-label="Dashboard" className="flex-1">
      <AutoRefresh intervalMs={DASHBOARD_REFRESH_MS} />
      <div className="flex">
        <div className="flex-1 p-5">
          <h1>ADCs</h1>
          <Suspense fallback={<p>Loading ADCs…</p>}>
            <AdcCards />
          </Suspense>
          <Suspense fallback={null}>
            <RestockList />
          </Suspense>
        </div>
        <div className="p-5">
          <h1>System</h1>
          <Suspense fallback={<p>Checking connections…</p>}>
            <SystemStatusCards />
          </Suspense>
        </div>
        <div className="p-5">
          <h1>Alarms</h1>
          <Suspense fallback={<p>Loading alarms…</p>}>
            <AlarmCards />
          </Suspense>
        </div>
      </div>
    </main>
  );
}

async function AdcCards() {
  // Read the database on each request, not once at build time.
  await connection();
  // Only signed-in users see HMS data.
  await requireUser();

  let overview: { now: number; cabinets: CabinetOverview[] };
  try {
    overview = await getCabinetOverview();
  } catch (err) {
    console.error("[dashboard] could not load ADCs:", err);
    return (
      <p role="alert" className="font-semibold text-red-700">
        The ADC list could not be loaded from the HMS database.
      </p>
    );
  }

  const { now, cabinets } = overview;
  // Offline ADCs leave the list of available ADCs (HMS-FR-006).
  const available = cabinets.filter((c) => c.connection === "ONLINE");
  const unavailable = cabinets.filter((c) => c.connection !== "ONLINE");

  return (
    <div className="flex flex-col gap-4">
      {available.length === 0 && (
        <p role="alert" className="font-semibold text-red-700">
          No ADCs are connected.
          {cabinets.length === 0 && " No ADCs are registered yet."}
        </p>
      )}
      {[
        { heading: "Available", list: available },
        { heading: "Offline or not reporting", list: unavailable },
      ].map(
        ({ heading, list }) =>
          list.length > 0 && (
            <section key={heading} aria-label={heading}>
              <h2 className="mb-2 text-sm font-semibold">{heading}</h2>
              <div className="flex flex-wrap gap-4">
                {list.map((cabinet) => (
                  <AdcCard
                    key={cabinet.cabinetId}
                    cabinet={cabinet}
                    now={now}
                  />
                ))}
              </div>
            </section>
          ),
      )}
    </div>
  );
}

// ADCs that need restocking (HMS-FR-010), for pharmacy staff only.
async function RestockList() {
  await connection();
  const user = await requireUser();
  if (!roleCan(user.role, "VIEW_INVENTORY")) return null;
  const items = await getRestockList(user);
  return (
    <section aria-label="Needs restocking" className="mt-6">
      <h2 className="mb-2 text-sm font-semibold">Needs restocking</h2>
      {items.length === 0 ? (
        <p className="text-sm">Every ADC is above its minimum stock.</p>
      ) : (
        <ul className="list-disc pl-5 text-sm">
          {items.map((item) => (
            <li key={`${item.cabinetId}-${item.medication}`}>
              {item.cabinetId} ({item.wardName}): {item.medication},{" "}
              {item.quantity} left (minimum {item.parMin})
              {item.stale && " · stale, the ADC is not reporting"}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AdcCard({ cabinet, now }: { cabinet: CabinetOverview; now: number }) {
  const online = cabinet.connection === "ONLINE";
  return (
    <div
      className={`relative w-56 border-2 border-black p-4 text-black shadow-lg ${
        online ? "bg-amber-100" : "bg-neutral-200"
      }`}
    >
      <button
        type="button"
        aria-label={`Configure ${cabinet.cabinetId}`}
        className="absolute top-2 right-3 text-lg leading-none text-black"
      >
        &#8942;
      </button>
      <h2 className="font-semibold">{cabinet.cabinetId}</h2>
      <p className="text-xs">{cabinet.wardName}</p>
      <p
        className={`mt-2 text-2xl font-semibold ${
          online ? "" : "text-red-700"
        }`}
      >
        {CONNECTION_LABELS[cabinet.connection]}
      </p>
      {!online && (
        // Never shown as current once the ADC stops reporting
        // (HMS-NFR-011).
        <p className="text-xs font-semibold">
          Stale: the values below are the last known.
        </p>
      )}
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 text-xs">
        <dt>Mode</dt>
        <dd>
          {cabinet.mode ?? "Unknown"}
          {cabinet.mode && !online && " (last known)"}
        </dd>
        <dt>Alarms</dt>
        <dd>{cabinet.activeAlarms}</dd>
        <dt>Last message</dt>
        <dd>{timeSince(cabinet.lastMessageAt, now)}</dd>
        <dt>Config</dt>
        <dd>
          {cabinet.configCurrent === null
            ? "Unknown"
            : cabinet.configCurrent
              ? "Up to date"
              : "Out of date"}
        </dd>
      </dl>
    </div>
  );
}

async function SystemStatusCards() {
  // Check on each request, not once at build time.
  await connection();
  // Only signed-in users see HMS data.
  await requireUser();
  const proxy = getProxyStatus();
  const database = await checkDatabase();
  const rejected = await getRecentRejections();

  return (
    <div className="flex flex-col gap-4">
      <StatusCard
        title="ZeroMQ proxy"
        ok={proxy.state === "CONNECTED"}
        label={
          proxy.state === "CONNECTED"
            ? "Connected"
            : proxy.state === "DISCONNECTED"
              ? "Disconnected"
              : "Not started"
        }
        details={[
          ["Endpoint", proxy.endpoint],
          ["Since", proxy.since === null ? "—" : formatClock(proxy.since)],
        ]}
      />
      <StatusCard
        title="SQLite database"
        ok={database.state === "CONNECTED"}
        label={database.state === "CONNECTED" ? "Connected" : "Unavailable"}
        details={[
          ["File", database.file],
          database.state === "CONNECTED"
            ? ["Response", `${database.checkedMs} ms`]
            : ["Error", database.error],
        ]}
      />
      {rejected.count > 0 && (
        // Messages the HMS couldn't accept are not stored (HMS-FR-016).
        <div
          role="alert"
          className="w-80 border-2 border-black bg-amber-100 p-4 text-sm text-black"
        >
          <p className="font-semibold">
            {rejected.count} ADC message
            {rejected.count === 1 ? " was" : "s were"} rejected in the last hour
            and not stored.
          </p>
          <ul className="mt-2 list-disc pl-5">
            {rejected.latest.map((r, i) => (
              <li key={i}>
                {formatClock(r.at)}, {r.cabinetId}: {r.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function StatusCard({
  title,
  ok,
  label,
  details,
}: {
  title: string;
  ok: boolean;
  label: string;
  details: [string, string][];
}) {
  return (
    <div
      className={`w-60 border-2 border-black p-4 text-black shadow-lg ${
        ok ? "bg-amber-100" : "bg-neutral-200"
      }`}
    >
      <h2 className="font-semibold">{title}</h2>
      <p
        role={ok ? undefined : "alert"}
        className={`mt-2 text-2xl font-semibold ${ok ? "" : "text-red-700"}`}
      >
        {label}
      </p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 text-xs">
        {details.map(([name, value]) => (
          <div key={name} className="contents">
            <dt>{name}</dt>
            <dd className="break-all">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

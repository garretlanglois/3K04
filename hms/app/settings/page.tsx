/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Settings page. Shows how long the HMS keeps stored events and
 * action logs (HMS-NFR-017).
 */

import { RECORD_RETENTION_MIN_YEARS } from "@/conf/constants";

export default function SettingsPage() {
  return (
    <main aria-label="Settings" className="flex-1 p-5">
      <h1 className="mb-4 text-2xl font-semibold">Settings</h1>
      <section
        aria-labelledby="retention-heading"
        className="w-96 border-2 border-black bg-amber-100 p-4 text-black shadow-lg"
      >
        <h2 id="retention-heading" className="font-semibold">
          Record retention
        </h2>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          <dt className="font-semibold">Minimum</dt>
          <dd>{RECORD_RETENTION_MIN_YEARS} years</dd>
          <dt className="font-semibold">Actual</dt>
          <dd>Kept permanently</dd>
          <dt className="font-semibold">Applies to</dt>
          <dd>ADC messages and events, sync batches, and user action logs</dd>
        </dl>
        <p className="mt-3 text-xs">
          These records can&apos;t be edited or deleted by any user or HMS
          function. The database rejects every change to them.
        </p>
      </section>
    </main>
  );
}

/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Cabinets page: the ADC registry (HMS-FR-017). Adding or
 * replacing an ADC is done here, with no code change or restart
 * (HMS-NFR-010).
 */

import { Suspense } from "react";
import { CabinetRegistry } from "@/components/CabinetRegistry";
import { canEditRegistry, getRegistry } from "@/lib/adc/registry";
import { readSimulatorCatalog } from "@/lib/adc/simulatorCatalog";
import { requireUser } from "@/lib/accounts/session";

export default function CabinetsPage() {
  return (
    <main aria-label="Cabinets" className="flex-1 p-5">
      <h1 className="mb-4 text-2xl font-semibold">ADC registry</h1>
      <Suspense fallback={<p>Loading cabinets…</p>}>
        <Registry />
      </Suspense>
    </main>
  );
}

async function Registry() {
  const user = await requireUser();

  let registry: Awaited<ReturnType<typeof getRegistry>>;
  try {
    registry = await getRegistry();
  } catch (err) {
    console.error("[registry] could not load:", err);
    return (
      <p role="alert" className="font-semibold text-red-700">
        The ADC registry could not be loaded from the HMS database.
      </p>
    );
  }

  const directory = process.env.HMS_SIMULATOR_CATALOG_DIR;
  const simulatorIds =
    directory && canEditRegistry(user)
      ? (await readSimulatorCatalog(directory)).cabinet_ids
      : [];
  const registered = new Set(
    registry.cabinets.map((cabinet) => cabinet.cabinetId.toLowerCase()),
  );
  return (
    <CabinetRegistry
      cabinets={registry.cabinets}
      simulatorIds={simulatorIds.filter(
        (id) => !registered.has(id.toLowerCase()),
      )}
      wards={registry.wards}
      canEdit={canEditRegistry(user)}
    />
  );
}

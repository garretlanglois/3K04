/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: The ADC registry on the Cabinets page (HMS-FR-017, HMS-NFR-010).
 * Lists every cabinet; IT Admins can register, move and retire them. A
 * change applies to the next message and dashboard refresh, with no
 * restart.
 */

"use client";

import { useActionState, useState } from "react";
import {
  changeWardAction,
  registerAction,
  retireAction,
  type RegistryActionState,
} from "@/app/cabinets/actions";
import { Button } from "@/components/ui/button";
import type { RegistryCabinet, Ward } from "@/lib/adc/registry";

const NEW_WARD = "__new__";
// round counts submissions. React resets a form's fields after each
// submit without updating component state, so the ward fields are
// remounted (keyed on round) to keep the two in step.
type FormState = RegistryActionState & { round: number };
const IDLE: FormState = { ok: true, message: null, round: 0 };

function counted(
  action: (
    previous: RegistryActionState,
    formData: FormData,
  ) => Promise<RegistryActionState>,
) {
  return async (
    previous: FormState,
    formData: FormData,
  ): Promise<FormState> => ({
    ...(await action(previous, formData)),
    round: previous.round + 1,
  });
}
const inputClass = "h-10 border-2 border-black bg-white px-2 text-black";

export function CabinetRegistry({
  cabinets,
  wards,
  canEdit,
  simulatorIds,
}: {
  cabinets: RegistryCabinet[];
  wards: Ward[];
  canEdit: boolean;
  simulatorIds: string[];
}) {
  return (
    <div className="flex flex-col gap-8">
      {canEdit ? (
        <RegisterForm wards={wards} simulatorIds={simulatorIds} />
      ) : (
        <p className="text-sm">Only IT Admins can edit the ADC registry.</p>
      )}

      <section
        aria-labelledby="registry-heading"
        className="flex flex-col gap-2"
      >
        <h2 id="registry-heading" className="font-semibold">
          Registered cabinets
        </h2>
        {cabinets.length === 0 ? (
          <p className="text-sm">No cabinets are registered yet.</p>
        ) : (
          <div className="overflow-x-auto border-2 border-black">
            <table className="w-full text-left text-sm">
              <thead className="bg-amber-100 text-black">
                <tr>
                  {["Cabinet", "Ward", "Status", "Registered", "Retired"].map(
                    (column) => (
                      <th key={column} scope="col" className="px-3 py-2">
                        {column}
                      </th>
                    ),
                  )}
                  {canEdit && (
                    <th scope="col" className="px-3 py-2">
                      Edit
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {cabinets.map((cabinet) => (
                  <CabinetRow
                    key={cabinet.cabinetId}
                    cabinet={cabinet}
                    wards={wards}
                    canEdit={canEdit}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {canEdit && (
          <p className="text-xs">
            To replace an ADC with a new one, register the new cabinet, then
            retire the old one. Retired cabinet IDs can&apos;t be reused.
          </p>
        )}
      </section>
    </div>
  );
}

function RegisterForm({
  wards,
  simulatorIds,
}: {
  wards: Ward[];
  simulatorIds: string[];
}) {
  const [state, action, pending] = useActionState(
    counted(registerAction),
    IDLE,
  );
  return (
    <section aria-labelledby="register-heading">
      <h2 id="register-heading" className="mb-2 font-semibold">
        Register an ADC
      </h2>
      <form action={action} className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor="register-cabinet" className="text-xs font-semibold">
            Cabinet ID
          </label>
          <input
            id="register-cabinet"
            name="cabinetId"
            list="simulator-cabinets"
            required
            maxLength={64}
            placeholder={simulatorIds[0] ?? "ADC-11"}
            className={inputClass}
          />
          <datalist id="simulator-cabinets">
            {simulatorIds.map((id) => (
              <option key={id} value={id} />
            ))}
          </datalist>
        </div>
        <WardFields key={state.round} wards={wards} idPrefix="register" />
        <Button type="submit" disabled={pending}>
          {pending ? "Registering…" : "Register"}
        </Button>
      </form>
      <Result state={state} />
    </section>
  );
}

function CabinetRow({
  cabinet,
  wards,
  canEdit,
}: {
  cabinet: RegistryCabinet;
  wards: Ward[];
  canEdit: boolean;
}) {
  return (
    <tr
      className={`border-t border-black/20 align-top ${
        cabinet.active ? "" : "text-black/50"
      }`}
    >
      <td className="px-3 py-2 font-semibold">{cabinet.cabinetId}</td>
      <td className="px-3 py-2">{cabinet.wardName}</td>
      <td className="px-3 py-2">{cabinet.active ? "Active" : "Retired"}</td>
      <td className="px-3 py-2 whitespace-nowrap">
        {formatDate(cabinet.registeredAt)}
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        {cabinet.retiredAt ? formatDate(cabinet.retiredAt) : "—"}
      </td>
      {canEdit && (
        <td className="px-3 py-2">
          {cabinet.active && (
            <div className="flex flex-wrap items-start gap-4">
              <ChangeWardForm cabinet={cabinet} wards={wards} />
              <RetireForm cabinetId={cabinet.cabinetId} />
            </div>
          )}
        </td>
      )}
    </tr>
  );
}

function ChangeWardForm({
  cabinet,
  wards,
}: {
  cabinet: RegistryCabinet;
  wards: Ward[];
}) {
  const [state, action, pending] = useActionState(
    counted(changeWardAction),
    IDLE,
  );
  return (
    <form action={action} className="flex flex-col gap-1">
      <div className="flex items-end gap-2">
        <input type="hidden" name="cabinetId" value={cabinet.cabinetId} />
        <WardFields
          key={state.round}
          wards={wards}
          idPrefix={`move-${cabinet.cabinetId}`}
          initialWardId={cabinet.wardId}
          compact
        />
        <Button type="submit" variant="outline" size="sm" disabled={pending}>
          Move
        </Button>
      </div>
      <Result state={state} />
    </form>
  );
}

// Retiring takes two clicks, so it can't happen by accident.
function RetireForm({ cabinetId }: { cabinetId: string }) {
  const [state, action, pending] = useActionState(counted(retireAction), IDLE);
  const [confirming, setConfirming] = useState(false);

  return (
    <form action={action} className="flex flex-col gap-1">
      <input type="hidden" name="cabinetId" value={cabinetId} />
      {confirming ? (
        <div className="flex gap-2">
          <Button
            type="submit"
            variant="destructive"
            size="sm"
            disabled={pending}
          >
            Confirm retire
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setConfirming(false)}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setConfirming(true)}
        >
          Retire
        </Button>
      )}
      <Result state={state} />
    </form>
  );
}

// A ward picker, with a text box for a new ward's name.
function WardFields({
  wards,
  idPrefix,
  initialWardId,
  compact = false,
}: {
  wards: Ward[];
  idPrefix: string;
  initialWardId?: string;
  compact?: boolean;
}) {
  const [wardId, setWardId] = useState(
    initialWardId ?? wards[0]?.wardId ?? NEW_WARD,
  );
  const labelClass = compact ? "sr-only" : "text-xs font-semibold";

  return (
    <>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${idPrefix}-ward`} className={labelClass}>
          Ward
        </label>
        <select
          id={`${idPrefix}-ward`}
          name="wardId"
          value={wardId}
          onChange={(e) => setWardId(e.target.value)}
          className={inputClass}
        >
          {wards.map((ward) => (
            <option key={ward.wardId} value={ward.wardId}>
              {ward.name}
            </option>
          ))}
          <option value={NEW_WARD}>New ward…</option>
        </select>
      </div>
      {wardId === NEW_WARD && (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${idPrefix}-new-ward`} className={labelClass}>
            New ward name
          </label>
          <input
            id={`${idPrefix}-new-ward`}
            name="newWardName"
            required
            maxLength={64}
            placeholder="New ward name"
            className={inputClass}
          />
        </div>
      )}
    </>
  );
}

function Result({ state }: { state: RegistryActionState }) {
  if (!state.message) return null;
  return (
    <p
      role={state.ok ? "status" : "alert"}
      className={`mt-2 text-sm font-semibold ${state.ok ? "" : "text-red-700"}`}
    >
      {state.message}
    </p>
  );
}

function formatDate(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString();
}

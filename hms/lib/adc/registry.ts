/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: The ADC registry (HMS-FR-017). IT Admins register, move and
 * retire ADCs here. Adding or replacing an ADC needs only these registry
 * edits, with no code change or restart (HMS-NFR-010): incoming messages
 * and the dashboard read the registry every time, so a change applies to
 * the next message and the next dashboard refresh.
 *
 * Every edit is logged (HMS-FR-019), and attempts by other roles are
 * refused and logged as ACCESS_DENIED.
 */

import { randomUUID } from "node:crypto";
import { roleCan } from "../../conf/roles";
import { nowSeconds } from "./adcProtocol";
import type { SessionUser } from "../accounts/auth";
import {
  findCabinet,
  findWard,
  findWardByName,
  insertCabinet,
  insertWard,
  logAction,
  selectRegistry,
  setCabinetRetired,
  setCabinetWard,
  withTransaction,
} from "../db";
import { requirePermission } from "../accounts/permissions";

export type RegistryCabinet = {
  cabinetId: string;
  wardId: string;
  wardName: string;
  active: boolean;
  // Unix seconds.
  registeredAt: number;
  retiredAt: number | null;
};

export type Ward = { wardId: string; name: string };

// A problem with the details given, such as a cabinet ID that's taken.
export class RegistryError extends Error {}

// Raised when a role other than IT Admin tries an edit.
export { AccessDeniedError } from "../accounts/permissions";

// Cabinet IDs are also the ADCs' ZeroMQ routing IDs, so keep them plain.
const CABINET_ID = /^[A-Za-z0-9._-]{1,64}$/;

// Which roles may edit is set in conf/roles.ts (EDIT_REGISTRY).
export function canEditRegistry(user: Pick<SessionUser, "role">): boolean {
  return roleCan(user.role, "EDIT_REGISTRY");
}

// Every cabinet, active ones first, and every ward.
export async function getRegistry(): Promise<{
  cabinets: RegistryCabinet[];
  wards: Ward[];
}> {
  const { cabinets, wards } = await selectRegistry();
  return {
    cabinets: cabinets.map((c) => ({
      cabinetId: c.cabinet_id,
      wardId: c.ward_id,
      wardName: c.ward_name,
      active: c.is_active === 1,
      registeredAt: c.registered_at,
      retiredAt: c.retired_at,
    })),
    wards: wards.map((w) => ({ wardId: w.ward_id, name: w.name })),
  };
}

// Registers a new ADC on an existing ward, or on a new ward created by
// name. Its messages are accepted from then on if they carry the returned
// key, which the IT Admin enters on the ADC (INT-NFR-001).
export async function registerCabinet(
  user: SessionUser,
  input: { cabinetId: string; wardId?: string; newWardName?: string },
  now: number = nowSeconds(),
): Promise<string> {
  const cabinetId = input.cabinetId.trim();
  await requireEditor(user, cabinetId, now);
  if (!CABINET_ID.test(cabinetId)) {
    throw new RegistryError(
      "Cabinet IDs must be 1 to 64 characters: letters, numbers, dots, dashes or underscores.",
    );
  }

  const credential = randomUUID();
  await withTransaction(async (db) => {
    const existing = await findCabinet(cabinetId, true);
    if (existing) {
      throw new RegistryError(
        existing.is_active
          ? `${cabinetId} is already registered.`
          : `${cabinetId} was retired. A retired cabinet ID can't be reused, so its history stays its own.`,
      );
    }

    const ward = await resolveWard(db, input, now, user);
    await insertCabinet(db, cabinetId, ward.wardId, credential, now);
    await logAction(db, {
      userId: user.userId,
      cabinetId,
      action: "ADC_REGISTERED",
      targetType: "CABINET",
      targetId: cabinetId,
      outcome: "SUCCESS",
      details: { ward_id: ward.wardId },
      now,
    });
  });
  return credential;
}

// Moves an active ADC to another ward (or a new ward created by name).
export async function changeCabinetWard(
  user: SessionUser,
  input: { cabinetId: string; wardId?: string; newWardName?: string },
  now: number = nowSeconds(),
): Promise<void> {
  await requireEditor(user, input.cabinetId, now);

  await withTransaction(async (db) => {
    const cabinet = await requireActive(input.cabinetId);
    const ward = await resolveWard(db, input, now, user);
    if (ward.wardId === cabinet.ward_id) return;

    await setCabinetWard(db, input.cabinetId, ward.wardId);
    await logAction(db, {
      userId: user.userId,
      cabinetId: input.cabinetId,
      action: "ADC_WARD_CHANGED",
      targetType: "CABINET",
      targetId: input.cabinetId,
      outcome: "SUCCESS",
      details: { from_ward_id: cabinet.ward_id, to_ward_id: ward.wardId },
      now,
    });
  });
}

// Retires an ADC: its messages are rejected from then on and it leaves the
// dashboard. Its stored history is kept.
export async function retireCabinet(
  user: SessionUser,
  cabinetId: string,
  now: number = nowSeconds(),
): Promise<void> {
  await requireEditor(user, cabinetId, now);

  await withTransaction(async (db) => {
    await requireActive(cabinetId);
    await setCabinetRetired(db, cabinetId, now);
    await logAction(db, {
      userId: user.userId,
      cabinetId,
      action: "ADC_RETIRED",
      targetType: "CABINET",
      targetId: cabinetId,
      outcome: "SUCCESS",
      now,
    });
  });
}

// Refuses (and logs ACCESS_DENIED) unless the user's role may edit.
function requireEditor(
  user: SessionUser,
  cabinetId: string,
  now: number,
): Promise<void> {
  return requirePermission(
    user,
    "EDIT_REGISTRY",
    { type: "CABINET", id: cabinetId },
    now,
  );
}

type Db = Parameters<Parameters<typeof withTransaction>[0]>[0];

async function requireActive(cabinetId: string): Promise<{ ward_id: string }> {
  const cabinet = await findCabinet(cabinetId);
  if (!cabinet) throw new RegistryError(`${cabinetId} isn't registered.`);
  if (!cabinet.is_active) {
    throw new RegistryError(`${cabinetId} has been retired.`);
  }
  return cabinet;
}

// The chosen existing ward, or a ward created from the new name (reusing
// one with the same name if it exists).
async function resolveWard(
  db: Db,
  input: { wardId?: string; newWardName?: string },
  now: number,
  user: SessionUser,
): Promise<Ward> {
  const newName = input.newWardName?.trim();
  if (newName) {
    if (newName.length > 64) {
      throw new RegistryError("Ward names must be 64 characters or fewer.");
    }
    const existing = await findWardByName(newName);
    if (existing) return { wardId: existing.ward_id, name: existing.name };

    const wardId = await uniqueWardId(newName);
    await insertWard(db, wardId, newName);
    await logAction(db, {
      userId: user.userId,
      action: "WARD_CREATED",
      targetType: "WARD",
      targetId: wardId,
      outcome: "SUCCESS",
      details: { name: newName },
      now,
    });
    return { wardId, name: newName };
  }

  const ward = input.wardId ? await findWard(input.wardId) : undefined;
  if (!ward) throw new RegistryError("Choose a ward or enter a new ward name.");
  return { wardId: ward.ward_id, name: ward.name };
}

// "Ward 4B" -> "WARD-4B", with a number added if that ID is taken.
async function uniqueWardId(name: string): Promise<string> {
  const base =
    name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32) || "WARD";
  for (let n = 1; ; n++) {
    const wardId = n === 1 ? base : `${base}-${n}`;
    if (!(await findWard(wardId))) return wardId;
  }
}

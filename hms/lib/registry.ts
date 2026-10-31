/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: The ADC registry (HMS-FR-017). IT Admins register, move and
 * retire ADCs here. Adding or replacing an ADC needs only these registry
 * edits, with no code change or restart (HMS-NFR-010): incoming messages
 * and the dashboard read the registry every time, so a change applies to
 * the next message and the next dashboard refresh.
 *
 * Every edit is logged (HMS-FR-019), and attempts by other roles are
 * refused and logged as ACCESS_DENIED.
 */

import { nowSeconds } from "./adcProtocol";
import { logAction, type SessionUser } from "./auth";
import { getDb, withTransaction } from "./db";

// The role allowed to edit the registry.
export const REGISTRY_ROLE = "IT_ADMIN";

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

// The user's role may not edit the registry.
export class AccessDeniedError extends Error {}

// Cabinet IDs are also the ADCs' ZeroMQ routing IDs, so keep them plain.
const CABINET_ID = /^[A-Za-z0-9._-]{1,64}$/;

// Message authentication (INT-NFR-001) isn't built yet, so new cabinets
// get no credential; this marks the column until it is.
const NO_CREDENTIAL = "NONE";

export function canEditRegistry(user: Pick<SessionUser, "role">): boolean {
  return user.role === REGISTRY_ROLE;
}

// Every cabinet, active ones first, and every ward.
export async function getRegistry(): Promise<{
  cabinets: RegistryCabinet[];
  wards: Ward[];
}> {
  const db = await getDb();
  const cabinets = await db.all<
    {
      cabinet_id: string;
      ward_id: string;
      ward_name: string;
      is_active: 0 | 1;
      registered_at: number;
      retired_at: number | null;
    }[]
  >(
    `SELECT c.cabinet_id, c.ward_id, w.name AS ward_name, c.is_active,
            c.registered_at, c.retired_at
     FROM cabinets c JOIN wards w ON w.ward_id = c.ward_id
     ORDER BY c.is_active DESC, c.cabinet_id`,
  );
  const wards = await db.all<{ ward_id: string; name: string }[]>(
    "SELECT ward_id, name FROM wards ORDER BY name",
  );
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
// name. Its messages are accepted from then on.
export async function registerCabinet(
  user: SessionUser,
  input: { cabinetId: string; wardId?: string; newWardName?: string },
  now: number = nowSeconds(),
): Promise<void> {
  const cabinetId = input.cabinetId.trim();
  await requireEditor(user, "ADC_REGISTER", cabinetId, now);
  if (!CABINET_ID.test(cabinetId)) {
    throw new RegistryError(
      "Cabinet IDs must be 1 to 64 characters: letters, numbers, dots, dashes or underscores.",
    );
  }

  await withTransaction(async (db) => {
    const existing = await db.get<{ is_active: 0 | 1 }>(
      "SELECT is_active FROM cabinets WHERE cabinet_id = ? COLLATE NOCASE",
      cabinetId,
    );
    if (existing) {
      throw new RegistryError(
        existing.is_active
          ? `${cabinetId} is already registered.`
          : `${cabinetId} was retired. A retired cabinet ID can't be reused, so its history stays its own.`,
      );
    }

    const ward = await resolveWard(db, input, now, user);
    await db.run(
      `INSERT INTO cabinets
         (cabinet_id, ward_id, is_active, registered_at, credential_ref)
       VALUES (?, ?, 1, ?, ?)`,
      cabinetId,
      ward.wardId,
      now,
      NO_CREDENTIAL,
    );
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
}

// Moves an active ADC to another ward (or a new ward created by name).
export async function changeCabinetWard(
  user: SessionUser,
  input: { cabinetId: string; wardId?: string; newWardName?: string },
  now: number = nowSeconds(),
): Promise<void> {
  await requireEditor(user, "ADC_EDIT", input.cabinetId, now);

  await withTransaction(async (db) => {
    const cabinet = await requireActive(db, input.cabinetId);
    const ward = await resolveWard(db, input, now, user);
    if (ward.wardId === cabinet.ward_id) return;

    await db.run(
      "UPDATE cabinets SET ward_id = ? WHERE cabinet_id = ?",
      ward.wardId,
      input.cabinetId,
    );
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
  await requireEditor(user, "ADC_RETIRE", cabinetId, now);

  await withTransaction(async (db) => {
    await requireActive(db, cabinetId);
    await db.run(
      "UPDATE cabinets SET is_active = 0, retired_at = ? WHERE cabinet_id = ?",
      now,
      cabinetId,
    );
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

// Refuses (and logs) the edit unless the user is an IT Admin.
async function requireEditor(
  user: SessionUser,
  requested: string,
  cabinetId: string,
  now: number,
): Promise<void> {
  if (canEditRegistry(user)) return;
  await withTransaction((db) =>
    logAction(db, {
      userId: user.userId,
      action: "ACCESS_DENIED",
      targetType: "CABINET",
      targetId: cabinetId.trim().slice(0, 64) || undefined,
      outcome: "DENIED",
      details: { requested },
      now,
    }),
  );
  throw new AccessDeniedError("Only IT Admins can edit the ADC registry.");
}

type Db = Parameters<Parameters<typeof withTransaction>[0]>[0];

async function requireActive(
  db: Db,
  cabinetId: string,
): Promise<{ ward_id: string }> {
  const cabinet = await db.get<{ ward_id: string; is_active: 0 | 1 }>(
    "SELECT ward_id, is_active FROM cabinets WHERE cabinet_id = ?",
    cabinetId,
  );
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
    const existing = await db.get<{ ward_id: string; name: string }>(
      "SELECT ward_id, name FROM wards WHERE name = ? COLLATE NOCASE",
      newName,
    );
    if (existing) return { wardId: existing.ward_id, name: existing.name };

    const wardId = await uniqueWardId(db, newName);
    await db.run(
      "INSERT INTO wards (ward_id, name) VALUES (?, ?)",
      wardId,
      newName,
    );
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

  const ward = input.wardId
    ? await db.get<{ ward_id: string; name: string }>(
        "SELECT ward_id, name FROM wards WHERE ward_id = ?",
        input.wardId,
      )
    : undefined;
  if (!ward) throw new RegistryError("Choose a ward or enter a new ward name.");
  return { wardId: ward.ward_id, name: ward.name };
}

// "Ward 4B" -> "WARD-4B", with a number added if that ID is taken.
async function uniqueWardId(db: Db, name: string): Promise<string> {
  const base =
    name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32) || "WARD";
  for (let n = 1; ; n++) {
    const wardId = n === 1 ? base : `${base}-${n}`;
    if (!(await db.get("SELECT 1 FROM wards WHERE ward_id = ?", wardId))) {
      return wardId;
    }
  }
}

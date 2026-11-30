// Shared reference data for the local Python simulator and the HMS.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { hashPassword } from "../accounts/password";
import { importSimulatorReferences } from "../db";
import { nowSeconds } from "./adcProtocol";

const catalog = z.object({
  cabinet_ids: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)).nonempty(),
  medications: z.array(
    z.object({
      medication_id: z.string().min(1).max(128),
      medication_name: z.string().min(1),
      max_dispense: z.int().positive(),
    }),
  ),
});
const users = z.object({
  users_by_role: z.record(
    z.string(),
    z.array(
      z.object({
        user_id: z.string().min(1).max(128),
        authenticated: z.boolean(),
      }),
    ),
  ),
});
const cabinetRoles = new Map([
  ["nurse", "NURSE"],
  ["charge_nurse", "CHARGE_NURSE"],
  ["pharmacist", "PHARMACIST"],
  ["pharmacy_technician", "PHARMACY_TECHNICIAN"],
  ["maintenance_technician", "MAINTENANCE_TECHNICIAN"],
  ["technician", "MAINTENANCE_TECHNICIAN"],
]);

async function readJson(directory: string, name: string): Promise<unknown> {
  return JSON.parse(await readFile(path.join(directory, name), "utf8"));
}

export async function readSimulatorCatalog(directory: string) {
  return catalog.parse(await readJson(directory, "simulator_catalog.json"));
}

export async function ensureSimulatorCatalog(
  directory: string,
): Promise<string[]> {
  const [{ cabinet_ids, medications }, auth] = await Promise.all([
    readSimulatorCatalog(directory),
    readJson(directory, "authorization_users.json").then((row) =>
      users.parse(row),
    ),
  ]);
  const seen = new Set<string>();
  const staff = Object.entries(auth.users_by_role).flatMap(
    ([group, members]) => {
      const role = cabinetRoles.get(group);
      if (!role) throw new Error(`Unknown ADC staff role: ${group}`);
      return members.map(({ user_id: userId, authenticated: active }) => {
        if (seen.has(userId))
          throw new Error(`Duplicate ADC staff ID: ${userId}`);
        seen.add(userId);
        // Badge holders need an HMS identity for history, without a shared web password.
        return {
          userId,
          role,
          active,
          passwordHash: hashPassword(randomUUID()),
        };
      });
    },
  );
  await importSimulatorReferences(medications, staff, nowSeconds());
  return cabinet_ids;
}

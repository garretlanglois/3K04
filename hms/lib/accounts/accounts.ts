/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: User account management for IT Admins (HMS-FR-008). Each
 * function first checks the role may MANAGE_ACCOUNTS; other roles get an
 * access-denied error, logged as ACCESS_DENIED. Every change is logged.
 */

import { createUser, type SessionUser } from "./auth";
import {
  endUserSessions,
  listUsers,
  logAction,
  updateUser,
  withTransaction,
} from "../db";
import { publishConfigs } from "../adc/configSync";
import { hashPassword } from "./password";
import { requirePermission } from "./permissions";

export type Account = {
  userId: string;
  username: string;
  role: string;
  active: boolean;
};

export async function listAccounts(): Promise<Account[]> {
  return (await listUsers()).map((u) => ({
    userId: u.user_id,
    username: u.username,
    role: u.role,
    active: u.is_active === 1,
  }));
}

export async function createAccount(
  admin: SessionUser,
  username: string,
  password: string,
  role: string,
): Promise<void> {
  await requirePermission(admin, "MANAGE_ACCOUNTS");
  await createUser({ username, password, role, createdBy: admin.userId });
  // ADCs get the new user list (HMS-FR-014).
  await publishConfigs(admin);
}

// Changes an account's role, password (if given) and whether it's active.
// Disabling an account also signs it out.
export async function updateAccount(
  admin: SessionUser,
  userId: string,
  changes: { role: string; password: string; active: boolean },
): Promise<void> {
  await requirePermission(admin, "MANAGE_ACCOUNTS");
  const now = Math.floor(Date.now() / 1000);
  await withTransaction(async (db) => {
    await updateUser(db, userId, {
      role: changes.role,
      active: changes.active,
      passwordHash: changes.password ? hashPassword(changes.password) : null,
      now,
    });
    if (!changes.active) await endUserSessions(db, userId, now);
    await logAction(db, {
      userId: admin.userId,
      action: "USER_UPDATED",
      targetType: "USER",
      targetId: userId,
      outcome: "SUCCESS",
      // Never log the password itself.
      details: { ...changes, password: changes.password ? "changed" : "kept" },
      now,
    });
  });
  // ADCs get the new user list, so a revoked badge stops working
  // (HMS-FR-014, HMS-NFR-012).
  await publishConfigs(admin, now);
}

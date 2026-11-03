/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: User account management for IT Admins (HMS-FR-008). Each
 * function first checks the role may MANAGE_ACCOUNTS; other roles get an
 * access-denied error, logged as ACCESS_DENIED. Every change is logged.
 */

import { createUser, logAction, type SessionUser } from "./auth";
import { getDb, withTransaction } from "./db";
import { hashPassword } from "./password";
import { requirePermission } from "./permissions";

export type Account = {
  user_id: string;
  username: string;
  role: string;
  is_active: 0 | 1;
};

export async function listAccounts(): Promise<Account[]> {
  const db = await getDb();
  return db.all(
    `SELECT u.user_id, u.username, r.name AS role, u.is_active
     FROM users u JOIN roles r ON r.role_id = u.role_id
     ORDER BY u.username`,
  );
}

export async function createAccount(
  admin: SessionUser,
  username: string,
  password: string,
  role: string,
): Promise<void> {
  await requirePermission(admin, "MANAGE_ACCOUNTS");
  await createUser({ username, password, role, createdBy: admin.userId });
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
    await db.run("INSERT OR IGNORE INTO roles (name) VALUES (?)", changes.role);
    await db.run(
      `UPDATE users SET
         role_id = (SELECT role_id FROM roles WHERE name = ?),
         is_active = ?,
         password_hash = COALESCE(?, password_hash),
         updated_at = ?
       WHERE user_id = ?`,
      changes.role,
      changes.active ? 1 : 0,
      changes.password ? hashPassword(changes.password) : null,
      now,
      userId,
    );
    if (!changes.active) {
      await db.run(
        "UPDATE sessions SET ended_at = ? WHERE user_id = ? AND ended_at IS NULL",
        now,
        userId,
      );
    }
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
}

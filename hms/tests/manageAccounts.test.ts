/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * GitHub issue: #12 [HMS-FR-008] Role-based Access
 *   https://github.com/garretlanglois/3K04/issues/12
 * Purpose: Verifies the account part of HMS-FR-008: "IT Admin can create,
 * edit, and disable user accounts", "IT Admin can assign a different role
 * to a user", and other roles are blocked with an access-denied message
 * and an ACCESS_DENIED log. Trying every function for every role is in
 * rolePermissions.test.ts. Uses a temporary database file.
 * Run with: npm test
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";
import type { SessionUser } from "../lib/accounts/auth";

const PASSWORD = "Accounts-Test-Password-2026";

let tempDir: string;
let db: Database;
let auth: typeof import("../lib/accounts/auth");
let accounts: typeof import("../lib/accounts/accounts");
let closeDb: () => Promise<void>;
let admin: SessionUser;
let nurse: SessionUser;

async function signIn(username: string, password = PASSWORD) {
  const result = await auth.login(username, password);
  if (!result.ok) throw new Error(`Could not sign in ${username}`);
  return result;
}

const lastLog = (action: string) =>
  db.get(
    "SELECT * FROM user_action_logs WHERE action = ? ORDER BY log_id DESC",
    action,
  );

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "hms-accounts-test-"));
  process.env.DB_FILE = path.join(tempDir, "hms-accounts-test.db");
  const dbModule = await import("../lib/db");
  auth = await import("../lib/accounts/auth");
  accounts = await import("../lib/accounts/accounts");
  closeDb = dbModule.closeDb;
  db = await dbModule.getDb();

  await auth.createUser({
    username: "it.admin",
    password: PASSWORD,
    role: "IT_ADMIN",
  });
  await auth.createUser({
    username: "ward.nurse",
    password: PASSWORD,
    role: "NURSE",
  });
  admin = (await signIn("it.admin")).user;
  nurse = (await signIn("ward.nurse")).user;
});

afterAll(async () => {
  await closeDb?.();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("#12 HMS-FR-008: IT Admins manage user accounts", () => {
  test("an IT Admin creates an account, which can then sign in", async () => {
    await accounts.createAccount(
      admin,
      "new.tech",
      PASSWORD,
      "PHARMACY_TECHNICIAN",
    );
    expect((await signIn("new.tech")).user.role).toBe("PHARMACY_TECHNICIAN");
    expect((await lastLog("USER_CREATED")).user_id).toBe(admin.userId);
  });

  test("an IT Admin changes a user's role and password", async () => {
    const { token } = await signIn("ward.nurse");
    await accounts.updateAccount(admin, nurse.userId, {
      role: "PHARMACIST",
      password: "Changed-Password-2026",
      active: true,
    });

    // The new role applies to the user's open session.
    expect((await auth.getSessionUser(token))?.role).toBe("PHARMACIST");
    expect((await auth.login("ward.nurse", PASSWORD)).ok).toBe(false);
    expect((await auth.login("ward.nurse", "Changed-Password-2026")).ok).toBe(
      true,
    );
    const log = await lastLog("USER_UPDATED");
    expect(log.user_id).toBe(admin.userId);
    expect(log.details_json).not.toContain("Changed-Password-2026");
  });

  test("a disabled account is signed out and can't sign in", async () => {
    const { token } = await signIn("ward.nurse", "Changed-Password-2026");
    await accounts.updateAccount(admin, nurse.userId, {
      role: "PHARMACIST",
      password: "",
      active: false,
    });
    expect(await auth.getSessionUser(token)).toBeNull();
    expect((await auth.login("ward.nurse", "Changed-Password-2026")).ok).toBe(
      false,
    );
  });

  test("other roles get an access-denied message and an ACCESS_DENIED log", async () => {
    const before = await accounts.listAccounts();
    const changes = { role: "IT_ADMIN", password: "", active: true };
    for (const attempt of [
      () => accounts.createAccount(nurse, "sneaky", PASSWORD, "IT_ADMIN"),
      () => accounts.updateAccount(nurse, nurse.userId, changes),
    ]) {
      await expect(attempt()).rejects.toThrow(/^Access denied\./);
      expect(await lastLog("ACCESS_DENIED")).toMatchObject({
        user_id: nurse.userId,
        details_json: JSON.stringify({ requested: "MANAGE_ACCOUNTS" }),
      });
    }
    // Nothing changed.
    expect(await accounts.listAccounts()).toEqual(before);
  });
});

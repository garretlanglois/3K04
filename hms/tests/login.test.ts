/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * GitHub issues:
 *   #63 [US-HMS-07] HMS enforces role based access control (user accounts)
 *       https://github.com/garretlanglois/3K04/issues/63
 *   #32 [HMS-NFR-004] Locking of Sessions
 *       https://github.com/garretlanglois/3K04/issues/32
 *   #23 [HMS-FR-019] Log Actions (login, failed login)
 *       https://github.com/garretlanglois/3K04/issues/23
 * Purpose: Verifies HMS logins: correct and incorrect sign-ins, disabled
 * accounts, signing out, the log entries each one creates, and that a
 * session locks T_HMS_SESSION (5 minutes) after the last user input.
 * Times are passed in directly, so the test doesn't wait 5 minutes.
 * Uses a temporary database file. Run with: npm test
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";

const PASSWORD = "Correct-Horse-Battery-42";
const T_HMS_SESSION = 5 * 60;

let tempDir: string;
let db: Database;
let auth: typeof import("../lib/accounts/auth");
let closeDb: () => Promise<void>;
let userId: string;

// A fixed clock, so the test controls time.
const t0 = 1_800_000_000;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "hms-login-test-"));
  process.env.DB_FILE = path.join(tempDir, "hms-login-test.db");

  const dbModule = await import("../lib/db");
  auth = await import("../lib/accounts/auth");
  closeDb = dbModule.closeDb;
  db = await dbModule.getDb();

  userId = await auth.createUser(
    { username: "jsmith", password: PASSWORD, role: "PHARMACIST" },
    t0 - 100,
  );
  const disabledId = await auth.createUser(
    { username: "olduser", password: PASSWORD, role: "NURSE" },
    t0 - 100,
  );
  await db.run("UPDATE users SET is_active = 0 WHERE user_id = ?", disabledId);
}, 30_000);

afterAll(async () => {
  await closeDb?.();
  rmSync(tempDir, { recursive: true, force: true });
});

async function lastLog(action: string) {
  return db.get(
    `SELECT user_id, attempted_username, action, target_type, outcome,
            occurred_at, details_json
     FROM user_action_logs WHERE action = ? ORDER BY log_id DESC LIMIT 1`,
    action,
  );
}

describe("signing in", () => {
  test("the right password starts a session and logs LOGIN", async () => {
    const result = await auth.login("jsmith", PASSWORD, t0);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.user).toEqual({
      userId,
      username: "jsmith",
      role: "PHARMACIST",
      signedInAt: t0,
      lastActiveAt: t0,
    });
    expect(await auth.getSessionUser(result.token, t0 + 1)).toMatchObject({
      username: "jsmith",
    });
    expect(await lastLog("LOGIN")).toEqual({
      user_id: userId,
      attempted_username: null,
      action: "LOGIN",
      target_type: "SESSION",
      outcome: "SUCCESS",
      occurred_at: t0,
      details_json: "{}",
    });
  });

  test("usernames are not case-sensitive", async () => {
    expect((await auth.login("JSmith", PASSWORD, t0)).ok).toBe(true);
  });

  test.each([
    [
      "a wrong password",
      "jsmith",
      "Wrong-Password-1234",
      "WRONG_PASSWORD",
      true,
    ],
    ["an unknown username", "nobody", PASSWORD, "UNKNOWN_USER", false],
    ["a disabled account", "olduser", PASSWORD, "ACCOUNT_DISABLED", true],
  ])(
    "%s is refused with the same message and logs LOGIN_FAILED",
    async (_case, username, password, reason, knownUser) => {
      const result = await auth.login(username, password, t0 + 5);
      expect(result).toEqual({
        ok: false,
        error: "Incorrect username or password.",
      });

      const log = await lastLog("LOGIN_FAILED");
      expect(log).toMatchObject({
        attempted_username: username,
        outcome: "FAILED",
        occurred_at: t0 + 5,
      });
      expect(JSON.parse(log.details_json)).toEqual({ reason });
      expect(log.user_id === null).toBe(!knownUser);
    },
  );

  test("an unknown or made-up session token gives no user", async () => {
    expect(await auth.getSessionUser(undefined, t0)).toBeNull();
    expect(await auth.getSessionUser("made-up-token", t0)).toBeNull();
  });
});

describe("signing out", () => {
  test("ends the session and logs LOGOUT", async () => {
    const result = await auth.login("jsmith", PASSWORD, t0);
    if (!result.ok) throw new Error("login failed");

    await auth.logout(result.token, t0 + 60);
    expect(await auth.getSessionUser(result.token, t0 + 61)).toBeNull();
    expect(await lastLog("LOGOUT")).toMatchObject({
      user_id: userId,
      outcome: "SUCCESS",
      occurred_at: t0 + 60,
    });
  });
});

describe("#32 HMS-NFR-004: Locking of Sessions", () => {
  async function signIn(at: number): Promise<string> {
    const result = await auth.login("jsmith", PASSWORD, at);
    if (!result.ok) throw new Error("login failed");
    return result.token;
  }

  test("with no input, the session locks exactly 5 minutes after the last input", async () => {
    const token = await signIn(t0);

    expect(
      await auth.getSessionUser(token, t0 + T_HMS_SESSION - 1),
    ).not.toBeNull();
    expect(await auth.getSessionUser(token, t0 + T_HMS_SESSION)).toBeNull();
    // Locked for good, even if asked again at an earlier time.
    expect(await auth.getSessionUser(token, t0 + 10)).toBeNull();
    expect(await lastLog("SESSION_LOCKED")).toMatchObject({
      user_id: userId,
      occurred_at: t0 + T_HMS_SESSION,
    });
  });

  test("input at 4 min 50 s resets the timer", async () => {
    const token = await signIn(t0);
    const input = t0 + 4 * 60 + 50;

    expect(await auth.recordActivity(token, 0, input)).not.toBeNull();
    expect(
      await auth.getSessionUser(token, input + T_HMS_SESSION - 1),
    ).not.toBeNull();
    expect(await auth.getSessionUser(token, input + T_HMS_SESSION)).toBeNull();
  });

  test("loading pages without input (such as the dashboard refreshing) doesn't keep the session open", async () => {
    const token = await signIn(t0);
    for (let t = t0 + 5; t < t0 + T_HMS_SESSION; t += 5) {
      expect(await auth.getSessionUser(token, t)).not.toBeNull();
    }
    expect(await auth.getSessionUser(token, t0 + T_HMS_SESSION)).toBeNull();
  });

  test("input reported late counts from when it happened, not when it arrived", async () => {
    const token = await signIn(t0);
    // Input at t0 + 60, reported 9 s later.
    await auth.recordActivity(token, 9, t0 + 69);

    expect(
      await auth.getSessionUser(token, t0 + 60 + T_HMS_SESSION - 1),
    ).not.toBeNull();
    expect(
      await auth.getSessionUser(token, t0 + 60 + T_HMS_SESSION),
    ).toBeNull();
  });

  test("input after the session locked doesn't reopen it", async () => {
    const token = await signIn(t0);
    expect(
      await auth.recordActivity(token, 0, t0 + T_HMS_SESSION + 1),
    ).toBeNull();
    expect(await auth.getSessionUser(token, t0 + T_HMS_SESSION + 2)).toBeNull();
  });

  test("disabling an account ends its open sessions", async () => {
    const otherId = await auth.createUser(
      { username: "temp-staff", password: PASSWORD, role: "NURSE" },
      t0,
    );
    const result = await auth.login("temp-staff", PASSWORD, t0);
    if (!result.ok) throw new Error("login failed");

    await db.run("UPDATE users SET is_active = 0 WHERE user_id = ?", otherId);
    expect(await auth.getSessionUser(result.token, t0 + 10)).toBeNull();
  });
});

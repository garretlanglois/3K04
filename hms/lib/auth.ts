/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: User accounts, logins and sessions. Passwords are stored only
 * as hashes (HMS-NFR-014). A session locks after T_HMS_SESSION without user
 * input (HMS-NFR-004). Logins, failed logins, logouts and locked sessions
 * are written to user_action_logs (HMS-FR-019).
 *
 * The browser holds a random session token. Only its SHA-256 hash is
 * stored, so a copy of the database can't be used to sign in either.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Database } from "sqlite";
import { T_HMS_SESSION_SECONDS } from "../conf/constants";
import { nowSeconds } from "./adcProtocol";
import { getDb, withTransaction } from "./db";
import {
  checkPasswordRules,
  getDummyHash,
  hashPassword,
  verifyPassword,
} from "./password";

export type SessionUser = {
  userId: string;
  username: string;
  role: string;
  // Unix seconds.
  signedInAt: number;
  lastActiveAt: number;
};

export type LoginResult =
  { ok: true; token: string; user: SessionUser } | { ok: false; error: string };

// A problem with the details given for a new account.
export class AccountError extends Error {}

const USERNAME = /^[A-Za-z0-9._-]{3,64}$/;

// The same message for every failed login, so it doesn't reveal which
// usernames exist or which accounts are disabled.
const LOGIN_FAILED_MESSAGE = "Incorrect username or password.";

// Creates an account. The role is created if it doesn't exist yet.
// Returns the new user's ID.
export async function createUser(
  input: {
    username: string;
    password: string;
    role: string;
    badgeId?: string;
  },
  now: number = nowSeconds(),
): Promise<string> {
  const username = input.username.trim();
  const role = input.role.trim().toUpperCase();
  if (!USERNAME.test(username)) {
    throw new AccountError(
      "Usernames must be 3 to 64 characters: letters, numbers, dots, dashes or underscores.",
    );
  }
  if (!/^[A-Z_]{2,32}$/.test(role)) {
    throw new AccountError(
      "Roles must be letters and underscores, such as IT_ADMIN.",
    );
  }
  const rule = checkPasswordRules(input.password);
  if (rule) throw new AccountError(rule);

  // Hashing is slow on purpose, so it happens before the transaction.
  const passwordHash = await hashPassword(input.password);
  const userId = randomUUID();

  return withTransaction(async (db) => {
    const taken = await db.get(
      "SELECT 1 FROM users WHERE username = ? COLLATE NOCASE",
      username,
    );
    if (taken) throw new AccountError(`The username ${username} is taken.`);

    await db.run("INSERT OR IGNORE INTO roles (name) VALUES (?)", role);
    const { role_id } = (await db.get<{ role_id: number }>(
      "SELECT role_id FROM roles WHERE name = ?",
      role,
    ))!;

    await db.run(
      `INSERT INTO users
         (user_id, username, password_hash, badge_id, role_id, is_active,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      userId,
      username,
      passwordHash,
      input.badgeId ?? null,
      role_id,
      now,
      now,
    );
    await logAction(db, {
      action: "USER_CREATED",
      targetType: "USER",
      targetId: userId,
      outcome: "SUCCESS",
      details: { username, role },
      now,
    });
    return userId;
  });
}

// Checks a username and password and starts a session. Every attempt is
// logged as LOGIN or LOGIN_FAILED.
export async function login(
  username: string,
  password: string,
  now: number = nowSeconds(),
): Promise<LoginResult> {
  const db = await getDb();
  const user = await db.get<{
    user_id: string;
    username: string;
    password_hash: string;
    is_active: 0 | 1;
    role: string;
  }>(
    `SELECT u.user_id, u.username, u.password_hash, u.is_active,
            r.name AS role
     FROM users u JOIN roles r ON r.role_id = u.role_id
     WHERE u.username = ? COLLATE NOCASE`,
    username.trim(),
  );

  // Check a hash even when the user doesn't exist, so both take as long.
  const passwordMatches = await verifyPassword(
    password,
    user?.password_hash ?? (await getDummyHash()),
  );

  if (!user || !passwordMatches || !user.is_active) {
    const reason = !user
      ? "UNKNOWN_USER"
      : !passwordMatches
        ? "WRONG_PASSWORD"
        : "ACCOUNT_DISABLED";
    await withTransaction((db) =>
      logAction(db, {
        userId: user?.user_id ?? null,
        attemptedUsername: username.trim().slice(0, 64),
        action: "LOGIN_FAILED",
        targetType: "SESSION",
        outcome: "FAILED",
        details: { reason },
        now,
      }),
    );
    return { ok: false, error: LOGIN_FAILED_MESSAGE };
  }

  const token = randomBytes(32).toString("base64url");
  await withTransaction(async (db) => {
    await db.run(
      `INSERT INTO sessions (token_hash, user_id, created_at, last_active_at)
       VALUES (?, ?, ?, ?)`,
      hashToken(token),
      user.user_id,
      now,
      now,
    );
    await logAction(db, {
      userId: user.user_id,
      action: "LOGIN",
      targetType: "SESSION",
      outcome: "SUCCESS",
      now,
    });
  });

  return {
    ok: true,
    token,
    user: {
      userId: user.user_id,
      username: user.username,
      role: user.role,
      signedInAt: now,
      lastActiveAt: now,
    },
  };
}

// Returns the signed-in user for a session token, or null if the token is
// unknown, signed out, locked for inactivity, or its account is disabled.
// Reading the session does not count as user input.
export async function getSessionUser(
  token: string | undefined,
  now: number = nowSeconds(),
): Promise<SessionUser | null> {
  if (!token) return null;
  const db = await getDb();
  const row = await db.get<{
    token_hash: string;
    user_id: string;
    username: string;
    role: string;
    is_active: 0 | 1;
    created_at: number;
    last_active_at: number;
  }>(
    `SELECT s.token_hash, s.user_id, s.created_at, s.last_active_at,
            u.username, u.is_active, r.name AS role
     FROM sessions s
     JOIN users u ON u.user_id = s.user_id
     JOIN roles r ON r.role_id = u.role_id
     WHERE s.token_hash = ? AND s.ended_at IS NULL`,
    hashToken(token),
  );
  if (!row) return null;

  const lockedAt = row.last_active_at + T_HMS_SESSION_SECONDS;
  if (now >= lockedAt || !row.is_active) {
    await endSession(
      row.token_hash,
      row.user_id,
      now >= lockedAt ? "SESSION_LOCKED" : "SESSION_ENDED",
      Math.min(now, lockedAt),
    );
    return null;
  }

  return {
    userId: row.user_id,
    username: row.username,
    role: row.role,
    signedInAt: row.created_at,
    lastActiveAt: row.last_active_at,
  };
}

// Records user input, which keeps the session from locking. idleSeconds
// is how long ago the input happened, so a report sent a little late
// doesn't extend the session. Returns null if the session already ended.
export async function recordActivity(
  token: string | undefined,
  idleSeconds: number,
  now: number = nowSeconds(),
): Promise<SessionUser | null> {
  const user = await getSessionUser(token, now);
  if (!user || !token) return null;

  const idle = Math.min(
    Math.max(0, Math.floor(idleSeconds)),
    T_HMS_SESSION_SECONDS,
  );
  const lastActiveAt = Math.max(user.lastActiveAt, now - idle);
  await withTransaction((db) =>
    db.run(
      `UPDATE sessions SET last_active_at = ?
       WHERE token_hash = ? AND ended_at IS NULL AND last_active_at < ?`,
      lastActiveAt,
      hashToken(token),
      lastActiveAt,
    ),
  );
  return { ...user, lastActiveAt };
}

// Ends the session for this token, if it's still open.
export async function logout(
  token: string | undefined,
  now: number = nowSeconds(),
): Promise<void> {
  if (!token) return;
  const db = await getDb();
  const row = await db.get<{ user_id: string }>(
    "SELECT user_id FROM sessions WHERE token_hash = ? AND ended_at IS NULL",
    hashToken(token),
  );
  if (row) await endSession(hashToken(token), row.user_id, "LOGOUT", now);
}

async function endSession(
  tokenHash: string,
  userId: string,
  action: "LOGOUT" | "SESSION_LOCKED" | "SESSION_ENDED",
  endedAt: number,
): Promise<void> {
  await withTransaction(async (db) => {
    const { changes } = await db.run(
      "UPDATE sessions SET ended_at = ? WHERE token_hash = ? AND ended_at IS NULL",
      endedAt,
      tokenHash,
    );
    // Another request may have ended it first; log it only once.
    if (!changes) return;
    await logAction(db, {
      userId,
      action,
      targetType: "SESSION",
      outcome: "SUCCESS",
      now: endedAt,
    });
  });
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// Adds an entry to the user action log (HMS-FR-019).
export async function logAction(
  db: Database,
  entry: {
    userId?: string | null;
    attemptedUsername?: string;
    // The cabinet the action was about, if any.
    cabinetId?: string;
    action: string;
    targetType: string;
    targetId?: string;
    outcome: "SUCCESS" | "DENIED" | "FAILED";
    details?: object;
    now: number;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO user_action_logs
       (user_id, attempted_username, cabinet_id, action, target_type,
        target_id, occurred_at, outcome, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entry.userId ?? null,
    entry.attemptedUsername ?? null,
    entry.cabinetId ?? null,
    entry.action,
    entry.targetType,
    entry.targetId ?? null,
    entry.now,
    entry.outcome,
    JSON.stringify(entry.details ?? {}),
  );
}

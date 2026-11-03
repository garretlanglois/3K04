/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: User accounts, logins and sessions. Passwords are stored only
 * as hashes (HMS-NFR-014). A session locks after T_HMS_SESSION without user
 * input (HMS-NFR-004). Logins, failed logins, logouts and locked sessions
 * are written to user_action_logs (HMS-FR-019).
 *
 * The browser holds a random session token. Only its SHA-256 hash is
 * stored, so a copy of the database can't be used to sign in either.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { T_HMS_SESSION_SECONDS } from "../../conf/constants";
import { nowSeconds } from "../adc/adcProtocol";
import {
  endSession as endSessionRow,
  findOpenSession,
  findUserByUsername,
  insertSession,
  insertUser,
  logAction,
  touchSession,
  withTransaction,
} from "../db";
import { checkPasswordRules, hashPassword, verifyPassword } from "./password";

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
    // The IT Admin creating it; none from the command line.
    createdBy?: string;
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

  const passwordHash = hashPassword(input.password);
  const userId = randomUUID();

  return withTransaction(async (db) => {
    if (await findUserByUsername(username)) {
      throw new AccountError(`The username ${username} is taken.`);
    }
    await insertUser(db, {
      userId,
      username,
      passwordHash,
      badgeId: input.badgeId ?? null,
      role,
      now,
    });
    await logAction(db, {
      userId: input.createdBy ?? null,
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
  const user = await findUserByUsername(username.trim());

  const passwordMatches =
    !!user && verifyPassword(password, user.password_hash);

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
    await insertSession(db, hashToken(token), user.user_id, now);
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
  const row = await findOpenSession(hashToken(token));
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
    touchSession(db, hashToken(token), lastActiveAt),
  );
  return { ...user, lastActiveAt };
}

// Ends the session for this token, if it's still open.
export async function logout(
  token: string | undefined,
  now: number = nowSeconds(),
): Promise<void> {
  if (!token) return;
  const row = await findOpenSession(hashToken(token));
  if (row) await endSession(row.token_hash, row.user_id, "LOGOUT", now);
}

async function endSession(
  tokenHash: string,
  userId: string,
  action: "LOGOUT" | "SESSION_LOCKED" | "SESSION_ENDED",
  endedAt: number,
): Promise<void> {
  await withTransaction(async (db) => {
    // Another request may have ended it first; log it only once.
    if (!(await endSessionRow(db, tokenHash, endedAt))) return;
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

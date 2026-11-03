/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * GitHub issue: #42 [HMS-NFR-014] Protection of Passwords
 *   https://github.com/garretlanglois/3K04/issues/42
 * Purpose: Verifies HMS-NFR-014: "Passwords for the HMS shall be stored in
 * a hashed format. A copy of the password data shall not result in any
 * usable passwords."
 *
 * Verification from the issue: "Inspecting the HMS database after 20
 * accounts are created shows no plaintext passwords." This test creates 20
 * accounts, then inspects both the users table and the raw database files
 * on disk, as an attacker with a copy of the database would.
 * Uses a temporary database file. Run with: npm test
 */

import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";

const ACCOUNT_COUNT = 20;

// A different password per account, plus two accounts sharing one.
const accounts = Array.from({ length: ACCOUNT_COUNT }, (_, i) => ({
  username: `staff${String(i + 1).padStart(2, "0")}`,
  password:
    i >= 18 ? "Shared-Passphrase-2026" : `Ward${i}-Correct-Horse-${i * 7}`,
  role: ["NURSE", "PHARMACIST", "IT_ADMIN"][i % 3],
}));

let tempDir: string;
let dbFile: string;
let db: Database;
let auth: typeof import("../lib/accounts/auth");
let password: typeof import("../lib/accounts/password");
let closeDb: () => Promise<void>;
const sessionTokens: string[] = [];

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "hms-password-test-"));
  dbFile = path.join(tempDir, "hms-password-test.db");
  // config.ts reads this when the HMS modules are first imported.
  process.env.DB_FILE = dbFile;

  const dbModule = await import("../lib/db");
  auth = await import("../lib/accounts/auth");
  password = await import("../lib/accounts/password");
  closeDb = dbModule.closeDb;
  db = await dbModule.getDb();

  for (const account of accounts) {
    await auth.createUser(account);
  }
  // Sign everyone in too, so session data is on disk for the inspection.
  for (const account of accounts) {
    const result = await auth.login(account.username, account.password);
    if (!result.ok) throw new Error(`Login failed for ${account.username}`);
    sessionTokens.push(result.token);
  }
}, 60_000);

afterAll(async () => {
  await closeDb?.();
  rmSync(tempDir, { recursive: true, force: true });
});

// Every byte SQLite has written: the database file and its write-ahead log.
function databaseBytes(): Buffer {
  const files = [dbFile, `${dbFile}-wal`].filter((file) => existsSync(file));
  return Buffer.concat(files.map((file) => readFileSync(file)));
}

describe("#42 HMS-NFR-014: Protection of Passwords", () => {
  test(`${ACCOUNT_COUNT} accounts were created`, async () => {
    const { count } = (await db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM users",
    ))!;
    expect(count).toBe(ACCOUNT_COUNT);
  });

  test("the users table holds no plaintext passwords, only SHA-256 hashes", async () => {
    const rows = await db.all<{ username: string; password_hash: string }[]>(
      "SELECT username, password_hash FROM users ORDER BY username",
    );

    for (const row of rows) {
      const account = accounts.find((a) => a.username === row.username)!;
      expect(row.password_hash).not.toContain(account.password);
      // 64 hex characters.
      expect(row.password_hash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("a raw copy of the database files contains no password, in any common encoding", () => {
    const bytes = databaseBytes();
    const text = bytes.toString("latin1");
    for (const account of accounts) {
      const forms = [
        account.password,
        Buffer.from(account.password).toString("base64"),
        Buffer.from(account.password).toString("hex"),
      ];
      for (const form of forms) {
        expect(text.includes(form)).toBe(false);
      }
    }
  });

  test("a raw copy of the database files contains no usable session token", () => {
    const text = databaseBytes().toString("latin1");
    for (const token of sessionTokens) {
      expect(text.includes(token)).toBe(false);
    }
  });

  test("the stored hash checks the right password and rejects others", async () => {
    const { password_hash } = (await db.get<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE username = 'staff01'",
    ))!;

    expect(password.verifyPassword(accounts[0].password, password_hash)).toBe(
      true,
    );
    expect(password.verifyPassword(accounts[1].password, password_hash)).toBe(
      false,
    );
    expect(
      password.verifyPassword(`${accounts[0].password} `, password_hash),
    ).toBe(false);
    // The hash itself is not a password.
    expect(password.verifyPassword(password_hash, password_hash)).toBe(false);
  });

  test("passwords shorter than 12 characters are refused", async () => {
    await expect(
      auth.createUser({
        username: "shorty",
        password: "short-pw",
        role: "NURSE",
      }),
    ).rejects.toThrow(auth.AccountError);
    expect(
      await db.get("SELECT 1 FROM users WHERE username = 'shorty'"),
    ).toBeUndefined();
  });
});

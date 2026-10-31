/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Hashes and checks passwords (HMS-NFR-014). Passwords are never
 * stored, only a salted scrypt hash, so a copy of the database gives no
 * usable passwords. scrypt is slow and memory-hard on purpose, which makes
 * guessing passwords from a stolen hash expensive.
 */

import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// scrypt cost settings. They are saved with each hash, so they can be
// raised later without breaking existing passwords.
const COST = 2 ** 15;
const BLOCK_SIZE = 8;
const PARALLELISM = 1;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
// scrypt needs about 128 * COST * BLOCK_SIZE bytes (32 MB here).
const MAX_MEMORY = 64 * 1024 * 1024;

export const MIN_PASSWORD_LENGTH = 12;

// Returns why the password is not acceptable, or null if it is.
export function checkPasswordRules(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Passwords must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.trim() !== password) {
    return "Passwords cannot start or end with a space.";
  }
  return null;
}

// Returns "scrypt$<cost>$<block size>$<parallelism>$<salt>$<hash>", with
// the salt and hash in base64. Each call uses a new random salt, so the
// same password never gives the same hash twice.
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const hash = await deriveKey(password, salt, {
    cost: COST,
    blockSize: BLOCK_SIZE,
    parallelism: PARALLELISM,
    keyLength: KEY_LENGTH,
  });
  return [
    "scrypt",
    COST,
    BLOCK_SIZE,
    PARALLELISM,
    salt.toString("base64"),
    hash.toString("base64"),
  ].join("$");
}

// Checks a password against a stored hash. Takes the same time whether
// the password is right or wrong.
export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;

  const [cost, blockSize, parallelism] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  if (![cost, blockSize, parallelism].every(Number.isSafeInteger)) {
    return false;
  }

  const actual = await deriveKey(password, salt, {
    cost,
    blockSize,
    parallelism,
    keyLength: expected.length,
  });
  return timingSafeEqual(actual, expected);
}

// A real hash of a random password. Checking against it when a username
// doesn't exist makes a failed login take as long as a wrong password, so
// response times don't reveal which usernames exist.
let dummyHash: Promise<string> | undefined;
export function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
  return dummyHash;
}

function deriveKey(
  password: string,
  salt: Buffer,
  options: {
    cost: number;
    blockSize: number;
    parallelism: number;
    keyLength: number;
  },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize("NFKC"),
      salt,
      options.keyLength,
      {
        N: options.cost,
        r: options.blockSize,
        p: options.parallelism,
        maxmem: MAX_MEMORY,
      },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

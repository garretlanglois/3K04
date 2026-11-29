/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Hashes and checks passwords (HMS-NFR-014). Only a SHA-256 hash
 * of each password is stored, never the password itself. This is kept
 * simple on purpose and is not meant to resist password cracking.
 */

import { createHash } from "node:crypto";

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

// Returns the password's SHA-256 hash as 64 hex characters.
export function hashPassword(password: string): string {
  return createHash("sha256").update(password).digest("hex");
}

export function verifyPassword(password: string, stored: string): boolean {
  return hashPassword(password) === stored;
}

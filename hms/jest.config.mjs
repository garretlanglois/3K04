/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Jest configuration. next/jest compiles TypeScript with the
 * Next.js compiler and loads the app's .env files.
 */

import nextJest from "next/jest.js";

const createJestConfig = nextJest({ dir: "./" });

export default createJestConfig({
  // The tests use native modules (zeromq, sqlite3), not a browser.
  testEnvironment: "node",
  testMatch: ["<rootDir>/tests/**/*.test.ts"],
});

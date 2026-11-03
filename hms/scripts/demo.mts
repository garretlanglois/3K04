/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Starts everything for a demo with one command, on any operating
 * system: rebuilds demo.db with fresh dates, then runs the ZeroMQ proxy,
 * the Next.js server and the demo heartbeats together, all on demo.db.
 * Type "drop ADC-ICU-01", "restore ADC-ICU-01" or "fault ADC-ICU-01"
 * into the terminal to drop or restore one ADC's connection, or send an
 * alarm from it. Ctrl+C stops everything.
 *
 * Usage (from the hms folder): npm run demo
 *   --keep  use the existing demo.db instead of rebuilding it
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { concurrently } from "concurrently";

// Every process started below reads the database from DB_FILE.
process.env.DB_FILE = "demo.db";

const keep = process.argv.includes("--keep") && existsSync("demo.db");
if (!keep) {
  // shell: true lets Windows find npm.
  const seed = spawnSync("npm run seed-demo -- --force", {
    stdio: "inherit",
    shell: true,
  });
  if (seed.status !== 0) process.exit(seed.status ?? 1);
}

const { result } = concurrently(
  [
    { command: "npm run proxy", name: "proxy", prefixColor: "cyan" },
    { command: "npm run dev", name: "next", prefixColor: "magenta" },
    // Keeps the Online demo ADCs Online; reads drop/restore/fault commands.
    { command: "npm run demo-heartbeats", name: "adcs", prefixColor: "green" },
  ],
  {
    killOthersOn: ["failure", "success"],
    // Lines typed into this terminal go to the heartbeats.
    handleInput: true,
    defaultInputTarget: "adcs",
  },
);

result.then(
  () => process.exit(0),
  () => process.exit(1),
);

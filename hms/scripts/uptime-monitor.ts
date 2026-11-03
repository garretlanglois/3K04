/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Measures HMS uptime for HMS-NFR-001 (at least 99.9% outside
 * scheduled maintenance, over 14 days). Every 10 seconds it loads the
 * login page, which needs both the web server and the database, and
 * appends the result to a CSV. It prints the uptime so far, leaving out
 * any time inside the scheduled maintenance windows listed in a file.
 *
 * Usage: npm run uptime -- [--url http://localhost:3000/login]
 *          [--log uptime.csv] [--maintenance maintenance.csv]
 * maintenance.csv has one window per line: start,end as ISO dates.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://localhost:3000/login" },
    log: { type: "string", default: "uptime.csv" },
    maintenance: { type: "string", default: "maintenance.csv" },
  },
});

const read = (file: string) =>
  existsSync(file)
    ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
    : [];

async function check(): Promise<void> {
  let up = false;
  try {
    const response = await fetch(values.url, {
      signal: AbortSignal.timeout(5000),
    });
    up = response.ok;
  } catch {
    // Down: no answer in time.
  }
  appendFileSync(values.log, `${new Date().toISOString()},${up ? 1 : 0}\n`);

  // Samples inside a maintenance window don't count either way.
  const windows = read(values.maintenance).map((line) =>
    line.split(",").map((d) => Date.parse(d)),
  );
  const samples = read(values.log)
    .map((line) => line.split(","))
    .filter(
      ([at]) =>
        !windows.some(([s, e]) => Date.parse(at) >= s && Date.parse(at) <= e),
    );
  const upCount = samples.filter(([, ok]) => ok === "1").length;
  console.log(
    `${new Date().toLocaleString()}  ${up ? "up  " : "DOWN"}  uptime ${((100 * upCount) / samples.length).toFixed(3)}% of ${samples.length} checks`,
  );
}

void check();
setInterval(() => void check(), 10_000);

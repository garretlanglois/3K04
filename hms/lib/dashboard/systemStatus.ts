/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Reports the health of the HMS's own connections for the
 * dashboard: the link to the ZeroMQ proxy and the SQLite database.
 * Holds no sockets itself, so pages can read it without loading ZeroMQ.
 */

import path from "node:path";
import { config } from "../../conf/config";
import { pingDb, selectRecentRejections } from "../db";

export type ProxyStatus = {
  state: "CONNECTED" | "DISCONNECTED" | "NOT_STARTED";
  endpoint: string;
  // Unix seconds when the state last changed; null if never started.
  since: number | null;
};

export type DatabaseStatus =
  | { state: "CONNECTED"; file: string; checkedMs: number }
  | { state: "UNAVAILABLE"; file: string; error: string };

// adcLink.ts updates this as the socket connects and disconnects. It lives
// on globalThis because Next.js may load the two modules separately.
const globalForStatus = globalThis as typeof globalThis & {
  hmsProxyStatus?: ProxyStatus;
};

export function setProxyStatus(state: ProxyStatus["state"]): void {
  globalForStatus.hmsProxyStatus = {
    state,
    endpoint: config.zmqProxyEndpoint,
    since: Math.floor(Date.now() / 1000),
  };
}

export function getProxyStatus(): ProxyStatus {
  return (
    globalForStatus.hmsProxyStatus ?? {
      state: "NOT_STARTED",
      endpoint: config.zmqProxyEndpoint,
      since: null,
    }
  );
}

// How long the database check may take before it counts as unavailable.
const DATABASE_CHECK_TIMEOUT_MS = 2000;

// Runs a trivial query to confirm the database answers.
export async function checkDatabase(): Promise<DatabaseStatus> {
  const file = path.basename(config.dbFile);
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pingDb(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("The database did not respond in time.")),
          DATABASE_CHECK_TIMEOUT_MS,
        );
      }),
    ]);
    return {
      state: "CONNECTED",
      file,
      checkedMs: Math.round(performance.now() - started),
    };
  } catch (err) {
    return {
      state: "UNAVAILABLE",
      file,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

// What each NACK code means, in plain words (HMS-NFR-007).
const PLAIN_REASONS: Record<string, string> = {
  MALFORMED: "the message wasn't in the agreed format",
  WRONG_CABINET: "the message named a different cabinet",
};

export type Rejection = { cabinetId: string; reason: string; at: number };

// ADC messages rejected in the last hour, to alert users (HMS-FR-016).
export async function getRecentRejections(
  now: number = Math.floor(Date.now() / 1000),
): Promise<{ count: number; latest: Rejection[] }> {
  const { count, latest } = await selectRecentRejections(now - 3600);
  return {
    count,
    latest: latest.map((row) => {
      const details = JSON.parse(row.details_json);
      return {
        cabinetId: details.cabinet_id,
        reason: PLAIN_REASONS[details.error_code] ?? details.error,
        at: row.occurred_at,
      };
    }),
  };
}

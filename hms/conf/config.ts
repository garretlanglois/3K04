/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: App settings built from validated environment variables, such as
 * the database file path and the ZeroMQ proxy address.
 */

import { env } from "./envSchema";

export const config = {
  dbFile: env.DB_FILE ?? "hms.db",
  // The DEALER side of the proxy (zmq/proxy.mts).
  zmqProxyEndpoint: env.ZMQ_PROXY_ENDPOINT ?? "tcp://localhost:5556",
  // Demo accounts for showing the project (see lib/accounts/demoAccounts.ts).
  demoAccounts: env.HMS_DEMO_ACCOUNTS
    ? env.HMS_DEMO_ACCOUNTS === "true"
    : process.env.NODE_ENV !== "production",
};

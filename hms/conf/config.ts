/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: App settings built from validated environment variables, such as
 * the database file path and the ZeroMQ proxy address.
 */

import { env } from "./envSchema";

export const config = {
  dbFile: env.DB_FILE ?? "hms.db",
  // The DEALER side of the proxy (zmq/proxy.mts).
  zmqProxyEndpoint: env.ZMQ_PROXY_ENDPOINT ?? "tcp://localhost:5556",
  // Carried by every HMS message so ADCs can check it (INT-NFR-001).
  hmsCredential: env.HMS_CREDENTIAL ?? "hms-demo-key",
  // Demo accounts for showing the project (see lib/accounts/demoAccounts.ts).
  demoAccounts: env.HMS_DEMO_ACCOUNTS
    ? env.HMS_DEMO_ACCOUNTS === "true"
    : process.env.NODE_ENV !== "production",
};

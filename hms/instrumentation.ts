/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Runs once at server startup to open the shared HMS database
 * connection, create its tables, create the demo accounts (if turned on),
 * and connect to the ADCs through the ZeroMQ proxy before the app handles
 * any requests.
 */

// Next.js calls register() once when the server starts, and waits for it
// to finish before handling requests.
export async function register() {
  // sqlite3 is a native Node module and cannot load in the Edge runtime.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { getDb } = await import("./lib/db");

  // Opens the shared connection now so the first request doesn't wait.
  // A failure here stops the server from starting.
  await getDb();

  // Test accounts for demonstrating the project, if turned on.
  const { ensureDemoAccounts } = await import("./lib/accounts/demoAccounts");
  await ensureDemoAccounts();

  // Connects to the ZeroMQ proxy to talk to the ADCs.
  const { startAdcLink } = await import("./lib/adc/adcLink");
  startAdcLink();

  // Time-based checks, such as marking silent ADCs Offline.
  const { startTimers } = await import("./lib/timers");
  startTimers();
}

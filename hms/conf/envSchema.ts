/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Defines and validates the environment variables the app reads.
 */

import { z } from "zod";

export const EnvSchema = z.object({
  DB_FILE: z.string().optional(),
  ZMQ_PROXY_ENDPOINT: z.string().optional(),
  // The key the HMS puts on its messages to ADCs (INT-NFR-001).
  HMS_CREDENTIAL: z.string().optional(),
  // "true" or "false": create the demo accounts and show their passwords on
  // the login page. Empty or unset: on in development, off in production.
  HMS_DEMO_ACCOUNTS: z.enum(["true", "false", ""]).optional(),
});

export const env = EnvSchema.parse(process.env);

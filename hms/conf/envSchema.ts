/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Defines and validates the environment variables the app reads.
 */

import { z } from "zod";

export const EnvSchema = z.object({
  DB_FILE: z.string().optional(),
  ZMQ_PROXY_ENDPOINT: z.string().optional(),
});

export const env = EnvSchema.parse(process.env);

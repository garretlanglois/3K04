/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: App settings built from validated environment variables, such as
 * the database file path.
 */

import { env } from "./envSchema";

export const config = {
    dbFile: env.DB_FILE ?? "hms.db",
}
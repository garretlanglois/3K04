import { env } from "./envSchema";

export const config = {
    dbFile: env.DB_FILE ?? "hms.db",
}
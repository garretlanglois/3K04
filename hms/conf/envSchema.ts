import { z } from "zod";

export const EnvSchema = z.object({
    DB_FILE: z.string().optional(),
});

export const env = EnvSchema.parse(process.env);
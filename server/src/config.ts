import "dotenv/config";
import { z } from "zod";

// Check the "settings" once at startup. If something is missing, crash NOW
// with a clear message instead of failing mysteriously later.
const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  PORT: z.coerce.number().default(3000),
  CLIENT_ORIGIN: z
    .string()
    .url()
    .default("http://localhost:5173")
    .transform((u) => new URL(u).origin),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
});

export const env = envSchema.parse(process.env);

import "dotenv/config";
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./server/src/db/schema.ts",
  out: "./server/drizzle", // generated SQL migration files live here
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});

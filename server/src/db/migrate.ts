// Production migration runner: applies any new SQL files from server/drizzle, then exits.
// Why not `drizzle-kit migrate`? drizzle-kit is a dev tool and is NOT in the production image.
// drizzle-orm's own migrator reads the same files and the same bookkeeping table, so the two agree.
// Deliberately standalone: it needs only DATABASE_URL (not JWT_SECRET etc.).
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  await migrate(drizzle(pool), { migrationsFolder: process.env.MIGRATIONS_DIR ?? "server/drizzle" });
  console.log("migrations applied");
} catch (err) {
  console.error("migration failed", err);
  process.exitCode = 1;
} finally {
  await pool.end();
}

// Temporary diagnostic. Safe to delete after use.
import "dotenv/config";
import pg from "pg";

const url = process.env.DATABASE_URL;
console.log("DATABASE_URL loaded?", url ? "yes" : "NO (undefined)");
if (!url) process.exit(1);

// show where we are connecting, without printing the password
const u = new URL(url);
console.log(`Connecting to host=${u.hostname} port=${u.port} db=${u.pathname.slice(1)} user=${u.username}`);

const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
  const who = await client.query("select current_user, current_database(), inet_server_port() as port, version()");
  console.log("Connected:", who.rows[0]);
  const tables = await client.query(
    "select table_schema, table_name from information_schema.tables where table_schema not in ('pg_catalog','information_schema') order by 1,2"
  );
  console.log("Tables found:", tables.rows.length ? tables.rows : "none");
} catch (err) {
  console.log("CONNECTION FAILED:", err.code ?? "", err.message);
} finally {
  await client.end().catch(() => {});
}

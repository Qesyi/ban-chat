import { eq } from "drizzle-orm";
import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { rooms } from "../db/schema.js";

export const GENERAL_ROOM_NAME = "general";

// Accepts the normal database OR a transaction (both have insert/select).
type DbOrTx = PgDatabase<NodePgQueryResultHKT, typeof schema>;

// Safe to call any number of times, even at the same instant from two places:
// "ON CONFLICT DO NOTHING" lets the database settle who creates it.
export async function ensureGeneralRoom(executor: DbOrTx = db): Promise<string> {
  await executor
    .insert(rooms)
    .values({ type: "group", name: GENERAL_ROOM_NAME })
    .onConflictDoNothing({ target: rooms.name });

  const rows = await executor
    .select({ id: rooms.id })
    .from(rooms)
    .where(eq(rooms.name, GENERAL_ROOM_NAME))
    .limit(1);
  const room = rows[0];
  if (!room) throw new Error("The general room is missing");
  return room.id;
}

import type { FastifyInstance } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { roomMembers } from "../db/schema.js";
import type { Registry } from "./registry.js";

// The safety net. "You were removed" notes are fast but best-effort; this is slow but certain.
// It asks the database: "is everyone we're still sending room messages to really on the guest
// list?" and cuts off anyone who isn't. Returns how many connections-pairs it cut off.
export async function sweepMemberships(registry: Registry): Promise<number> {
  const pairs = registry.snapshot();
  if (pairs.length === 0) return 0;

  const roomIds = [...new Set(pairs.map((p) => p.roomId))];
  const userIds = [...new Set(pairs.map((p) => p.userId))];
  const rows = await db
    .select({ roomId: roomMembers.roomId, userId: roomMembers.userId })
    .from(roomMembers)
    .where(
      and(
        inArray(roomMembers.roomId, roomIds),
        inArray(roomMembers.userId, userIds),
        // A chat I deleted from my list must not keep sending me messages either.
        eq(roomMembers.hidden, false),
      ),
    );

  const stillMembers = new Set(rows.map((r) => `${r.roomId}:${r.userId}`));
  let evicted = 0;
  for (const pair of pairs) {
    if (stillMembers.has(`${pair.roomId}:${pair.userId}`)) continue;
    registry.evict(pair.userId, pair.roomId);
    evicted++;
  }
  return evicted;
}

// Runs the sweep on a timer for as long as the app is up.
export function registerMembershipSweep(app: FastifyInstance, registry: Registry, intervalMs: number) {
  let timer: ReturnType<typeof setInterval> | undefined;

  app.addHook("onReady", async () => {
    timer = setInterval(() => {
      sweepMemberships(registry).catch((err) => app.log.error({ err }, "membership sweep failed"));
    }, intervalMs);
    timer.unref(); // never keep the process alive just for this
  });
  app.addHook("onClose", async () => {
    clearInterval(timer);
  });
}

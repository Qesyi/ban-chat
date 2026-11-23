import { Redis } from "ioredis";
import { and, eq, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";
import { userTopic, type RoomBus } from "./bus.js";

type Logger = { warn: (obj: object, msg?: string) => void; error: (obj: object, msg?: string) => void };

// A connection counts as "alive" for this long after its last renewal. The server renews every
// RENEW_MS, so one missed renewal is forgiven; a crashed server's connections expire on their own.
export const PRESENCE_TTL_MS = 60_000;
export const PRESENCE_RENEW_MS = 20_000;

// ELI5: every open tab hangs a little name tag on a board in Redis, with a "good until" time on it.
// While the tab (via our server) keeps renewing the tag, the person is "online". Take the last tag
// down (or let them all expire) and the person is "offline". Counting tags, not tabs, is what lets
// someone close ONE of three tabs without appearing to leave.
//
// The board is a Redis sorted set per person: member = connection id, score = good-until time.
export function createPresence(opts: { redisUrl: string; prefix: string; bus: RoomBus; log: Logger }) {
  const redis = new Redis(opts.redisUrl, { commandTimeout: 3000 });
  redis.on("error", (err) => opts.log.warn({ err }, "presence redis error"));

  const key = (userId: string) => `${opts.prefix}presence:${userId}`;

  // A new connection arrives. Returns true if the person was offline before (so: "came online").
  async function connect(userId: string, connId: string): Promise<boolean> {
    const now = Date.now();
    const k = key(userId);
    const res = await redis
      .multi()
      .zremrangebyscore(k, 0, now) // forget expired tags
      .zcard(k)
      .zadd(k, now + PRESENCE_TTL_MS, connId)
      .pexpire(k, PRESENCE_TTL_MS * 2)
      .exec();
    const before = res?.[1]?.[1];
    return before === 0;
  }

  // Keep this connection's tag fresh.
  async function renew(userId: string, connId: string): Promise<void> {
    const k = key(userId);
    await redis
      .multi()
      .zadd(k, Date.now() + PRESENCE_TTL_MS, connId)
      .pexpire(k, PRESENCE_TTL_MS * 2)
      .exec();
  }

  // A connection left. Returns true if that was the last one (the person is now offline).
  async function disconnect(userId: string, connId: string): Promise<boolean> {
    const now = Date.now();
    const k = key(userId);
    const res = await redis.multi().zrem(k, connId).zremrangebyscore(k, 0, now).zcard(k).exec();
    return res?.[2]?.[1] === 0;
  }

  // Which of these people have at least one live connection right now?
  async function onlineAmong(userIds: string[]): Promise<Set<string>> {
    const online = new Set<string>();
    if (userIds.length === 0) return online;
    const now = Date.now();
    const pipeline = redis.pipeline();
    for (const id of userIds) pipeline.zcount(key(id), now, "+inf");
    const res = await pipeline.exec();
    userIds.forEach((id, i) => {
      const [err, count] = res?.[i] ?? [new Error("no result"), 0];
      if (err) throw err;
      if (Number(count) > 0) online.add(id);
    });
    return online;
  }

  // The people who have a DM with this person: the only ones who get presence news about them.
  // (Groups show typing only: telling everyone in every group about every login would grow with
  // group size.)
  async function dmPartnerIds(userId: string): Promise<string[]> {
    const mine = alias(roomMembers, "mine");
    const theirs = alias(roomMembers, "theirs");
    const rows = await db
      .selectDistinct({ id: theirs.userId })
      .from(mine)
      .innerJoin(rooms, and(eq(rooms.id, mine.roomId), eq(rooms.type, "direct")))
      .innerJoin(theirs, and(eq(theirs.roomId, rooms.id), ne(theirs.userId, userId)))
      .where(eq(mine.userId, userId));
    return rows.map((r) => r.id);
  }

  // Tell this person's DM partners what their status is RIGHT NOW. It re-reads the truth (Redis
  // for online, Postgres for last seen and the privacy switch) instead of trusting an argument,
  // so calling it twice, or in the wrong order, is harmless. Best effort: never throws.
  async function announce(userId: string): Promise<void> {
    try {
      const rows = await db
        .select({ showPresence: users.showPresence, lastSeenAt: users.lastSeenAt })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      const me = rows[0];
      if (!me) return;
      const online = me.showPresence && (await onlineAmong([userId])).has(userId);
      const event = {
        type: "presence",
        userId,
        // Privacy on = everything blank, exactly as if I had never been seen.
        online,
        lastSeen: me.showPresence && !online ? (me.lastSeenAt?.toISOString() ?? null) : null,
      };
      const partners = await dmPartnerIds(userId);
      await Promise.all(partners.map((p) => opts.bus.publish(userTopic(p), event)));
    } catch (err) {
      opts.log.warn({ err }, "failed to announce presence");
    }
  }

  // Called when someone's last connection closed: remember when, then tell their DM partners.
  async function wentOffline(userId: string): Promise<void> {
    try {
      await db.update(users).set({ lastSeenAt: new Date() }).where(eq(users.id, userId));
    } catch (err) {
      opts.log.warn({ err }, "failed to save last seen");
    }
    await announce(userId);
  }

  async function close() {
    await Promise.allSettled([redis.quit()]);
    redis.disconnect();
  }

  return { connect, renew, disconnect, onlineAmong, announce, wentOffline, close };
}

export type Presence = ReturnType<typeof createPresence>;

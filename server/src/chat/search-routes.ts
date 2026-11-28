import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { db } from "../db/client.js";
import { messages, roomMembers, rooms, users } from "../db/schema.js";
import { requireAuth } from "../auth/guard.js";
import { validationError } from "../http-errors.js";
import { visibleTo } from "./service.js";

const searchSchema = z.object({ q: z.string().trim().min(2, "Type at least 2 characters").max(100) });
const MAX_RESULTS = 30;

// A short piece of the message around the first match, so a result shows WHY it matched.
function snippetAround(content: string, q: string): string {
  const at = content.toLowerCase().indexOf(q.toLowerCase());
  const start = Math.max(0, at - 40);
  const end = start + 140;
  return (start > 0 ? "…" : "") + content.slice(start, end) + (end < content.length ? "…" : "");
}

export const searchRoutes: FastifyPluginAsync = async (app) => {
  // Search the messages of every chat I am in. The joins ARE the security: a message is only
  // reachable through MY row in room_members, so other people's rooms can never match.
  app.get(
    "/search",
    // A search scans messages, so it gets its own (per-address) limit.
    { preHandler: requireAuth, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const parsed = searchSchema.safeParse(request.query);
      if (!parsed.success) return reply.status(400).send(validationError(parsed.error.issues));
      const { q } = parsed.data;
      const me = request.user.sub;

      // The user typed words, not a pattern: neutralise LIKE's special characters (\\ % _).
      const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;

      const other = alias(roomMembers, "other_member");
      const otherUser = alias(users, "other_user");
      const rows = await db
        .select({
          messageId: messages.id,
          roomId: messages.roomId,
          roomType: rooms.type,
          roomName: rooms.name,
          otherUsername: otherUser.username,
          userId: messages.userId,
          username: users.username,
          content: messages.content,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .innerJoin(roomMembers, and(eq(roomMembers.roomId, messages.roomId), eq(roomMembers.userId, me)))
        .innerJoin(rooms, eq(rooms.id, messages.roomId))
        .innerJoin(users, eq(users.id, messages.userId))
        .leftJoin(other, and(eq(other.roomId, rooms.id), ne(other.userId, me), eq(rooms.type, "direct")))
        .leftJoin(otherUser, eq(otherUser.id, other.userId))
        .where(
          and(
            eq(roomMembers.hidden, false), // a chat I deleted from my list is not searchable
            isNull(messages.deletedAt), // deleted messages have no text anyway
            gt(messages.id, sql`coalesce(${roomMembers.clearedBeforeId}, 0)`),
            visibleTo(me), // secrets hidden from me are not searchable
            sql`${messages.content} ilike ${pattern} escape '\\'`,
          ),
        )
        .orderBy(desc(messages.id))
        .limit(MAX_RESULTS);

      return {
        results: rows.map(({ content, createdAt, ...r }) => ({
          ...r,
          snippet: snippetAround(content, q),
          createdAt: createdAt.toISOString(),
        })),
      };
    },
  );
};

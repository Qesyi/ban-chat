import type { FastifyPluginAsync } from "fastify";
import { and, eq, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";
import { requireAuth } from "../auth/guard.js";
import { validationError } from "../http-errors.js";
import { peopleQuerySchema } from "./schemas.js";

const MAX_KNOWN = 50; // "people I chat with"
const MAX_FOUND = 20; // search results

export const usersRoutes: FastifyPluginAsync = async (app) => {
  // The "phonebook" for the New chat screen.
  //  - no q : only people I already share a chat with. #general (everybody is in it) does NOT
  //           count, otherwise this would list the whole user table.
  //  - q    : search everyone by username (at most 20 hits, rate limited), so you can still find
  //           a new friend, but nobody can download the full list in one request.
  // Only id, username and about leave here. Never the email.
  app.get(
    "/users",
    { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const parsed = peopleQuerySchema.safeParse(request.query);
      if (!parsed.success) return reply.status(400).send(validationError(parsed.error.issues));
      const { q } = parsed.data;
      const me = request.user.sub;
      const columns = { id: users.id, username: users.username, about: users.about };

      if (q === "") {
        const mine = alias(roomMembers, "my_member");
        const theirs = alias(roomMembers, "their_member");
        const known = await db
          .selectDistinct(columns)
          .from(theirs)
          .innerJoin(mine, and(eq(mine.roomId, theirs.roomId), eq(mine.userId, me)))
          .innerJoin(rooms, eq(rooms.id, theirs.roomId))
          .innerJoin(users, eq(users.id, theirs.userId))
          .where(and(ne(theirs.userId, me), eq(rooms.isSystem, false)))
          .orderBy(users.username)
          .limit(MAX_KNOWN);
        return { users: known };
      }

      // The user typed a name, not a pattern: neutralise LIKE's special characters (\ % _).
      const escaped = q.replace(/[\\%_]/g, "\\$&");
      const found = await db
        .select(columns)
        .from(users)
        .where(and(ne(users.id, me), sql`${users.username} like ${"%" + escaped + "%"} escape '\\'`))
        // Names that START with the text come first.
        .orderBy(sql`(${users.username} like ${escaped + "%"} escape '\\') desc`, users.username)
        .limit(MAX_FOUND);
      return { users: found };
    },
  );
};

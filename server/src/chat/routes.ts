import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { roomMembers, rooms } from "../db/schema.js";
import { requireAuth } from "../auth/guard.js";

export const roomRoutes: FastifyPluginAsync = async (app) => {
  // "Which rooms am I on the guest list for?" The client needs this to know what to join.
  // The WHERE clause is the whole security story: only rooms where YOU are a member.
  app.get("/rooms", { preHandler: requireAuth }, async (request) => {
    const rows = await db
      .select({ id: rooms.id, type: rooms.type, name: rooms.name })
      .from(roomMembers)
      .innerJoin(rooms, eq(rooms.id, roomMembers.roomId))
      .where(eq(roomMembers.userId, request.user.sub))
      .orderBy(rooms.createdAt);
    return { rooms: rows };
  });
};

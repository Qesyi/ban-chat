import type { FastifyBaseLogger, FastifyPluginAsync } from "fastify";
import { and, eq, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import { roomMembers, rooms, users } from "../db/schema.js";
import { requireAuth } from "../auth/guard.js";
import { userTopic, type RoomBus } from "./bus.js";
import { validationError } from "../http-errors.js";
import { GENERAL_ROOM_NAME } from "./general.js";
import {
  addMemberSchema,
  createDmSchema,
  createRoomSchema,
  memberParamsSchema,
  roomParamsSchema,
} from "./schemas.js";

export const roomRoutes: FastifyPluginAsync<{ bus: RoomBus }> = async (app, opts) => {
  // Drop a "you have a new room" note into each person's personal mailbox. BEST EFFORT: the
  // database already holds the truth, so if Redis hiccups the room simply shows up on their next
  // reload or reconnect. It must never turn a successful request into an error.
  const notifyUsers = async (
    log: FastifyBaseLogger,
    userIds: string[],
    event: { type: "room_added" | "room_removed"; roomId: string },
  ) => {
    await Promise.all(
      userIds.map(async (userId) => {
        try {
          await opts.bus.publish(userTopic(userId), event);
        } catch (err) {
          log.warn({ err, event: event.type }, "failed to publish mailbox note");
        }
      }),
    );
  };
  const notifyRoomAdded = (log: FastifyBaseLogger, userIds: string[], roomId: string) =>
    notifyUsers(log, userIds, { type: "room_added", roomId });
  // For "removed" the sweep (see sweep.ts) is the safety net if this note is ever lost.
  const notifyRoomRemoved = (log: FastifyBaseLogger, userIds: string[], roomId: string) =>
    notifyUsers(log, userIds, { type: "room_removed", roomId });

  // The room, but ONLY if `me` is on its guest list (otherwise undefined: "no such room").
  const loadMyRoom = async (roomId: string, me: string) => {
    const rows = await db
      .select({ type: rooms.type, createdBy: rooms.createdBy, isSystem: rooms.isSystem })
      .from(rooms)
      .innerJoin(roomMembers, and(eq(roomMembers.roomId, rooms.id), eq(roomMembers.userId, me)))
      .where(eq(rooms.id, roomId))
      .limit(1);
    return rows[0];
  };

  // "Which rooms am I on the guest list for?" The client needs this to know what to join.
  // The WHERE clause is the whole security story: only rooms where YOU are a member.
  app.get("/rooms", { preHandler: requireAuth }, async (request) => {
    const me = request.user.sub;
    // For a DM, also fetch "the OTHER person" (the other row on the guest list), because a DM
    // has no name of its own: the screen shows who you're talking to. Groups get null.
    const other = alias(roomMembers, "other_member");
    const otherUser = alias(users, "other_user");

    const rows = await db
      .select({
        id: rooms.id,
        type: rooms.type,
        name: rooms.name,
        otherUsername: otherUser.username,
        otherAbout: otherUser.about,
        isSystem: rooms.isSystem,
        // Lets the screen show "Add person" only to the one who may use it. (The server still
        // checks on every request; this is just so we don't show a button that always fails.)
        isCreator: sql<boolean>`coalesce(${rooms.createdBy} = ${me}, false)`,
      })
      .from(roomMembers)
      .innerJoin(rooms, eq(rooms.id, roomMembers.roomId))
      .leftJoin(
        other,
        and(eq(other.roomId, rooms.id), ne(other.userId, me), eq(rooms.type, "direct")),
      )
      .leftJoin(otherUser, eq(otherUser.id, other.userId))
      .where(eq(roomMembers.userId, me))
      .orderBy(rooms.createdAt);
    return { rooms: rows };
  });

  // ---------- CREATE A GROUP ----------
  app.post("/rooms", { preHandler: requireAuth }, async (request, reply) => {
    const parsed = createRoomSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send(validationError(parsed.error.issues));
    const userId = request.user.sub;

    // "general" belongs to the system room. A look-alike would be confusing (and a trick).
    if (parsed.data.name === GENERAL_ROOM_NAME) {
      return reply.status(400).send(
        validationError([{ path: ["name"], message: "That name is reserved" }]),
      );
    }

    // Names are just labels, so duplicates are fine: no "name taken" error to handle.
    // All or nothing: a room can never exist without its creator being on the guest list.
    const room = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(rooms)
        .values({ type: "group", name: parsed.data.name, createdBy: userId })
        .returning({ id: rooms.id, type: rooms.type, name: rooms.name });
      const created = rows[0];
      if (!created) throw new Error("Insert returned no row");
      await tx.insert(roomMembers).values({ roomId: created.id, userId });
      return created;
    });
    await notifyRoomAdded(request.log, [userId], room.id); // your OTHER tabs learn of it too
    return reply.status(201).send({ room });
  });

  // ---------- ADD SOMEONE TO A GROUP (creator only) ----------
  app.post("/rooms/:id/members", { preHandler: requireAuth }, async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const body = addMemberSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send(validationError(body.error.issues));

    const roomId = params.data.id;
    const me = request.user.sub;

    const roomRows = await db
      .select({ type: rooms.type, createdBy: rooms.createdBy })
      .from(rooms)
      .innerJoin(roomMembers, and(eq(roomMembers.roomId, rooms.id), eq(roomMembers.userId, me)))
      .where(eq(rooms.id, roomId))
      .limit(1);
    const room = roomRows[0];

    // "No such room", "a DM" and "a room you're not in" all look the same from outside,
    // so nobody can use this endpoint to discover which rooms exist.
    if (!room || room.type !== "group") {
      return reply.status(404).send({ error: "Room not found" });
    }
    // You ARE a member here, so telling you "creator only" leaks nothing.
    if (room.createdBy !== me) {
      return reply.status(403).send({ error: "Only the room's creator can add members" });
    }

    const targetRows = await db
      .select({ id: users.id, username: users.username })
      .from(users)
      .where(eq(users.username, body.data.username))
      .limit(1);
    const target = targetRows[0];
    if (!target) return reply.status(404).send({ error: "User not found" });

    // Adding someone who is already in is fine, not an error.
    const inserted = await db
      .insert(roomMembers)
      .values({ roomId, userId: target.id })
      .onConflictDoNothing()
      .returning({ userId: roomMembers.userId });

    if (inserted.length > 0) await notifyRoomAdded(request.log, [target.id], roomId);

    return reply.status(inserted.length > 0 ? 201 : 200).send({
      member: { id: target.id, username: target.username },
      added: inserted.length > 0,
    });
  });

  // ---------- START (OR REOPEN) A DIRECT MESSAGE ----------
  app.post("/dms", { preHandler: requireAuth }, async (request, reply) => {
    const body = createDmSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send(validationError(body.error.issues));
    const me = request.user.sub;

    const targetRows = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, body.data.username))
      .limit(1);
    const target = targetRows[0];
    if (!target) return reply.status(404).send({ error: "User not found" });
    if (target.id === me) return reply.status(400).send({ error: "You can't message yourself" });

    // Same key no matter who starts it: sort the two ids. The UNIQUE column then guarantees
    // one DM room per pair, even if both people click "message" at the same instant.
    const dmKey = [me, target.id].sort().join(":");

    const { room, created } = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(rooms)
        .values({ type: "direct", dmKey })
        .onConflictDoNothing({ target: rooms.dmKey })
        .returning({ id: rooms.id });

      let roomId = inserted[0]?.id;
      if (!roomId) {
        // Lost the race, or it already existed: use the existing one.
        const existing = await tx
          .select({ id: rooms.id })
          .from(rooms)
          .where(eq(rooms.dmKey, dmKey))
          .limit(1);
        roomId = existing[0]?.id;
      }
      if (!roomId) throw new Error("DM room is missing");

      await tx
        .insert(roomMembers)
        .values([
          { roomId, userId: me },
          { roomId, userId: target.id },
        ])
        .onConflictDoNothing();

      return { room: { id: roomId, type: "direct" as const, name: null }, created: inserted.length > 0 };
    });

    if (created) await notifyRoomAdded(request.log, [me, target.id], room.id);

    return reply.status(created ? 201 : 200).send({ room });
  });

  // ---------- WHO IS IN THIS GROUP? (members only) ----------
  app.get("/rooms/:id/members", { preHandler: requireAuth }, async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));

    const room = await loadMyRoom(params.data.id, request.user.sub);
    if (!room || room.type !== "group") return reply.status(404).send({ error: "Room not found" });

    const rows = await db
      .select({ id: users.id, username: users.username, about: users.about })
      .from(roomMembers)
      .innerJoin(users, eq(users.id, roomMembers.userId))
      .where(eq(roomMembers.roomId, params.data.id))
      .orderBy(roomMembers.joinedAt);
    return { members: rows.map((m) => ({ ...m, isCreator: m.id === room.createdBy })) };
  });

  // ---------- LEAVE A GROUP, or (creator only) REMOVE SOMEONE ----------
  app.delete("/rooms/:id/members/:userId", { preHandler: requireAuth }, async (request, reply) => {
    const params = memberParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const { id: roomId, userId: target } = params.data;
    const me = request.user.sub;

    // Outsiders, unknown rooms and DMs all look the same: 404.
    const room = await loadMyRoom(roomId, me);
    if (!room || room.type !== "group") return reply.status(404).send({ error: "Room not found" });

    if (room.isSystem) {
      return reply.status(400).send({ error: "Nobody can leave or be removed from this room" });
    }
    if (target === me) {
      // Leaving. The creator can't, for now: the group would have no owner. (They need a way to
      // hand over or delete the group first.)
      if (room.createdBy === me) {
        return reply.status(409).send({ error: "The creator can't leave their own group yet" });
      }
    } else if (room.createdBy !== me) {
      return reply.status(403).send({ error: "Only the room's creator can remove members" });
    }

    const removed = await db
      .delete(roomMembers)
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, target)))
      .returning({ userId: roomMembers.userId });
    if (removed.length === 0) return reply.status(404).send({ error: "That person is not in this room" });

    // The database is changed FIRST (that is the real removal). The note makes it instant, and
    // also tells the person's other tabs if they left.
    await notifyRoomRemoved(request.log, [target], roomId);
    return reply.status(204).send();
  });
};

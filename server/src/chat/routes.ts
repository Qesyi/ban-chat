import type { FastifyBaseLogger, FastifyPluginAsync } from "fastify";
import { and, desc, eq, gt, inArray, ne, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import { messages, roomMembers, rooms, users } from "../db/schema.js";
import { requireAuth } from "../auth/guard.js";
import { roomTopic, userTopic, type RoomBus } from "./bus.js";
import type { Presence } from "./presence.js";
import { validationError } from "../http-errors.js";
import { GENERAL_ROOM_NAME } from "./general.js";
import { LIMITS, type UserLimit } from "./limits.js";
import { visibleTo } from "./service.js";
import {
  addMemberSchema,
  createDmSchema,
  createRoomSchema,
  memberParamsSchema,
  receiptSchema,
  roomParamsSchema,
  setRoleSchema,
  transferSchema,
  updateRoomSchema,
} from "./schemas.js";

// What you are inside ONE group. The owner holds the master key, admins are helpers.
type Role = "owner" | "admin" | "member";

export const roomRoutes: FastifyPluginAsync<{ bus: RoomBus; presence: Presence; userLimit: UserLimit }> = async (app, opts) => {
  // Drop a note into each person's personal mailbox. BEST EFFORT: the database already holds the
  // truth, so if Redis hiccups the change simply shows up on their next reload or reconnect.
  // It must never turn a successful request into an error.
  const notifyUsers = async (
    log: FastifyBaseLogger,
    userIds: string[],
    event: { type: "room_added" | "room_removed" | "room_updated" | "room_hidden" | "room_read"; roomId: string },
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
  // "Something about this room changed (name, description, who is admin...): re-read your list."
  const notifyRoomUpdated = (log: FastifyBaseLogger, userIds: string[], roomId: string) =>
    notifyUsers(log, userIds, { type: "room_updated", roomId });

  // The room, but ONLY if `me` is on its guest list (otherwise undefined: "no such room").
  // Also says what `me` is in there (owner / admin / member).
  const loadMyRoom = async (roomId: string, me: string) => {
    const rows = await db
      .select({
        type: rooms.type,
        ownerId: rooms.ownerId,
        isSystem: rooms.isSystem,
        memberRole: roomMembers.role,
      })
      .from(rooms)
      .innerJoin(roomMembers, and(eq(roomMembers.roomId, rooms.id), eq(roomMembers.userId, me)))
      .where(eq(rooms.id, roomId))
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    const role: Role = row.ownerId === me ? "owner" : row.memberRole === "admin" ? "admin" : "member";
    return { type: row.type, ownerId: row.ownerId, isSystem: row.isSystem, role };
  };

  const memberIds = async (roomId: string) =>
    (await db.select({ userId: roomMembers.userId }).from(roomMembers).where(eq(roomMembers.roomId, roomId))).map(
      (r) => r.userId,
    );

  // "Which rooms am I on the guest list for?" The client needs this to know what to join.
  // The WHERE clause is the whole security story: only rooms where YOU are a member.
  app.get("/rooms", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.listRooms) }, async (request) => {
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
        description: rooms.description,
        otherUsername: otherUser.username,
        otherAbout: otherUser.about,
        otherUserId: otherUser.id,
        // Raw presence facts: used below to build otherOnline / otherLastSeen, then removed.
        otherShowPresence: otherUser.showPresence,
        otherLastSeenAt: otherUser.lastSeenAt,
        // DMs only (null for groups): how far the OTHER person has received / read. These drive
        // the sender's ticks.
        otherDeliveredUpTo: other.lastDeliveredId,
        otherReadUpTo: other.lastReadId,
        isSystem: rooms.isSystem,
        // Groups only: the first few members' usernames (oldest members first), for the avatar
        // collage in the chat list. Never emails, never more than 4, so a huge group stays cheap.
        memberNames: sql<string[]>`case when ${rooms.type} = 'group' and not ${rooms.isSystem} then array(
          select ${users.username} from ${roomMembers} as gm
          inner join ${users} on ${users.id} = gm.user_id
          where gm.room_id = ${rooms.id}
          order by gm.joined_at, ${users.username}
          limit 4
        )::text[] else '{}'::text[] end`,
        // These only decide which buttons the screen shows. (The server still checks on every
        // request; this is just so we don't show a button that always fails.)
        isOwner: sql<boolean>`coalesce(${rooms.ownerId} = ${me}, false)`,
        canManage: sql<boolean>`coalesce(${rooms.ownerId} = ${me} or ${roomMembers.role} = 'admin', false)`,
        // Messages from OTHER people after my bookmark (and after anything I cleared), not deleted.
        // The server counts, so the badge survives a reload and shows on every device.
        unreadCount: sql<number>`(
          select count(*)::int from ${messages}
          where ${messages.roomId} = ${rooms.id}
            and ${messages.id} > greatest(${roomMembers.lastReadId}, coalesce(${roomMembers.clearedBeforeId}, 0))
            and ${messages.userId} <> ${me}
            and ${messages.deletedAt} is null
            and ${visibleTo(me)}
        )`,
      })
      .from(roomMembers)
      .innerJoin(rooms, eq(rooms.id, roomMembers.roomId))
      .leftJoin(
        other,
        and(eq(other.roomId, rooms.id), ne(other.userId, me), eq(rooms.type, "direct")),
      )
      .leftJoin(otherUser, eq(otherUser.id, other.userId))
      // Chats I deleted from my list stay out of it until a new message brings them back.
      .where(and(eq(roomMembers.userId, me), eq(roomMembers.hidden, false)))
      .orderBy(rooms.createdAt);

    // Online / last seen (DMs only). Shown only if BOTH of us allow it (if I hide mine, I don't see
    // theirs either, like WhatsApp). Presence is a nicety: if Redis fails the list still loads,
    // just without it (null = "unknown, show nothing").
    // The newest message I may see in each room, for the one-line preview under a chat's name.
    // (DISTINCT ON keeps the first row per room of the newest-first ordering.)
    const roomIds = rows.map((r) => r.id);
    const lastRows =
      roomIds.length === 0
        ? []
        : await db
            .selectDistinctOn([messages.roomId], {
              roomId: messages.roomId,
              id: messages.id,
              userId: messages.userId,
              username: users.username,
              content: sql<string>`left(${messages.content}, 100)`,
              createdAt: messages.createdAt,
              deletedAt: messages.deletedAt,
            })
            .from(messages)
            .innerJoin(roomMembers, and(eq(roomMembers.roomId, messages.roomId), eq(roomMembers.userId, me)))
            .innerJoin(users, eq(users.id, messages.userId))
            .where(
              and(
                inArray(messages.roomId, roomIds),
                gt(messages.id, sql`coalesce(${roomMembers.clearedBeforeId}, 0)`),
                visibleTo(me), // a secret hidden from me must not show in my chat list
              ),
            )
            .orderBy(messages.roomId, desc(messages.id));
    const lastByRoom = new Map(lastRows.map((m) => [m.roomId, m]));

    const mine = await db.select({ showPresence: users.showPresence }).from(users).where(eq(users.id, me)).limit(1);
    const iShow = mine[0]?.showPresence ?? true;
    let online = new Set<string>();
    let presenceKnown = iShow;
    if (iShow) {
      try {
        online = await opts.presence.onlineAmong(
          rows.flatMap((r) => (r.type === "direct" && r.otherShowPresence && r.otherUserId ? [r.otherUserId] : [])),
        );
      } catch (err) {
        request.log.warn({ err }, "failed to read presence");
        presenceKnown = false;
      }
    }

    return {
      rooms: rows.map(({ otherShowPresence, otherLastSeenAt, ...room }) => {
        const visible = presenceKnown && room.type === "direct" && otherShowPresence === true && room.otherUserId;
        const isOnline = visible && online.has(room.otherUserId ?? "");
        return {
          ...room,
          lastMessage: (() => {
            const m = lastByRoom.get(room.id);
            if (!m) return null;
            return {
              id: m.id,
              userId: m.userId,
              username: m.username,
              content: m.deletedAt ? "" : m.content,
              createdAt: m.createdAt.toISOString(),
              deleted: m.deletedAt !== null,
            };
          })(),
          otherOnline: visible ? isOnline : null,
          otherLastSeen: visible && !isOnline ? (otherLastSeenAt?.toISOString() ?? null) : null,
        };
      }),
    };
  });

  // ---------- CREATE A GROUP ----------
  app.post("/rooms", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.createRoom) }, async (request, reply) => {
    const parsed = createRoomSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send(validationError(parsed.error.issues));
    const userId = request.user.sub;

    // "general" belongs to the system room. A look-alike would be confusing (and a trick).
    if (parsed.data.name === GENERAL_ROOM_NAME) {
      return reply.status(400).send(
        validationError([{ path: ["name"], message: "That name is reserved" }]),
      );
    }

    // The first members: no duplicates, never myself (I am added anyway as the owner).
    const memberIds = [...new Set(parsed.data.memberIds)].filter((id) => id !== userId);
    if (memberIds.length > 0) {
      const found = await db.select({ id: users.id }).from(users).where(inArray(users.id, memberIds));
      if (found.length !== memberIds.length) {
        return reply.status(400).send(
          validationError([{ path: ["memberIds"], message: "Someone on the list does not exist" }]),
        );
      }
    }

    // Names are just labels, so duplicates are fine: no "name taken" error to handle.
    // All or nothing: a room can never exist without its owner being on the guest list, and a
    // half-built group (some members missing) can never happen either.
    const room = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(rooms)
        .values({ type: "group", name: parsed.data.name, ownerId: userId })
        .returning({ id: rooms.id, type: rooms.type, name: rooms.name });
      const created = rows[0];
      if (!created) throw new Error("Insert returned no row");
      await tx
        .insert(roomMembers)
        .values([userId, ...memberIds].map((id) => ({ roomId: created.id, userId: id })));
      return created;
    });
    // Everybody learns of the new room live (my OTHER tabs too).
    await notifyRoomAdded(request.log, [userId, ...memberIds], room.id);
    return reply.status(201).send({ room });
  });

  // ---------- EDIT A GROUP: rename / description (owner or admin) ----------
  app.patch("/rooms/:id", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.adminAction) }, async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const body = updateRoomSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send(validationError(body.error.issues));
    const roomId = params.data.id;

    // "No such room", "a DM" and "a room you're not in" all look the same: 404.
    const room = await loadMyRoom(roomId, request.user.sub);
    if (!room || room.type !== "group") return reply.status(404).send({ error: "Room not found" });
    if (room.isSystem) return reply.status(400).send({ error: "This room can't be edited" });
    if (room.role === "member") {
      return reply.status(403).send({ error: "Only the owner or an admin can edit this group" });
    }
    if (body.data.name === GENERAL_ROOM_NAME) {
      return reply.status(400).send(validationError([{ path: ["name"], message: "That name is reserved" }]));
    }

    const changes: { name?: string; description?: string | null } = {};
    if (body.data.name !== undefined) changes.name = body.data.name;
    // An empty description means "remove it".
    if (body.data.description !== undefined) changes.description = body.data.description || null;

    const rows = await db
      .update(rooms)
      .set(changes)
      .where(eq(rooms.id, roomId))
      .returning({ id: rooms.id, name: rooms.name, description: rooms.description });
    await notifyRoomUpdated(request.log, await memberIds(roomId), roomId);
    return { room: rows[0] };
  });

  // ---------- DELETE A DM FROM MY LIST (for me only) ----------
  // Nothing is deleted for the other person. For me the chat leaves the list, and I only see
  // messages newer than this moment. It comes back when someone writes (see ws/routes.ts) or
  // when I open the person again. Groups are not hidden: you LEAVE them instead.
  app.post("/rooms/:id/hide", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.adminAction) }, async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const roomId = params.data.id;
    const me = request.user.sub;

    const room = await loadMyRoom(roomId, me);
    if (!room) return reply.status(404).send({ error: "Room not found" });
    if (room.type !== "direct") {
      return reply.status(400).send({ error: "Only direct chats can be deleted from your list. Leave the group instead." });
    }

    await db
      .update(roomMembers)
      .set({
        hidden: true,
        clearedBeforeId: sql`coalesce((select max(${messages.id}) from ${messages} where ${messages.roomId} = ${roomId}), 0)`,
      })
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, me)));

    // Cuts my live connections off from the room, and tells my other tabs to drop it.
    await notifyUsers(request.log, [me], { type: "room_hidden", roomId });
    return reply.status(204).send();
  });

  // ---------- "I'VE RECEIVED / READ UP TO HERE" (any member) ----------
  app.post("/rooms/:id/receipts", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.receipts) }, async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const body = receiptSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send(validationError(body.error.issues));
    const roomId = params.data.id;
    const me = request.user.sub;
    const { read, delivered } = body.data;

    const room = await loadMyRoom(roomId, me);
    if (!room) return reply.status(404).send({ error: "Room not found" });

    const before = (
      await db
        .select({ lastReadId: roomMembers.lastReadId, lastDeliveredId: roomMembers.lastDeliveredId })
        .from(roomMembers)
        .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, me)))
        .limit(1)
    )[0];

    // Two safety rules, both inside the SQL:
    //  - greatest(): a marker only ever moves FORWARD (a late, older report can't undo anything);
    //  - least(..., newest message id): a client can't claim to have read messages that don't
    //    exist yet, which would silently mark FUTURE messages as read.
    const newest = sql`coalesce((select max(${messages.id}) from ${messages} where ${messages.roomId} = ${roomId}), 0)`;
    const readTo = read === undefined ? undefined : sql`least(${read}, ${newest})`;
    const deliveredTo = delivered === undefined ? undefined : sql`least(${delivered}, ${newest})`;

    const changes: { lastReadId?: SQL; lastDeliveredId?: SQL } = {};
    if (readTo) changes.lastReadId = sql`greatest(${roomMembers.lastReadId}, ${readTo})`;
    // Whatever I have READ I have also RECEIVED.
    const received = [deliveredTo, readTo].filter((part): part is SQL => part !== undefined);
    changes.lastDeliveredId = sql`greatest(${roomMembers.lastDeliveredId}, ${sql.join(received, sql`, `)})`;

    const after = (
      await db
        .update(roomMembers)
        .set(changes)
        .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, me)))
        .returning({ lastReadId: roomMembers.lastReadId, lastDeliveredId: roomMembers.lastDeliveredId })
    )[0];

    // Reading (not just receiving) clears the badge on my other tabs and devices.
    if (read !== undefined) await notifyUsers(request.log, [me], { type: "room_read", roomId });

    // Ticks exist in DMs only, so only DMs announce receipts (to the room: both people listen).
    // Skipped when nothing moved, so a repeated report is silent.
    const moved =
      after !== undefined &&
      (before === undefined ||
        after.lastReadId !== before.lastReadId ||
        after.lastDeliveredId !== before.lastDeliveredId);
    if (room.type === "direct" && after && moved) {
      try {
        await opts.bus.publish(roomTopic(roomId), {
          type: "receipt",
          roomId,
          userId: me,
          deliveredUpTo: after.lastDeliveredId,
          readUpTo: after.lastReadId,
        });
      } catch (err) {
        request.log.warn({ err }, "failed to publish receipt"); // the markers are saved; ticks catch up on reload
      }
    }
    return reply.status(204).send();
  });

  // ---------- DELETE A GROUP FOR EVERYONE (owner only) ----------
  app.delete("/rooms/:id", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.adminAction) }, async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const roomId = params.data.id;

    const room = await loadMyRoom(roomId, request.user.sub);
    if (!room || room.type !== "group") return reply.status(404).send({ error: "Room not found" });
    if (room.isSystem) return reply.status(400).send({ error: "This room can't be deleted" });
    if (room.role !== "owner") return reply.status(403).send({ error: "Only the owner can delete this group" });

    // Remember who was in it BEFORE the guest list disappears with the room.
    const members = await memberIds(roomId);
    // The database cascades: the guest list and ALL messages go with the room. Permanent.
    await db.delete(rooms).where(eq(rooms.id, roomId));
    // "removed" is exactly what each person's screen should do: forget the room.
    await notifyRoomRemoved(request.log, members, roomId);
    return reply.status(204).send();
  });

  // ---------- ADD SOMEONE TO A GROUP (owner or admin) ----------
  app.post("/rooms/:id/members", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.addMember) }, async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const body = addMemberSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send(validationError(body.error.issues));

    const roomId = params.data.id;
    const room = await loadMyRoom(roomId, request.user.sub);

    // "No such room", "a DM" and "a room you're not in" all look the same from outside,
    // so nobody can use this endpoint to discover which rooms exist.
    if (!room || room.type !== "group") {
      return reply.status(404).send({ error: "Room not found" });
    }
    // You ARE a member here, so telling you "owner or admin only" leaks nothing.
    if (room.role === "member") {
      return reply.status(403).send({ error: "Only the owner or an admin can add members" });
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
  app.post("/dms", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.startDm) }, async (request, reply) => {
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

    const { room, created, revived } = await db.transaction(async (tx) => {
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

      // If I had deleted this chat from my list, opening the person again brings it back.
      const back = await tx
        .update(roomMembers)
        .set({ hidden: false })
        .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, me), eq(roomMembers.hidden, true)))
        .returning({ userId: roomMembers.userId });

      return {
        room: { id: roomId, type: "direct" as const, name: null },
        created: inserted.length > 0,
        revived: back.length > 0,
      };
    });

    if (created) await notifyRoomAdded(request.log, [me, target.id], room.id);
    else if (revived) await notifyRoomAdded(request.log, [me], room.id); // my other tabs too

    return reply.status(created ? 201 : 200).send({ room });
  });

  // ---------- WHO IS IN THIS GROUP? (members only) ----------
  app.get("/rooms/:id/members", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.listRooms) }, async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));

    const room = await loadMyRoom(params.data.id, request.user.sub);
    if (!room || room.type !== "group") return reply.status(404).send({ error: "Room not found" });

    const rows = await db
      .select({ id: users.id, username: users.username, about: users.about, memberRole: roomMembers.role })
      .from(roomMembers)
      .innerJoin(users, eq(users.id, roomMembers.userId))
      .where(eq(roomMembers.roomId, params.data.id))
      .orderBy(roomMembers.joinedAt);
    return {
      members: rows.map((m) => {
        const role: Role = m.id === room.ownerId ? "owner" : m.memberRole;
        return { id: m.id, username: m.username, about: m.about, role, isOwner: role === "owner" };
      }),
    };
  });

  // ---------- MAKE SOMEONE AN ADMIN, OR TAKE IT BACK (owner only) ----------
  app.patch("/rooms/:id/members/:userId", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.adminAction) }, async (request, reply) => {
    const params = memberParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const body = setRoleSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send(validationError(body.error.issues));
    const { id: roomId, userId: target } = params.data;

    const room = await loadMyRoom(roomId, request.user.sub);
    if (!room || room.type !== "group") return reply.status(404).send({ error: "Room not found" });
    if (room.isSystem) return reply.status(400).send({ error: "This room has no admins" });
    if (room.role !== "owner") return reply.status(403).send({ error: "Only the owner can change admins" });
    if (target === room.ownerId) {
      return reply.status(400).send({ error: "The owner's role can't be changed" });
    }

    const updated = await db
      .update(roomMembers)
      .set({ role: body.data.role })
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, target)))
      .returning({ userId: roomMembers.userId });
    if (updated.length === 0) return reply.status(404).send({ error: "That person is not in this room" });

    await notifyRoomUpdated(request.log, await memberIds(roomId), roomId);
    return { member: { id: target, role: body.data.role } };
  });

  // ---------- HAND THE GROUP TO SOMEONE ELSE (owner only) ----------
  app.post("/rooms/:id/transfer", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.adminAction) }, async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const body = transferSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send(validationError(body.error.issues));
    const roomId = params.data.id;
    const me = request.user.sub;
    const newOwner = body.data.userId;

    const room = await loadMyRoom(roomId, me);
    if (!room || room.type !== "group") return reply.status(404).send({ error: "Room not found" });
    if (room.isSystem) return reply.status(400).send({ error: "This room can't be handed over" });
    if (room.role !== "owner") return reply.status(403).send({ error: "Only the owner can hand over this group" });
    if (newOwner === me) return reply.status(400).send({ error: "You already own this group" });

    // All or nothing: the group must never be left with two owners or none.
    const ok = await db.transaction(async (tx) => {
      const target = await tx
        .select({ userId: roomMembers.userId })
        .from(roomMembers)
        .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, newOwner)))
        .limit(1);
      if (target.length === 0) return false;
      await tx.update(rooms).set({ ownerId: newOwner }).where(eq(rooms.id, roomId));
      // The owner is not an "admin" row; the previous owner stays on as an admin.
      await tx
        .update(roomMembers)
        .set({ role: "member" })
        .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, newOwner)));
      await tx
        .update(roomMembers)
        .set({ role: "admin" })
        .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, me)));
      return true;
    });
    if (!ok) return reply.status(404).send({ error: "That person is not in this room" });

    await notifyRoomUpdated(request.log, await memberIds(roomId), roomId);
    return { ownerId: newOwner };
  });

  // ---------- LEAVE A GROUP, or (owner/admin) REMOVE SOMEONE ----------
  app.delete("/rooms/:id/members/:userId", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.adminAction) }, async (request, reply) => {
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
      if (room.role === "owner") {
        // The owner can't just walk out: the group would have no owner.
        const others = await db
          .select({ userId: roomMembers.userId })
          .from(roomMembers)
          .where(and(eq(roomMembers.roomId, roomId), ne(roomMembers.userId, me)))
          .limit(1);
        if (others.length > 0) {
          return reply.status(409).send({ error: "Hand the group to someone else before you leave" });
        }
        // They are the last one in the room: leaving closes it down.
        await db.delete(rooms).where(eq(rooms.id, roomId));
        await notifyRoomRemoved(request.log, [me], roomId);
        return reply.status(204).send();
      }
    } else {
      if (room.role === "member") {
        return reply.status(403).send({ error: "Only the owner or an admin can remove members" });
      }
      const targetRows = await db
        .select({ memberRole: roomMembers.role })
        .from(roomMembers)
        .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, target)))
        .limit(1);
      const targetRow = targetRows[0];
      if (!targetRow) return reply.status(404).send({ error: "That person is not in this room" });
      // Admins are helpers, not bosses: they can only remove regular members.
      if (room.role === "admin" && (target === room.ownerId || targetRow.memberRole === "admin")) {
        return reply.status(403).send({ error: "Admins can only remove regular members" });
      }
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

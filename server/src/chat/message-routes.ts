import type { FastifyPluginAsync } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { messageReactions, messages } from "../db/schema.js";
import { requireAuth } from "../auth/guard.js";
import { validationError } from "../http-errors.js";
import { MAX_MESSAGE_LENGTH } from "../ws/messages.js";
import { roomTopic, type RoomBus } from "./bus.js";
import { LIMITS, type UserLimit } from "./limits.js";
import { REACTION_EMOJIS } from "./reactions.js";
import { getAudience, isMember, loadMessage, olderMessages, resolveMentions, visibleTo, type ChatMessage } from "./service.js";

// How long after sending an author may still edit (like WhatsApp). Deleting has no time limit.
export const EDIT_WINDOW_MS = 15 * 60 * 1000;

const messageParamsSchema = z.object({
  id: z.uuid(),
  messageId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const reactionSchema = z.object({ emoji: z.enum(REACTION_EMOJIS) });
const editSchema = z.object({ content: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH) });

export const messageRoutes: FastifyPluginAsync<{ bus: RoomBus; userLimit: UserLimit }> = async (app, opts) => {
  // Everyone in the room needs to see an edit or a delete, so it goes to the ROOM's topic (not
  // someone's personal mailbox). BEST EFFORT: the database already holds the truth, and anyone
  // who misses the note sees the right text the next time they load the room.
  // A secret message's updates (edit, delete, reaction) go only to its guest list; if we can't
  // find out who that is, nothing is published (the people it is meant for catch up on reload).
  const publishUpdate = async (log: typeof app.log, roomId: string, message: ChatMessage | undefined) => {
    if (!message) return;
    try {
      const audience = await getAudience(message.id);
      await opts.bus.publish(roomTopic(roomId), { type: "message_updated", message, ...(audience ? { audience } : {}) });
    } catch (err) {
      log.warn({ err }, "failed to publish message update");
    }
  };

  // The message, but only if `me` is on the guest list of ITS room (otherwise "no such message").
  const findMessage = async (roomId: string, messageId: number, me: string) => {
    if (!(await isMember(roomId, me))) return undefined;
    const rows = await db
      .select({
        userId: messages.userId,
        content: messages.content,
        createdAt: messages.createdAt,
        deletedAt: messages.deletedAt,
      })
      .from(messages)
      // visibleTo: a message hidden from me is "not found" for me, same as one that doesn't exist.
      .where(and(eq(messages.id, messageId), eq(messages.roomId, roomId), visibleTo(me)))
      .limit(1);
    return rows[0];
  };

  // ---------- OLDER HISTORY ----------
  // "Give me the messages before id N." `limit` defaults to a screenful (50); the client asks for
  // more (up to 1000) only when jumping to an old message, so the list stays gap-free.
  app.get("/rooms/:id/messages", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.readHistory) }, async (request, reply) => {
    const params = z.object({ id: z.uuid() }).safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const query = z
      .object({
        before: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        limit: z.coerce.number().int().min(1).max(1000).default(50),
      })
      .safeParse(request.query);
    if (!query.success) return reply.status(400).send(validationError(query.error.issues));

    // Outsiders get 404, same as everywhere.
    if (!(await isMember(params.data.id, request.user.sub))) {
      return reply.status(404).send({ error: "Room not found" });
    }
    return olderMessages(params.data.id, request.user.sub, query.data.before, query.data.limit);
  });

  // ---------- EDIT MY MESSAGE ----------
  app.patch("/rooms/:id/messages/:messageId", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.editMessage) }, async (request, reply) => {
    const params = messageParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const body = editSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send(validationError(body.error.issues));
    const { id: roomId, messageId } = params.data;
    const me = request.user.sub;

    // Outsiders and unknown messages look the same: 404.
    const message = await findMessage(roomId, messageId, me);
    if (!message) return reply.status(404).send({ error: "Message not found" });
    // You can see this message, so telling you it isn't yours leaks nothing.
    if (message.userId !== me) return reply.status(403).send({ error: "You can only edit your own messages" });
    if (message.deletedAt) return reply.status(409).send({ error: "This message was deleted" });
    if (Date.now() - message.createdAt.getTime() > EDIT_WINDOW_MS) {
      return reply.status(403).send({ error: "Messages can only be edited for 15 minutes after sending" });
    }

    // Saving the same text again changes nothing, so it is not an "edit".
    if (body.data.content === message.content) {
      return { message: await loadMessage(roomId, messageId) };
    }

    // "AND deleted_at IS NULL": if someone deletes it at the same instant, the delete wins.
    const updated = await db
      .update(messages)
      // The @-mentions are worked out again from the NEW text.
      .set({
        content: body.data.content,
        editedAt: new Date(),
        mentions: await resolveMentions(roomId, body.data.content),
      })
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
      .returning({ id: messages.id });
    if (updated.length === 0) return reply.status(409).send({ error: "This message was deleted" });

    const fresh = await loadMessage(roomId, messageId);
    await publishUpdate(request.log, roomId, fresh);
    return { message: fresh };
  });

  // ---------- DELETE MY MESSAGE, FOR EVERYONE ----------
  app.delete("/rooms/:id/messages/:messageId", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.editMessage) }, async (request, reply) => {
    const params = messageParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const { id: roomId, messageId } = params.data;
    const me = request.user.sub;

    const message = await findMessage(roomId, messageId, me);
    if (!message) return reply.status(404).send({ error: "Message not found" });
    if (message.userId !== me) return reply.status(403).send({ error: "You can only delete your own messages" });
    if (message.deletedAt) return reply.status(204).send(); // already gone: nothing to do

    // The text is REALLY removed from the database (not just hidden). The empty row stays so the
    // order of the chat doesn't shift.
    const updated = await db
      .update(messages)
      .set({ content: "", deletedAt: new Date(), mentions: [] })
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
      .returning({ id: messages.id });

    // Nothing is left to react to.
    if (updated.length > 0) await db.delete(messageReactions).where(eq(messageReactions.messageId, messageId));

    if (updated.length > 0) await publishUpdate(request.log, roomId, await loadMessage(roomId, messageId));
    return reply.status(204).send();
  });

  // ---------- REACT TO A MESSAGE (any member; one reaction each, which you can change) ----------
  app.put("/rooms/:id/messages/:messageId/reaction", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.react) }, async (request, reply) => {
    const params = messageParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const body = reactionSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send(validationError(body.error.issues));
    const { id: roomId, messageId } = params.data;
    const me = request.user.sub;

    const message = await findMessage(roomId, messageId, me);
    if (!message) return reply.status(404).send({ error: "Message not found" });
    if (message.deletedAt) return reply.status(409).send({ error: "This message was deleted" });

    // One row per (message, person): a second reaction REPLACES the first.
    await db
      .insert(messageReactions)
      .values({ messageId, userId: me, emoji: body.data.emoji })
      .onConflictDoUpdate({
        target: [messageReactions.messageId, messageReactions.userId],
        set: { emoji: body.data.emoji, createdAt: new Date() },
      });

    const fresh = await loadMessage(roomId, messageId);
    await publishUpdate(request.log, roomId, fresh);
    return { message: fresh };
  });

  // ---------- TAKE MY REACTION BACK ----------
  app.delete("/rooms/:id/messages/:messageId/reaction", { preHandler: requireAuth, ...opts.userLimit(...LIMITS.react) }, async (request, reply) => {
    const params = messageParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send(validationError(params.error.issues));
    const { id: roomId, messageId } = params.data;
    const me = request.user.sub;

    const message = await findMessage(roomId, messageId, me);
    if (!message) return reply.status(404).send({ error: "Message not found" });

    const removed = await db
      .delete(messageReactions)
      .where(and(eq(messageReactions.messageId, messageId), eq(messageReactions.userId, me)))
      .returning({ messageId: messageReactions.messageId });

    const fresh = await loadMessage(roomId, messageId);
    if (removed.length > 0) await publishUpdate(request.log, roomId, fresh);
    return { message: fresh };
  });
};

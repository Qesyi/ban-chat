import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { RawData } from "ws";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";
import { env } from "../config.js";
import { requireAuth } from "../auth/guard.js";
import { roomTopic, userTopic, type RoomBus } from "../chat/bus.js";
import type { Registry } from "../chat/registry.js";
import { PRESENCE_RENEW_MS, type Presence } from "../chat/presence.js";
import {
  findByClientId,
  isMember,
  listMemberIds,
  recentMessages,
  replyTarget,
  resolveAudience,
  saveMessage,
  unhideRoom,
} from "../chat/service.js";
import { clientMessageSchema } from "./messages.js";
import { TokenBucket, type MessageLimit } from "./token-bucket.js";

type WsRoutesOptions = { messageLimit: MessageLimit; registry: Registry; bus: RoomBus; presence: Presence };

// How long a polite "goodbye" may take before we hang up on an abusive client.
const CLOSE_GRACE_MS = 1000;

// At most one "typing" note per room per connection in this time. The browser already waits
// longer; this is the server's own guard so a hacked client can't make every keystroke a broadcast.
const TYPING_MIN_GAP_MS = 2000;

// Browsers ALWAYS say which website opened the connection. Tools like tests or curl
// don't, so a missing Origin is allowed; a WRONG Origin never is.
async function checkOrigin(request: FastifyRequest, reply: FastifyReply) {
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== env.CLIENT_ORIGIN) {
    return reply.status(403).send({ error: "Origin not allowed" });
  }
}

export const wsRoutes: FastifyPluginAsync<WsRoutesOptions> = async (app, opts) => {
  app.get(
    "/ws",
    // These run on the "knock" BEFORE the connection upgrades. Fail here = plain HTTP error.
    { websocket: true, preValidation: [checkOrigin, requireAuth] },
    (socket, request) => {
      // From the verified token, never from anything the client says.
      const userId = request.user.sub;

      const send = (payload: unknown) => socket.send(JSON.stringify(payload));
      const sendError = (code: string, message: string, extra: object = {}) =>
        send({ type: "error", code, message, ...extra });

      // Who is this? (Also catches a valid token for a deleted account.)
      const userPromise = db
        .select({ id: users.id, username: users.username })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
        .then((rows) => rows[0]);

      // Typing notes: when did this connection last send one, per room?
      const lastTyping = new Map<string, number>();

      const handle = async (data: RawData, isBinary: boolean) => {
        if (isBinary) return sendError("bad_message", "Binary messages are not supported");

        let json: unknown;
        try {
          json = JSON.parse(data.toString());
        } catch {
          return sendError("bad_message", "Message must be valid JSON");
        }

        const parsed = clientMessageSchema.safeParse(json);
        if (!parsed.success) {
          return sendError("bad_message", "Invalid message", {
            issues: parsed.error.issues.map((i) => ({
              field: i.path.join("."),
              message: i.message,
            })),
          });
        }

        const user = await userPromise;
        if (!user) return; // the welcome step already closed this connection
        const msg = parsed.data;

        switch (msg.type) {
          case "join": {
            // Same answer for "no such room" and "not on the list": don't reveal which rooms exist.
            if (!(await isMember(msg.roomId, user.id))) {
              return sendError("not_a_member", "You are not a member of this room", {
                roomId: msg.roomId,
              });
            }
            // Start listening FIRST (this waits until Redis confirms), then load history. A message
            // landing in between might arrive twice (live + in history), which clients
            // de-duplicate by id. The other order could MISS a message, which is worse.
            await opts.registry.join(msg.roomId, socket);
            send({ type: "joined", roomId: msg.roomId, history: await recentMessages(msg.roomId, user.id) });
            return;
          }

          case "typing": {
            // Typing is a throwaway hint: it never errors, never saves, and is silently dropped
            // when anything is off (too frequent, not a member).
            const now = Date.now();
            if (now - (lastTyping.get(msg.roomId) ?? 0) < TYPING_MIN_GAP_MS) return;
            lastTyping.set(msg.roomId, now);
            if (!(await isMember(msg.roomId, user.id))) return;
            try {
              // Writing a secret: only the people NOT hidden from it get to see "typing...".
              let audience: string[] | undefined;
              if (msg.hideFrom && msg.hideFrom.length > 0) {
                const hide = new Set(msg.hideFrom);
                audience = (await listMemberIds(msg.roomId)).filter((id) => id === user.id || !hide.has(id));
              }
              await opts.bus.publish(roomTopic(msg.roomId), {
                type: "typing",
                roomId: msg.roomId,
                userId: user.id,
                username: user.username,
                ...(audience ? { audience } : {}),
              });
            } catch (err) {
              request.log.warn({ err }, "failed to publish typing");
            }
            return;
          }

          case "send": {
            // Checked on EVERY send: the guest list can change while you're connected.
            if (!(await isMember(msg.roomId, user.id))) {
              opts.registry.leave(msg.roomId, socket); // stop hearing a room you've been removed from
              return sendError("not_a_member", "You are not a member of this room", {
                roomId: msg.roomId,
                clientId: msg.clientId,
              });
            }

            // A retry of something we already saved (the first answer got lost): don't post it
            // again, just give the sender's screen the saved message. Everyone else already has it.
            if (msg.clientId) {
              const already = await findByClientId(user.id, msg.clientId);
              if (already) return send({ type: "message", message: already, clientId: msg.clientId });
            }

            // A reply must point at a real message in THIS room that you are allowed to see
            // (a hidden message "does not exist" for the people it is hidden from).
            const target = msg.replyTo === undefined ? undefined : await replyTarget(msg.roomId, msg.replyTo, user.id);
            if (msg.replyTo !== undefined && !target) {
              return sendError("bad_reply", "The message you are replying to no longer exists", {
                roomId: msg.roomId,
                clientId: msg.clientId,
              });
            }

            // SECRET message? Work out the guest list (a reply to a secret keeps the same list).
            const audience = await resolveAudience({
              roomId: msg.roomId,
              senderId: user.id,
              hideFrom: msg.hideFrom ?? [],
              replyTo: msg.replyTo !== undefined && target ? { id: msg.replyTo, restricted: target.restricted } : undefined,
            });
            if (!audience.ok) {
              return sendError(audience.code, audience.message, { roomId: msg.roomId, clientId: msg.clientId });
            }

            // SAVE first. Only what is safely stored gets shown to anyone.
            let saved;
            try {
              saved = await saveMessage({
                roomId: msg.roomId,
                userId: user.id,
                username: user.username,
                content: msg.content,
                replyToId: msg.replyTo,
                clientId: msg.clientId,
                audience: audience.audience,
              });
            } catch (err) {
              request.log.error({ err }, "failed to save message");
              return sendError("save_failed", "Your message could not be saved. Please try again.", {
                roomId: msg.roomId,
                clientId: msg.clientId,
              });
            }

            // A chat someone deleted from their list comes back when a new message arrives.
            // Best effort: the message is already safe, so a hiccup here must not fail the send.
            try {
              const revived = await unhideRoom(msg.roomId);
              await Promise.all(
                revived.map((id) => opts.bus.publish(userTopic(id), { type: "room_added", roomId: msg.roomId })),
              );
            } catch (err) {
              request.log.warn({ err }, "failed to bring back deleted chats");
            }

            // ...THEN publish to Redis. Every server (including this one) delivers its own copy
            // to its own users, so there is exactly one delivery path.
            try {
              await opts.bus.publish(roomTopic(msg.roomId), {
                type: "message",
                message: saved,
                clientId: msg.clientId,
                // Secret: the registry delivers it only to these people (and removes this field).
                ...(audience.audience ? { audience: audience.audience.allowedIds } : {}),
              });
            } catch (err) {
              // The message IS saved; people will see it in history next time they join.
              request.log.error({ err }, "failed to publish message");
              sendError(
                "delivery_delayed",
                "Your message was saved, but may take a while to reach everyone.",
              );
            }
            return;
          }
        }
      };

      // Attach listeners FIRST and synchronously, so no early message is missed.
      socket.on("error", (err) => request.log.warn({ err }, "websocket error"));
      // Presence: this connection's "name tag" (see chat/presence.ts).
      const connId = randomUUID();
      let presenceTimer: ReturnType<typeof setInterval> | undefined;
      let hasTag = false; // did we hang a tag for this connection?
      const goOffline = async () => {
        hasTag = false;
        clearInterval(presenceTimer);
        if (await opts.presence.disconnect(userId, connId)) await opts.presence.wentOffline(userId);
      };

      socket.on("close", () => {
        opts.registry.leaveAll(socket);
        clearInterval(presenceTimer);
        if (hasTag) {
          goOffline().catch((err) => request.log.warn({ err }, "failed to clear presence"));
        }
      });

      // Handle this connection's messages ONE AT A TIME, in arrival order. Otherwise two
      // quick "send"s could finish their database writes in the wrong order.
      let queue: Promise<void> = Promise.resolve();

      // Each connection gets its own cup. Checked FIRST, before parsing or any database
      // work, so a flood costs us almost nothing.
      const bucket = new TokenBucket(opts.messageLimit.capacity, opts.messageLimit.refillPerSecond);
      let strikes = 0; // rejected messages in a row

      socket.on("message", (data, isBinary) => {
        if (!bucket.tryTake()) {
          strikes++;
          sendError("rate_limited", "You are sending messages too fast. Please slow down.");
          // Exactly once, when the limit is first reached.
          if (strikes === opts.messageLimit.maxStrikes) {
            // A polite goodbye first, so a well-behaved client learns why...
            socket.close(1008, "Too many messages");
            // ...but a flooder won't cooperate, and ws would otherwise wait 30 seconds for its
            // reply. After a short grace period, cut the line. (No effect if already closed.)
            setTimeout(() => socket.terminate(), CLOSE_GRACE_MS).unref();
          }
          return;
        }
        strikes = 0;

        queue = queue
          .then(() => handle(data, isBinary))
          .catch((err) => {
            request.log.error({ err }, "websocket message handler failed");
            sendError("server_error", "Something went wrong");
          });
      });

      // Say hello.
      void (async () => {
        const user = await userPromise;
        if (!user) return socket.close(1008, "Account not found");
        if (socket.readyState !== socket.OPEN) return; // left already
        // Open this person's personal mailbox BEFORE saying hello, so nothing sent to them
        // after "welcome" can be missed. (If Redis is down, the catch below closes the socket.)
        await opts.registry.listenUser(user.id, socket, request.user.jti);
        // Logged out in the tiny gap before we started listening? Then nobody told this socket.
        const jti = request.user.jti;
        if (jti && (await app.revocations.isRevoked(jti))) return socket.close(1008, "Logged out");
        send({ type: "welcome", user });

        // Hang this connection's name tag. Presence is a nice-to-have: if Redis hiccups here the
        // chat itself must keep working, so failures are logged, not fatal.
        try {
          const cameOnline = await opts.presence.connect(userId, connId);
          hasTag = true;
          presenceTimer = setInterval(() => {
            opts.presence.renew(userId, connId).catch((err) => request.log.warn({ err }, "presence renew failed"));
          }, PRESENCE_RENEW_MS);
          presenceTimer.unref();
          if (socket.readyState !== socket.OPEN) {
            // The connection closed while we were hanging the tag: take it down again.
            await goOffline();
          } else if (cameOnline) {
            await opts.presence.announce(userId);
          }
        } catch (err) {
          request.log.warn({ err }, "failed to register presence");
        }
      })().catch((err) => {
        request.log.error({ err }, "websocket welcome failed");
        socket.close(1011, "Server error");
      });
    },
  );
};

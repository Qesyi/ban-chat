import type { WebSocket } from "ws";
import { roomTopic, userTopic, type RoomBus } from "./bus.js";

const ROOM_PREFIX = roomTopic("");
const USER_PREFIX = userTopic("");

// If this mailbox note says "you were removed from room X" (or "you deleted chat X"), return X.
function removedRoomId(text: string): string | null {
  try {
    const note: unknown = JSON.parse(text);
    if (
      typeof note === "object" &&
      note !== null &&
      "type" in note &&
      (note.type === "room_removed" || note.type === "room_hidden") &&
      "roomId" in note &&
      typeof note.roomId === "string"
    ) {
      return note.roomId;
    }
  } catch {
    // not JSON: nothing to act on
  }
  return null;
}

// A note from Redis as an object (or null if it isn't a JSON object).
function parseNote(text: string): Record<string, unknown> | null {
  try {
    const note: unknown = JSON.parse(text);
    return typeof note === "object" && note !== null && !Array.isArray(note) ? (note as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// One registry PER APP (per server), not one global. That is what lets a test start two apps
// in one process and treat them as two separate servers.
//
// It keeps the "who on THIS server listens to which topic" list (a topic is a room or one
// person's mailbox), and makes sure this server is subscribed to a topic's Redis channel
// exactly while at least one local connection is listening to it.
export function createRegistry(bus: RoomBus) {
  const listeners = new Map<string, Set<WebSocket>>();
  // topic -> the subscription for it (shared by everyone starting to listen at the same time)
  const subscriptions = new Map<string, Promise<void>>();
  // Whose connection is this? (Needed to cut off the right person when they're removed.)
  const socketUser = new WeakMap<WebSocket, string>();
  // Which login ticket (jti) did this connection come in with? (Needed to hang up on logout.)
  const socketJti = new WeakMap<WebSocket, string>();

  function leaveTopic(topic: string, socket: WebSocket) {
    const set = listeners.get(topic);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) {
      listeners.delete(topic);
      subscriptions.delete(topic);
      void bus.unsubscribe(topic); // last one out turns off the radio
    }
  }

  // Redis hands us a copy of every message for topics we're subscribed to. Pass it on as-is...
  bus.onMessage((topic, text) => {
    const sockets = listeners.get(topic);
    if (!sockets) return;

    // SECRET messages (and their updates / typing hints) carry a guest list: "audience". Only
    // those people's connections get it, and the list itself is removed before sending. Anything
    // we can't read or match is dropped: for secrets, a mistake must hide, never leak.
    if (topic.startsWith(ROOM_PREFIX) && text.includes('"audience"')) {
      const note = parseNote(text);
      if (note && Array.isArray(note.audience)) {
        const allowed = new Set(note.audience.filter((id): id is string => typeof id === "string"));
        const { audience: _list, ...publicNote } = note;
        const out = JSON.stringify(publicNote);
        for (const socket of sockets) {
          const who = socketUser.get(socket);
          if (who && allowed.has(who) && socket.readyState === socket.OPEN) socket.send(out);
        }
      }
      return;
    }

    // ...except that "you were removed from a room" is acted on RIGHT HERE, on the server. We
    // don't trust the browser to stop listening: we stop sending it that room's messages.
    if (topic.startsWith(USER_PREFIX)) {
      // "This login ticket was cancelled": hang up on the connections that came in with it
      // (and only those: the same person's other devices stay). Never forwarded to browsers.
      const note = parseNote(text);
      if (note?.type === "session_revoked" && typeof note.jti === "string") {
        for (const socket of [...sockets]) {
          if (socketJti.get(socket) === note.jti) socket.close(1008, "Logged out");
        }
        return;
      }
      const roomId = removedRoomId(text);
      if (roomId) for (const socket of sockets) leaveTopic(roomTopic(roomId), socket);
    }

    for (const socket of sockets) {
      if (socket.readyState === socket.OPEN) socket.send(text);
    }
  });

  // Resolves only once this server is really listening on Redis, so the caller can safely carry
  // on (e.g. load history) without missing anything.
  async function joinTopic(topic: string, socket: WebSocket) {
    // A connection that already closed would never be cleaned up again: don't add it.
    if (socket.readyState !== socket.OPEN) return;

    let set = listeners.get(topic);
    if (!set) listeners.set(topic, (set = new Set()));
    set.add(socket);

    let pending = subscriptions.get(topic);
    if (!pending) {
      pending = bus.subscribe(topic);
      subscriptions.set(topic, pending);
    }

    try {
      await pending;
    } catch (err) {
      // Not really listening: don't pretend. Undo and tell the caller.
      if (subscriptions.get(topic) === pending) subscriptions.delete(topic);
      leaveTopic(topic, socket);
      throw err;
    }
  }

  // Every (person, room) pair currently being listened to on THIS server. The membership
  // sweep checks these against the database.
  function snapshot() {
    const pairs: { userId: string; roomId: string }[] = [];
    for (const [topic, sockets] of listeners) {
      if (!topic.startsWith(ROOM_PREFIX)) continue;
      const roomId = topic.slice(ROOM_PREFIX.length);
      const seen = new Set<string>();
      for (const socket of sockets) {
        const userId = socketUser.get(socket);
        if (userId && !seen.has(userId)) {
          seen.add(userId);
          pairs.push({ userId, roomId });
        }
      }
    }
    return pairs;
  }

  // Cut this person's connections off from this room, and tell them so.
  function evict(userId: string, roomId: string) {
    const topic = roomTopic(roomId);
    for (const socket of [...(listeners.get(topic) ?? [])]) {
      if (socketUser.get(socket) !== userId) continue;
      leaveTopic(topic, socket);
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: "room_removed", roomId }));
    }
  }

  return {
    join: (roomId: string, socket: WebSocket) => joinTopic(roomTopic(roomId), socket),
    leave: (roomId: string, socket: WebSocket) => leaveTopic(roomTopic(roomId), socket),
    // This connection wants its owner's personal notes (e.g. "you were added to a group").
    listenUser: (userId: string, socket: WebSocket, jti?: string) => {
      socketUser.set(socket, userId); // remember whose it is BEFORE anything can await
      if (jti) socketJti.set(socket, jti);
      return joinTopic(userTopic(userId), socket);
    },
    leaveAll(socket: WebSocket) {
      for (const topic of [...listeners.keys()]) leaveTopic(topic, socket);
    },
    snapshot,
    evict,
  };
}

export type Registry = ReturnType<typeof createRegistry>;

import type { WebSocket } from "ws";
import type { RoomBus } from "./bus.js";

// One registry PER APP (per server), not one global. That is what lets a test start two apps
// in one process and treat them as two separate servers.
//
// It keeps the "who on THIS server listens to which room" list, and makes sure this server is
// subscribed to a room's Redis channel exactly while at least one local user is in that room.
export function createRegistry(bus: RoomBus) {
  const rooms = new Map<string, Set<WebSocket>>();
  // roomId -> the subscription for that room (shared by everyone joining it at the same time)
  const subscriptions = new Map<string, Promise<void>>();

  // Redis hands us a copy of every message for rooms we're subscribed to. Pass it on as-is.
  bus.onMessage((roomId, text) => {
    for (const socket of rooms.get(roomId) ?? []) {
      if (socket.readyState === socket.OPEN) socket.send(text);
    }
  });

  function leave(roomId: string, socket: WebSocket) {
    const set = rooms.get(roomId);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) {
      rooms.delete(roomId);
      subscriptions.delete(roomId);
      void bus.unsubscribe(roomId); // last one out turns off the radio
    }
  }

  // Resolves only once this server is really listening on Redis, so the caller can safely load
  // history afterwards without missing anything.
  async function join(roomId: string, socket: WebSocket) {
    let set = rooms.get(roomId);
    if (!set) rooms.set(roomId, (set = new Set()));
    set.add(socket);

    let pending = subscriptions.get(roomId);
    if (!pending) {
      pending = bus.subscribe(roomId);
      subscriptions.set(roomId, pending);
    }

    try {
      await pending;
    } catch (err) {
      // Not really listening: don't pretend. Undo and tell the caller.
      if (subscriptions.get(roomId) === pending) subscriptions.delete(roomId);
      leave(roomId, socket);
      throw err;
    }
  }

  function leaveAll(socket: WebSocket) {
    for (const roomId of [...rooms.keys()]) leave(roomId, socket);
  }

  return { join, leave, leaveAll };
}

export type Registry = ReturnType<typeof createRegistry>;

import type { WebSocket } from "ws";
import { roomTopic, userTopic, type RoomBus } from "./bus.js";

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

  // Redis hands us a copy of every message for topics we're subscribed to. Pass it on as-is.
  bus.onMessage((topic, text) => {
    for (const socket of listeners.get(topic) ?? []) {
      if (socket.readyState === socket.OPEN) socket.send(text);
    }
  });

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

  return {
    join: (roomId: string, socket: WebSocket) => joinTopic(roomTopic(roomId), socket),
    leave: (roomId: string, socket: WebSocket) => leaveTopic(roomTopic(roomId), socket),
    // This connection wants its owner's personal notes (e.g. "you were added to a group").
    listenUser: (userId: string, socket: WebSocket) => joinTopic(userTopic(userId), socket),
    leaveAll(socket: WebSocket) {
      for (const topic of [...listeners.keys()]) leaveTopic(topic, socket);
    },
  };
}

export type Registry = ReturnType<typeof createRegistry>;

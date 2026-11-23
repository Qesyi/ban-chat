import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.ts";
import type { ChatMessage } from "./types.ts";

export type ConnectionStatus = "connecting" | "open" | "reconnecting";

type ServerMessage =
  | { type: "welcome" }
  | { type: "joined"; roomId: string; history: ChatMessage[] }
  | { type: "message"; message: ChatMessage }
  | { type: "message_updated"; message: ChatMessage } // someone edited or deleted a message
  | { type: "room_added"; roomId: string } // a note in our personal mailbox
  | { type: "room_removed"; roomId: string } // ...or the server cutting us off from a room
  | { type: "room_updated"; roomId: string } // a room's name, description or admins changed
  | { type: "room_read"; roomId: string } // I read this room (maybe on another tab or device)
  | { type: "room_hidden"; roomId: string } // I deleted this chat from my list (maybe in another tab)
  | { type: "error"; code: string; message: string };

function parseServerMessage(data: unknown): ServerMessage | null {
  try {
    const parsed: unknown = JSON.parse(String(data));
    if (typeof parsed === "object" && parsed !== null && "type" in parsed) return parsed as ServerMessage;
  } catch {
    // not JSON: ignore
  }
  return null;
}

// Merge by id: the same message may arrive twice (live AND in history), and after a
// reconnect we get fresh history on top of what we already have. Sorted by id = sent order.
function mergeById(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map<number, ChatMessage>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

// Wait 0.5s, 1s, 2s, 4s ... up to 30s between tries, with randomness ("jitter") so that
// if the server restarts, thousands of clients don't all knock at the same instant.
function retryDelay(attempt: number): number {
  const base = Math.min(30_000, 500 * 2 ** attempt);
  return base / 2 + Math.random() * (base / 2);
}

type Options = {
  roomIds: string[]; // every room we're a member of: we listen to ALL of them
  activeRoomId: string | null; // the one on screen (no unread badge for it)
  userId: string;
  onSessionExpired: () => void;
  // We were added to a room (or we just reconnected): re-read the list of our rooms.
  onRoomsChanged: () => void;
};

// ONE connection for the whole app. Like a phone line that stays up while you flip between chats.
export function useChat({ roomIds, activeRoomId, userId, onSessionExpired, onRoomsChanged }: Options) {
  const [messagesByRoom, setMessagesByRoom] = useState<Record<string, ChatMessage[]>>({});
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [notice, setNotice] = useState<string | null>(null);

  const socketRef = useRef<WebSocket | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Rooms we've already asked THIS connection to join (cleared on every new connection).
  const joinedRef = useRef(new Set<string>());
  // Is this tab on screen right now? Messages only count as READ while it is.
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  const visibleRef = useRef(visible);
  // The newest message id we've already reported as read, per room (so we don't repeat ourselves).
  const reportedRef = useRef<Record<string, number>>({});

  // Latest values for code that must not restart the connection when they change.
  const roomIdsRef = useRef(roomIds);
  const activeRef = useRef(activeRoomId);
  const userIdRef = useRef(userId);
  const expiredRef = useRef(onSessionExpired);
  const roomsChangedRef = useRef(onRoomsChanged);
  useEffect(() => {
    activeRef.current = activeRoomId;
    userIdRef.current = userId;
    expiredRef.current = onSessionExpired;
    roomsChangedRef.current = onRoomsChanged;
  });

  // Track whether this tab is on screen. When it comes back, the chat we're looking at is read.
  useEffect(() => {
    const onChange = () => {
      const nowVisible = document.visibilityState === "visible";
      visibleRef.current = nowVisible;
      setVisible(nowVisible);
      const active = activeRef.current;
      if (nowVisible && active) setUnread((prev) => (prev[active] ? { ...prev, [active]: 0 } : prev));
    };
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4000);
  }, []);

  // Ask to join every room we haven't joined yet on this connection.
  const joinPending = useCallback(() => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    for (const roomId of roomIdsRef.current) {
      if (joinedRef.current.has(roomId)) continue;
      joinedRef.current.add(roomId);
      ws.send(JSON.stringify({ type: "join", roomId }));
    }
  }, []);

  // A new room appeared (we created it, or opened a DM): join it on the existing connection.
  const roomKey = roomIds.join(",");
  // Show the newest version of a message (after an edit or delete). Same id, so it replaces the old one.
  const applyMessage = useCallback((m: ChatMessage) => {
    setMessagesByRoom((prev) => ({ ...prev, [m.roomId]: mergeById(prev[m.roomId] ?? [], [m]) }));
  }, []);

  // The server knows the true unread counts (they survive a reload). Use them for every room
  // except the one we're looking at.
  const seedUnread = useCallback((counts: Record<string, number>) => {
    setUnread(() => {
      const next = { ...counts };
      const active = activeRef.current;
      if (active && visibleRef.current) delete next[active];
      return next;
    });
  }, []);

  // Drop everything we hold for a room (used when a room is removed, or I delete a DM from my list).
  const forgetRoom = useCallback((roomId: string) => {
    joinedRef.current.delete(roomId);
    delete reportedRef.current[roomId];
    setMessagesByRoom((prev) => {
      const next = { ...prev };
      delete next[roomId];
      return next;
    });
    setUnread((prev) => {
      const next = { ...prev };
      delete next[roomId];
      return next;
    });
  }, []);

  useEffect(() => {
    roomIdsRef.current = roomIds;
    // Forget rooms we're no longer in, so that if we're added back later we join them again.
    for (const joined of joinedRef.current) if (!roomIds.includes(joined)) joinedRef.current.delete(joined);
    joinPending();
    // roomKey changes exactly when the set of rooms changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomKey, joinPending]);

  useEffect(() => {
    let stopped = false; // true once we deliberately leave (unmount or login expired)
    let attempt = 0;
    let hasOpenedBefore = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      if (stopped) return;

      const scheme = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${scheme}://${location.host}/ws`);
      socketRef.current = ws;
      let opened = false;

      ws.onopen = () => {
        opened = true;
        attempt = 0;
        setStatus("open");
        joinedRef.current.clear(); // a brand-new connection has joined nothing yet
        joinPending();
        // After a RECONNECT we may have missed "you were added" notes while offline: re-read the list.
        if (hasOpenedBefore) roomsChangedRef.current();
        hasOpenedBefore = true;
      };

      ws.onmessage = (event) => {
        const msg = parseServerMessage(event.data);
        if (!msg) return;
        switch (msg.type) {
          case "joined":
            setMessagesByRoom((prev) => ({
              ...prev,
              [msg.roomId]: mergeById(prev[msg.roomId] ?? [], msg.history),
            }));
            break;
          case "message": {
            const m = msg.message;
            setMessagesByRoom((prev) => ({ ...prev, [m.roomId]: mergeById(prev[m.roomId] ?? [], [m]) }));
            // Someone else spoke in a room we're not looking at (or this tab is hidden): add a badge.
            if ((m.roomId !== activeRef.current || !visibleRef.current) && m.userId !== userIdRef.current) {
              setUnread((prev) => ({ ...prev, [m.roomId]: (prev[m.roomId] ?? 0) + 1 }));
            }
            break;
          }
          case "room_read":
            setUnread((prev) => (prev[msg.roomId] ? { ...prev, [msg.roomId]: 0 } : prev));
            break;
          case "message_updated":
            applyMessage(msg.message);
            break;
          case "room_added":
          case "room_updated":
            roomsChangedRef.current();
            break;
          case "room_hidden":
            // I deleted this chat (maybe in another tab): forget it quietly, no warning needed.
            forgetRoom(msg.roomId);
            roomsChangedRef.current();
            break;
          case "room_removed": {
            // The server has already stopped sending us this room. Forget it on our side too.
            forgetRoom(msg.roomId);
            roomsChangedRef.current(); // re-read the list: the room disappears from the sidebar
            showNotice("A group you were in is no longer available.");
            break;
          }
          case "error":
            showNotice(msg.message);
            break;
        }
      };

      ws.onclose = () => {
        if (stopped) return;
        setStatus("reconnecting");
        retryTimer = setTimeout(connect, retryDelay(attempt++));

        // Never even connected? Our login may have expired (the server answers 401 to the
        // handshake, but browsers hide that detail). Ask the server directly.
        if (!opened) {
          api.me().catch((err: unknown) => {
            if (err instanceof ApiError && err.status === 401 && !stopped) {
              stopped = true;
              clearTimeout(retryTimer);
              expiredRef.current();
            }
          });
        }
      };
    };

    connect();

    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      clearTimeout(noticeTimer.current);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [joinPending, showNotice, forgetRoom, applyMessage]);

  // Returns false if the line is down, so the caller can keep the text the user typed.
  const send = useCallback((roomId: string, content: string): boolean => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: "send", roomId, content }));
    return true;
  }, []);

  // "I've looked at this room": clear its badge.
  const markRead = useCallback((roomId: string) => {
    setUnread((prev) => (prev[roomId] ? { ...prev, [roomId]: 0 } : prev));
  }, []);

  // Tell the server how far I've read, whenever I'm looking at a room on a visible tab. A short
  // delay bundles a burst of messages into one report.
  const activeMessages = activeRoomId ? messagesByRoom[activeRoomId] : undefined;
  const latestId = activeMessages && activeMessages.length > 0 ? (activeMessages[activeMessages.length - 1]?.id ?? 0) : 0;
  useEffect(() => {
    if (!activeRoomId || !visible || latestId === 0) return;
    if ((reportedRef.current[activeRoomId] ?? 0) >= latestId) return;
    const timer = setTimeout(() => {
      api
        .sendReceipt(activeRoomId, latestId)
        .then(() => {
          reportedRef.current[activeRoomId] = Math.max(reportedRef.current[activeRoomId] ?? 0, latestId);
        })
        .catch(() => undefined); // not critical: we retry the next time something changes
    }, 300);
    return () => clearTimeout(timer);
  }, [activeRoomId, visible, latestId]);

  return { messagesByRoom, unread, status, notice, send, markRead, forgetRoom, applyMessage, seedUnread };
}

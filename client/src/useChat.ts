import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type Room } from "./api.ts";
import type { ChatMessage } from "./types.ts";

export type ConnectionStatus = "connecting" | "open" | "reconnecting";

// How far the OTHER person in a DM has received / read (message ids). Read implies received.
export type Receipt = { delivered: number; read: number };

// A message I just sent that the server has not confirmed yet ("sending..."), or that failed
// ("Not sent. Retry"). It lives only here, until the server's copy arrives and replaces it.
export type Pending = {
  clientId: string; // the "ticket": retrying with the same one can never post twice
  roomId: string;
  content: string;
  replyTo?: number;
  // Secret message: the people it is hidden from (kept with the name so the pending bubble can say so).
  hideFrom?: { id: string; username: string }[];
  createdAt: string;
  status: "sending" | "failed";
  error?: string;
};

// Is this person online right now? If not, when were they last seen (null = unknown / hidden).
export type Presence = { online: boolean; lastSeen: string | null };

// The server sends this many messages when we join a room. Fewer than that = nothing older exists.
const HISTORY_PAGE = 50;

// How long "X is typing…" stays up after the last sign of typing (the sender repeats every ~3 s).
const TYPING_SHOWN_MS = 5000;
// We send at most one "typing" note per room in this time.
const TYPING_SEND_GAP_MS = 3000;

// No confirmation from the server after this long: show "Not sent. Retry".
const SEND_TIMEOUT_MS = 10_000;
// If the line drops, unconfirmed messages are sent again by themselves after reconnecting, unless
// they are older than this (then the person decides).
const AUTO_RESEND_MAX_AGE_MS = 5 * 60_000;
const LINE_LOST = "Connection lost";

// A random ticket for one send. (crypto.randomUUID only exists on https and localhost.)
function newTicket(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

type ServerMessage =
  | { type: "welcome" }
  | { type: "joined"; roomId: string; history: ChatMessage[] }
  | { type: "message"; message: ChatMessage; clientId?: string } // clientId = my ticket, echoed back
  | { type: "message_updated"; message: ChatMessage } // someone edited or deleted a message
  | { type: "room_added"; roomId: string } // a note in our personal mailbox
  | { type: "room_removed"; roomId: string } // ...or the server cutting us off from a room
  | { type: "room_updated"; roomId: string } // a room's name, description or admins changed
  | { type: "receipt"; roomId: string; userId: string; deliveredUpTo: number; readUpTo: number }
  | { type: "typing"; roomId: string; userId: string; username: string } // someone is typing (throwaway)
  | { type: "presence"; userId: string; online: boolean; lastSeen: string | null } // a DM partner came/went
  | { type: "room_read"; roomId: string } // I read this room (maybe on another tab or device)
  | { type: "room_hidden"; roomId: string } // I deleted this chat from my list (maybe in another tab)
  | { type: "error"; code: string; message: string; clientId?: string };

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
  dmRoomIds: string[]; // the direct chats among them: only those have ticks
  activeRoomId: string | null; // the one on screen (no unread badge for it)
  userId: string;
  onSessionExpired: () => void;
  // We were added to a room (or we just reconnected): re-read the list of our rooms.
  onRoomsChanged: () => void;
};

// ONE connection for the whole app. Like a phone line that stays up while you flip between chats.
export function useChat({ roomIds, dmRoomIds, activeRoomId, userId, onSessionExpired, onRoomsChanged }: Options) {
  const [messagesByRoom, setMessagesByRoom] = useState<Record<string, ChatMessage[]>>({});
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [receipts, setReceipts] = useState<Record<string, Receipt>>({});
  // Who is typing, per room: user id -> username. Never stored anywhere; it expires by itself.
  const [typing, setTyping] = useState<Record<string, Record<string, string>>>({});
  // Online / last seen per person (user id), for the people I have a DM with.
  const [presence, setPresence] = useState<Record<string, Presence>>({});
  // Is there older history on the server that we haven't loaded? (Per room; unknown until we join.)
  const [hasMore, setHasMore] = useState<Record<string, boolean>>({});
  const [loadingOlder, setLoadingOlder] = useState<string | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);

  const socketRef = useRef<WebSocket | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // One expiry timer per (room, person) typing note, and when I last sent my own typing note.
  const typingTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const lastTypingSent = useRef<Record<string, number>>({});
  // Paging bookkeeping (refs, because a loop that loads several pages needs the newest values at once).
  const messagesRef = useRef<Record<string, ChatMessage[]>>({});
  const pendingRef = useRef<Pending[]>([]);
  const sendTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>()); // one "no answer" timer per ticket
  const oldestRef = useRef<Record<string, number>>({}); // oldest message id we have fetched, per room
  const hasMoreRef = useRef<Record<string, boolean>>({});
  const loadingRef = useRef(new Set<string>());
  // Rooms we've already asked THIS connection to join (cleared on every new connection).
  const joinedRef = useRef(new Set<string>());
  // Is this tab on screen right now? Messages only count as READ while it is.
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  const visibleRef = useRef(visible);
  // The newest message id we've already reported as read, per room (so we don't repeat ourselves).
  const reportedRef = useRef<Record<string, number>>({});
  // Same idea for "received" (DMs): the newest message id from the other person we've reported.
  const deliveredRef = useRef<Record<string, number>>({});

  // Latest values for code that must not restart the connection when they change.
  const roomIdsRef = useRef(roomIds);
  const activeRef = useRef(activeRoomId);
  const userIdRef = useRef(userId);
  const expiredRef = useRef(onSessionExpired);
  const roomsChangedRef = useRef(onRoomsChanged);
  useEffect(() => {
    messagesRef.current = messagesByRoom;
    pendingRef.current = pending;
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

  // Show or clear "X is typing" for one person in one room. Showing starts (or restarts) a timer that
  // clears it, so a lost "stopped typing" can never leave it stuck on screen.
  const setTyper = useCallback((roomId: string, typerId: string, username: string | null) => {
    const timerKey = `${roomId}:${typerId}`;
    clearTimeout(typingTimers.current.get(timerKey));
    typingTimers.current.delete(timerKey);
    setTyping((prev) => {
      const room = { ...(prev[roomId] ?? {}) };
      if (username === null) {
        if (!(typerId in room)) return prev;
        delete room[typerId];
      } else {
        room[typerId] = username;
      }
      return { ...prev, [roomId]: room };
    });
    if (username !== null) {
      typingTimers.current.set(
        timerKey,
        setTimeout(() => {
          typingTimers.current.delete(timerKey);
          setTyping((prev) => {
            const room = { ...(prev[roomId] ?? {}) };
            if (!(typerId in room)) return prev;
            delete room[typerId];
            return { ...prev, [roomId]: room };
          });
        }, TYPING_SHOWN_MS),
      );
    }
  }, []);

  // The ticket's message is confirmed (or given up on): stop its "no answer" timer.
  const stopTimer = useCallback((clientId: string) => {
    clearTimeout(sendTimers.current.get(clientId));
    sendTimers.current.delete(clientId);
  }, []);

  const failPending = useCallback(
    (clientId: string, error: string) => {
      stopTimer(clientId);
      setPending((prev) => prev.map((p) => (p.clientId === clientId ? { ...p, status: "failed", error } : p)));
    },
    [stopTimer],
  );

  // Put one pending message on the wire and start waiting for its confirmation. False = line is down.
  const dispatchPending = useCallback(
    (p: Pending): boolean => {
      const ws = socketRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(
        JSON.stringify({
          type: "send",
          roomId: p.roomId,
          content: p.content,
          clientId: p.clientId,
          ...(p.replyTo !== undefined ? { replyTo: p.replyTo } : {}),
          ...(p.hideFrom && p.hideFrom.length > 0 ? { hideFrom: p.hideFrom.map((h) => h.id) } : {}),
        }),
      );
      stopTimer(p.clientId);
      sendTimers.current.set(
        p.clientId,
        setTimeout(() => failPending(p.clientId, "Not delivered"), SEND_TIMEOUT_MS),
      );
      return true;
    },
    [failPending, stopTimer],
  );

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

  // Markers only ever move forward, so keep the larger of what we have and what we're told.
  const mergeReceipt = useCallback((roomId: string, delivered: number, read: number) => {
    setReceipts((prev) => {
      const cur = prev[roomId];
      const next = { delivered: Math.max(cur?.delivered ?? 0, delivered, read), read: Math.max(cur?.read ?? 0, read) };
      if (cur && cur.delivered === next.delivered && cur.read === next.read) return prev;
      return { ...prev, [roomId]: next };
    });
  }, []);

  // The server knows the true unread counts (they survive a reload) and how far the other person
  // in each DM has received / read. Use that for every room except the one we're looking at.
  const seedFromRooms = useCallback(
    (list: Room[]) => {
      setUnread(() => {
        const next: Record<string, number> = {};
        for (const r of list) if (r.unreadCount > 0) next[r.id] = r.unreadCount;
        const active = activeRef.current;
        if (active && visibleRef.current) delete next[active];
        return next;
      });
      // Online / last seen for my DM partners (null from the server = hidden or unknown).
      setPresence((prev) => {
        const next = { ...prev };
        for (const r of list) {
          if (r.type !== "direct" || !r.otherUserId) continue;
          if (r.otherOnline === null) delete next[r.otherUserId];
          else next[r.otherUserId] = { online: r.otherOnline, lastSeen: r.otherLastSeen };
        }
        return next;
      });
      for (const r of list) {
        if (typeof r.otherDeliveredUpTo === "number" && typeof r.otherReadUpTo === "number") {
          mergeReceipt(r.id, r.otherDeliveredUpTo, r.otherReadUpTo);
        }
      }
    },
    [mergeReceipt],
  );

  // Drop everything we hold for a room (used when a room is removed, or I delete a DM from my list).
  const forgetRoom = useCallback((roomId: string) => {
    joinedRef.current.delete(roomId);
    setPending((prev) => prev.filter((p) => p.roomId !== roomId));
    delete reportedRef.current[roomId];
    delete deliveredRef.current[roomId];
    setReceipts((prev) => {
      const next = { ...prev };
      delete next[roomId];
      return next;
    });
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
    delete oldestRef.current[roomId];
    delete hasMoreRef.current[roomId];
    setHasMore((prev) => {
      if (!(roomId in prev)) return prev;
      const next = { ...prev };
      delete next[roomId];
      return next;
    });
    setTyping((prev) => {
      if (!(roomId in prev)) return prev;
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
    const typingTimersMap = typingTimers.current; // same Map for the whole life of the hook
    const sendTimersMap = sendTimers.current;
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
        // Messages that were cut off by the drop: send them again. Safe, because the same ticket
        // can never be saved twice.
        const now = Date.now();
        const again = pendingRef.current.filter(
          (p) => p.status === "failed" && p.error === LINE_LOST && now - Date.parse(p.createdAt) < AUTO_RESEND_MAX_AGE_MS,
        );
        const sent = again.filter((p) => dispatchPending(p)).map((p) => p.clientId);
        if (sent.length > 0) {
          setPending((prev) =>
            prev.map((p) => (sent.includes(p.clientId) ? { ...p, status: "sending", error: undefined } : p)),
          );
        }
      };

      ws.onmessage = (event) => {
        const msg = parseServerMessage(event.data);
        if (!msg) return;
        switch (msg.type) {
          case "joined":
            // Only the FIRST join decides "is there more?" (after a reconnect we may already have loaded older pages).
            if (!(msg.roomId in hasMoreRef.current)) {
              hasMoreRef.current[msg.roomId] = msg.history.length >= HISTORY_PAGE;
              setHasMore((prev) => ({ ...prev, [msg.roomId]: msg.history.length >= HISTORY_PAGE }));
            }
            setMessagesByRoom((prev) => ({
              ...prev,
              [msg.roomId]: mergeById(prev[msg.roomId] ?? [], msg.history),
            }));
            break;
          case "message": {
            const m = msg.message;
            if (msg.clientId) {
              // My own send came back: the real message replaces the "sending..." one.
              stopTimer(msg.clientId);
              setPending((prev) => (prev.some((p) => p.clientId === msg.clientId) ? prev.filter((p) => p.clientId !== msg.clientId) : prev));
            }
            setTyper(m.roomId, m.userId, null); // they sent it: they're no longer "typing"
            setMessagesByRoom((prev) => ({ ...prev, [m.roomId]: mergeById(prev[m.roomId] ?? [], [m]) }));
            // Someone else spoke in a room we're not looking at (or this tab is hidden): add a badge.
            if ((m.roomId !== activeRef.current || !visibleRef.current) && m.userId !== userIdRef.current) {
              setUnread((prev) => ({ ...prev, [m.roomId]: (prev[m.roomId] ?? 0) + 1 }));
            }
            break;
          }
          case "typing":
            // My own typing comes back to me too (the room hears everything): ignore it.
            if (msg.userId !== userIdRef.current) setTyper(msg.roomId, msg.userId, msg.username);
            break;
          case "presence":
            setPresence((prev) => ({ ...prev, [msg.userId]: { online: msg.online, lastSeen: msg.lastSeen } }));
            break;
          case "receipt":
            // My own reports come back to me too (the room hears everything): only the OTHER person's matter.
            if (msg.userId !== userIdRef.current) mergeReceipt(msg.roomId, msg.deliveredUpTo, msg.readUpTo);
            break;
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
            // An error about one of MY sends belongs on that message ("Not sent. Retry"), not in a banner.
            if (msg.clientId && pendingRef.current.some((p) => p.clientId === msg.clientId)) failPending(msg.clientId, msg.message);
            else showNotice(msg.message);
            break;
        }
      };

      ws.onclose = () => {
        if (stopped) return;
        setTyping({}); // we can't hear anyone now: don't leave stale "typing" lines up
        // Sends that never got an answer are in doubt now: mark them (they go out again on reconnect).
        for (const p of pendingRef.current) if (p.status === "sending") stopTimer(p.clientId);
        setPending((prev) => prev.map((p) => (p.status === "sending" ? { ...p, status: "failed", error: LINE_LOST } : p)));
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
      for (const timer of typingTimersMap.values()) clearTimeout(timer);
      typingTimersMap.clear();
      for (const timer of sendTimersMap.values()) clearTimeout(timer);
      sendTimersMap.clear();
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [joinPending, showNotice, forgetRoom, applyMessage, mergeReceipt, setTyper, dispatchPending, failPending, stopTimer]);

  // Returns false if the line is down, so the caller can keep the text the user typed.
  // Otherwise the message shows up at once as "sending..." and is replaced by the real one.
  const send = useCallback(
    (roomId: string, content: string, replyTo?: number, hideFrom?: { id: string; username: string }[]): boolean => {
      const ws = socketRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      const p: Pending = {
        clientId: newTicket(),
        roomId,
        content,
        replyTo,
        hideFrom,
        createdAt: new Date().toISOString(),
        status: "sending",
      };
      setPending((prev) => [...prev, p]);
      return dispatchPending(p);
    },
    [dispatchPending],
  );

  // "Not sent. Retry": same ticket, so if it WAS saved after all, it is not posted twice.
  const retry = useCallback(
    (clientId: string) => {
      const p = pendingRef.current.find((x) => x.clientId === clientId);
      if (!p) return;
      if (!dispatchPending(p)) {
        showNotice("You are offline. Try again when the connection is back.");
        return;
      }
      setPending((prev) => prev.map((x) => (x.clientId === clientId ? { ...x, status: "sending", error: undefined } : x)));
    },
    [dispatchPending, showNotice],
  );

  const discard = useCallback(
    (clientId: string) => {
      stopTimer(clientId);
      setPending((prev) => prev.filter((p) => p.clientId !== clientId));
    },
    [stopTimer],
  );

  // The oldest message id we hold for a room (Infinity = we hold nothing yet).
  const oldestLoaded = useCallback(
    (roomId: string) =>
      Math.min(messagesRef.current[roomId]?.[0]?.id ?? Infinity, oldestRef.current[roomId] ?? Infinity),
    [],
  );

  // Load the page of history before what we already have. Returns false if nothing was loaded.
  const loadOlder = useCallback(
    async (roomId: string, limit?: number): Promise<boolean> => {
      if (loadingRef.current.has(roomId)) return false;
      const before = Math.min(
        messagesRef.current[roomId]?.[0]?.id ?? Infinity,
        oldestRef.current[roomId] ?? Infinity,
      );
      if (!Number.isFinite(before)) return false;
      loadingRef.current.add(roomId);
      setLoadingOlder(roomId);
      try {
        const res = await api.olderMessages(roomId, before, limit);
        const first = res.messages[0];
        if (first) oldestRef.current[roomId] = Math.min(before, first.id);
        hasMoreRef.current[roomId] = res.hasMore;
        setHasMore((prev) => ({ ...prev, [roomId]: res.hasMore }));
        setMessagesByRoom((prev) => ({ ...prev, [roomId]: mergeById(prev[roomId] ?? [], res.messages) }));
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) expiredRef.current();
        else showNotice("Could not load earlier messages.");
        return false;
      } finally {
        loadingRef.current.delete(roomId);
        setLoadingOlder((cur) => (cur === roomId ? null : cur));
      }
    },
    [showNotice],
  );

  // Make sure message N is loaded (for "jump to the original" and search results), by loading older
  // pages until we reach it. Pages are contiguous, so the list never has holes. Returns false if the
  // message can't be found (deleted, before my cleared point, or very far back).
  const ensureLoaded = useCallback(
    async (roomId: string, messageId: number): Promise<boolean> => {
      for (let i = 0; i < 4; i++) {
        if (oldestLoaded(roomId) <= messageId) return true;
        if (hasMoreRef.current[roomId] === false) break;
        if (!(await loadOlder(roomId, 1000))) return false;
      }
      if (oldestLoaded(roomId) <= messageId) return true;
      showNotice("Could not find that message (it may be deleted or too far back).");
      return false;
    },
    [loadOlder, oldestLoaded, showNotice],
  );

  // "I'm typing in this room": tell the others, at most once every few seconds. Best effort.
  // While writing a secret, `hideFrom` keeps the hint away from the hidden people too.
  const sendTyping = useCallback((roomId: string, hideFrom?: string[]) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (now - (lastTypingSent.current[roomId] ?? 0) < TYPING_SEND_GAP_MS) return;
    lastTypingSent.current[roomId] = now;
    ws.send(JSON.stringify({ type: "typing", roomId, ...(hideFrom && hideFrom.length > 0 ? { hideFrom } : {}) }));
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
        .sendReceipt(activeRoomId, { read: latestId })
        .then(() => {
          reportedRef.current[activeRoomId] = Math.max(reportedRef.current[activeRoomId] ?? 0, latestId);
        })
        .catch(() => undefined); // not critical: we retry the next time something changes
    }, 300);
    return () => clearTimeout(timer);
  }, [activeRoomId, visible, latestId]);

  // "My device received it": in DMs, tell the server the newest message from the other person that
  // has arrived here (live, or in the history loaded when we join). That is what turns their ✓ into ✓✓,
  // even if this tab is in the background. It also covers people who were offline and just came back.
  useEffect(() => {
    const timer = setTimeout(() => {
      for (const roomId of dmRoomIds) {
        let newest = 0;
        for (const m of messagesByRoom[roomId] ?? []) if (m.userId !== userId && m.id > newest) newest = m.id;
        if (newest <= (deliveredRef.current[roomId] ?? 0)) continue;
        api
          .sendReceipt(roomId, { delivered: newest })
          .then(() => {
            deliveredRef.current[roomId] = Math.max(deliveredRef.current[roomId] ?? 0, newest);
          })
          .catch(() => undefined); // not critical: we retry the next time something changes
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [messagesByRoom, dmRoomIds, userId]);

  return {
    messagesByRoom,
    unread,
    receipts,
    typing,
    presence,
    hasMore,
    loadingOlder,
    loadOlder,
    ensureLoaded,
    status,
    notice,
    pending,
    send,
    retry,
    discard,
    sendTyping,
    markRead,
    forgetRoom,
    applyMessage,
    seedFromRooms,
  };
}

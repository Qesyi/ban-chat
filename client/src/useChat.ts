import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.ts";
import type { ChatMessage } from "./types.ts";

export type ConnectionStatus = "connecting" | "open" | "reconnecting";

type ServerMessage =
  | { type: "welcome" }
  | { type: "joined"; roomId: string; history: ChatMessage[] }
  | { type: "message"; message: ChatMessage }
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

export function useChat(roomId: string, onSessionExpired: () => void) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [notice, setNotice] = useState<string | null>(null);

  const socketRef = useRef<WebSocket | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Always call the LATEST version of the callback, without restarting the connection.
  const expiredRef = useRef(onSessionExpired);
  useEffect(() => {
    expiredRef.current = onSessionExpired;
  });

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4000);
  }, []);

  useEffect(() => {
    let stopped = false; // true once we deliberately leave (unmount or login expired)
    let attempt = 0;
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
        ws.send(JSON.stringify({ type: "join", roomId }));
      };

      ws.onmessage = (event) => {
        const msg = parseServerMessage(event.data);
        if (!msg) return;
        switch (msg.type) {
          case "joined":
            setMessages((prev) => mergeById(prev, msg.history));
            break;
          case "message":
            setMessages((prev) => mergeById(prev, [msg.message]));
            break;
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
  }, [roomId, showNotice]);

  // Returns false if the line is down, so the caller can keep the text the user typed.
  const send = useCallback(
    (content: string): boolean => {
      const ws = socketRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify({ type: "send", roomId, content }));
      return true;
    },
    [roomId],
  );

  return { messages, status, notice, send };
}

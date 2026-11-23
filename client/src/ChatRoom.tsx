import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Room, User } from "./api.ts";
import { useChat } from "./useChat.ts";

const MAX_LENGTH = 2000; // same limit as the server

function formatTime(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export default function ChatRoom({
  room,
  user,
  onSessionExpired,
}: {
  room: Room;
  user: User;
  onSessionExpired: () => void;
}) {
  const { messages, status, notice, send } = useChat(room.id, onSessionExpired);
  const [draft, setDraft] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);

  // Keep the newest message in view.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    if (send(text)) setDraft(""); // if the line is down, keep what they typed
  };

  const online = status === "open";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-2 text-sm dark:border-zinc-800">
        <span className="font-medium text-zinc-900 dark:text-zinc-100">#{room.name ?? "chat"}</span>
        <span className={online ? "text-emerald-600" : "text-amber-600"}>
          {online ? "● Connected" : "● Reconnecting…"}
        </span>
      </div>

      <div className="flex-1 space-y-2 overflow-y-auto p-4">
        {messages.length === 0 && (
          <p className="text-center text-sm text-zinc-500">No messages yet. Say hello!</p>
        )}
        {messages.map((m) => {
          const mine = m.userId === user.id;
          return (
            <div key={m.id} className={mine ? "flex justify-end" : "flex justify-start"}>
              <div
                className={
                  "max-w-[75%] rounded-2xl px-3 py-2 " +
                  (mine
                    ? "bg-violet-600 text-white"
                    : "bg-zinc-200 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100")
                }
              >
                {!mine && <p className="text-xs font-semibold opacity-70">{m.username}</p>}
                <p className="break-words whitespace-pre-wrap">{m.content}</p>
                <p className="mt-0.5 text-right text-[10px] opacity-60">{formatTime(m.createdAt)}</p>
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {notice && (
        <div role="status" className="mx-4 mb-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          {notice}
        </div>
      )}

      <form onSubmit={submit} className="flex gap-2 border-t border-zinc-200 p-3 dark:border-zinc-800">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={MAX_LENGTH}
          placeholder={online ? "Type a message" : "Reconnecting…"}
          className="flex-1 rounded-full border border-zinc-300 bg-white px-4 py-2 text-zinc-900 outline-none focus:border-violet-500 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
        />
        <button
          type="submit"
          disabled={!online || !draft.trim()}
          className="rounded-full bg-violet-600 px-5 py-2 font-medium text-white hover:bg-violet-500 disabled:opacity-50"
        >
          Send
        </button>
      </form>
    </div>
  );
}

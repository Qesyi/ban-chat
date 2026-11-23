import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { errorText } from "./api.ts";
import type { ChatMessage } from "./types.ts";

const MAX_LENGTH = 2000; // same limit as the server
// Same rule as the server (which is the one that really enforces it): editing closes after 15 min.
const EDIT_WINDOW_MS = 15 * 60 * 1000;

function formatTime(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// ✓ sent, ✓✓ received, blue ✓✓ read.
export type Tick = "sent" | "delivered" | "read";

const action = "text-[11px] underline-offset-2 opacity-70 hover:underline hover:opacity-100 disabled:opacity-40";

export default function MessageBubble({
  message,
  mine,
  tick,
  showName,
  onEdit,
  onDelete,
}: {
  message: ChatMessage;
  mine: boolean;
  tick: Tick | null;
  showName: boolean;
  onEdit: (content: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const deleted = message.deletedAt !== null;

  // Is the 15-minute edit window still open? Worked out once when the bubble first appears, then a
  // timer closes it at the right moment (the clock is not read while drawing the screen).
  const [windowOpen, setWindowOpen] = useState(
    () => Date.now() - new Date(message.createdAt).getTime() < EDIT_WINDOW_MS,
  );
  useEffect(() => {
    const left = new Date(message.createdAt).getTime() + EDIT_WINDOW_MS - Date.now();
    const timer = setTimeout(() => setWindowOpen(false), Math.max(0, left));
    return () => clearTimeout(timer);
  }, [message.createdAt]);
  const canEdit = mine && !deleted && windowOpen;

  // Run an action; on success `done` closes the little form, on failure we show the server's reason.
  const run = async (action: () => Promise<void>, done: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      done();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    if (text === message.content) {
      setEditing(false);
      return;
    }
    void run(() => onEdit(text), () => setEditing(false));
  };

  return (
    <div className={mine ? "flex justify-end" : "flex justify-start"}>
      <div
        className={
          "max-w-[75%] rounded-2xl px-3 py-2 " +
          (mine ? "bg-violet-600 text-white" : "bg-zinc-200 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100")
        }
      >
        {showName && <p className="text-xs font-semibold opacity-70">{message.username}</p>}

        {deleted ? (
          <p className="italic opacity-70">This message was deleted</p>
        ) : editing ? (
          <form onSubmit={saveEdit} className="space-y-1">
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={MAX_LENGTH}
              aria-label="Edit message"
              className="w-full rounded-lg bg-white px-2 py-1 text-zinc-900 outline-none"
            />
            <div className="flex items-center gap-3">
              <button type="submit" disabled={busy || !draft.trim()} className={action}>
                Save
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                  setDraft(message.content);
                  setError(null);
                }}
                className={action}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <p className="break-words whitespace-pre-wrap">{message.content}</p>
        )}

        {error && (
          <p role="alert" className="mt-1 text-xs font-medium text-red-200 dark:text-red-300">
            {error}
          </p>
        )}

        <div className="mt-0.5 flex items-center justify-end gap-2 text-[10px]">
          {mine && !deleted && !editing && !confirmDelete && (
            <>
              {canEdit && (
                <button
                  onClick={() => {
                    setDraft(message.content);
                    setEditing(true);
                  }}
                  className={action}
                >
                  Edit
                </button>
              )}
              <button onClick={() => setConfirmDelete(true)} className={action}>
                Delete
              </button>
            </>
          )}
          {confirmDelete && (
            <>
              <button
                onClick={() => void run(onDelete, () => setConfirmDelete(false))}
                disabled={busy}
                className={action + " font-semibold"}
              >
                Delete for everyone?
              </button>
              <button onClick={() => setConfirmDelete(false)} className={action}>
                Cancel
              </button>
            </>
          )}
          {message.editedAt && !deleted && <span className="opacity-60">edited</span>}
          <span className="opacity-60">{formatTime(message.createdAt)}</span>
          {tick && (
            <span
              aria-label={tick === "sent" ? "Sent" : tick === "delivered" ? "Delivered" : "Read"}
              className={tick === "read" ? "font-bold text-sky-300" : "opacity-60"}
            >
              {tick === "sent" ? "✓" : "✓✓"}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

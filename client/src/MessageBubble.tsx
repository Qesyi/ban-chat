import { Fragment, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { errorText } from "./api.ts";
import { REACTION_EMOJIS } from "./reactions.ts";
import type { ChatMessage } from "./types.ts";

const MAX_LENGTH = 2000; // same limit as the server
// Same rule as the server (which is the one that really enforces it): editing closes after 15 min.
const EDIT_WINDOW_MS = 15 * 60 * 1000;

// ✓ sent, ✓✓ received, blue ✓✓ read.
export type Tick = "sent" | "delivered" | "read";

// What a reply points at, ready to show.
export type Quote = { id: number; username: string; text: string; deleted: boolean };

function formatTime(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// Show the text, with real @-mentions highlighted (yours stronger). Only names the server confirmed
// as members count, so a random "@word" stays plain text. React escapes everything, so this is safe.
function renderContent(content: string, mentions: string[], myUsername: string) {
  return content.split(/(?<![a-z0-9_])(@[a-z0-9_]{3,32})/gi).map((part, i) => {
    const name = part.startsWith("@") ? part.slice(1).toLowerCase() : null;
    if (name === null || !mentions.includes(name)) return <Fragment key={i}>{part}</Fragment>;
    return (
      <span
        key={i}
        className={name === myUsername ? "rounded bg-amber-300/50 px-0.5 font-semibold" : "font-semibold underline"}
      >
        {part}
      </span>
    );
  });
}

const action = "text-[11px] underline-offset-2 opacity-70 hover:underline hover:opacity-100 disabled:opacity-40";

export default function MessageBubble({
  message,
  mine,
  tick,
  showName,
  meId,
  myUsername,
  quote,
  onJump,
  onReply,
  onReact,
  onEdit,
  onDelete,
}: {
  message: ChatMessage;
  mine: boolean;
  tick: Tick | null;
  showName: boolean;
  meId: string;
  myUsername: string;
  quote: Quote | null;
  onJump: (messageId: number) => void;
  onReply: () => void;
  onReact: (emoji: string | null) => Promise<void>;
  onEdit: (content: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showTray, setShowTray] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const deleted = message.deletedAt !== null;
  const myReaction = message.reactions.find((r) => r.users.includes(meId))?.emoji ?? null;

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
  const run = async (task: () => Promise<void>, done: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await task();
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

  // Clicking your own reaction takes it back; any other emoji sets (or replaces) it.
  const pickEmoji = (emoji: string) =>
    void run(() => onReact(emoji === myReaction ? null : emoji), () => setShowTray(false));

  return (
    <div className={mine ? "flex justify-end" : "flex justify-start"}>
      <div
        id={`msg-${message.id}`}
        className={
          "max-w-[75%] rounded-2xl px-3 py-2 transition-shadow " +
          (mine ? "bg-violet-600 text-white" : "bg-zinc-200 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100")
        }
      >
        {showName && <p className="text-xs font-semibold opacity-70">{message.username}</p>}

        {quote && (
          <button
            onClick={() => onJump(quote.id)}
            className="mb-1 block w-full rounded-lg border-l-4 border-current bg-black/10 px-2 py-1 text-left text-xs dark:bg-white/10"
          >
            <span className="block truncate font-semibold opacity-80">@{quote.username}</span>
            <span className={"block truncate opacity-70 " + (quote.deleted ? "italic" : "")}>
              {quote.deleted ? "This message was deleted" : quote.text}
            </span>
          </button>
        )}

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
          <p className="break-words whitespace-pre-wrap">{renderContent(message.content, message.mentions, myUsername)}</p>
        )}

        {message.reactions.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {message.reactions.map((r) => (
              <button
                key={r.emoji}
                onClick={() => pickEmoji(r.emoji)}
                disabled={busy}
                aria-label={`${r.emoji} ${r.users.length}`}
                className={
                  "rounded-full px-2 py-0.5 text-xs " +
                  (r.users.includes(meId) ? "bg-white/90 text-zinc-900 ring-1 ring-amber-400" : "bg-black/15 dark:bg-white/15")
                }
              >
                {r.emoji} {r.users.length}
              </button>
            ))}
          </div>
        )}

        {showTray && (
          <div className="mt-1 flex gap-1 rounded-full bg-white/90 px-2 py-1 text-base">
            {REACTION_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                onClick={() => pickEmoji(emoji)}
                disabled={busy}
                aria-label={`React ${emoji}`}
                className={"rounded-full px-1 hover:scale-125 " + (emoji === myReaction ? "bg-amber-200" : "")}
              >
                {emoji}
              </button>
            ))}
          </div>
        )}

        {error && (
          <p role="alert" className="mt-1 text-xs font-medium text-red-200 dark:text-red-300">
            {error}
          </p>
        )}

        <div className="mt-0.5 flex items-center justify-end gap-2 text-[10px]">
          {!deleted && !editing && !confirmDelete && (
            <>
              <button onClick={() => setShowTray((v) => !v)} className={action} aria-label="React">
                {showTray ? "Close" : "React"}
              </button>
              <button onClick={onReply} className={action}>
                Reply
              </button>
            </>
          )}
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

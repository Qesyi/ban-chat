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
        className={name === myUsername ? "rounded bg-amber-300/60 px-0.5 font-semibold text-black" : "font-semibold underline"}
      >
        {part}
      </span>
    );
  });
}

const action = "text-xs underline-offset-2 opacity-80 hover:underline hover:opacity-100 disabled:opacity-40";

export default function MessageBubble({
  message,
  mine,
  tick,
  showName,
  startsGroup,
  endsGroup,
  meId,
  myUsername,
  quote,
  onJump,
  onOpenSender,
  onReply,
  onReact,
  onEdit,
  onDelete,
}: {
  message: ChatMessage;
  mine: boolean;
  tick: Tick | null;
  showName: boolean;
  startsGroup: boolean; // first bubble of a run from the same person (gets the name and more air above)
  endsGroup: boolean; // last bubble of the run (gets the time and ticks)
  meId: string;
  myUsername: string;
  quote: Quote | null;
  onJump: (messageId: number) => void;
  onOpenSender: () => void; // tap the name above a bubble: open that person's contact card
  onReply: () => void;
  onReact: (emoji: string | null) => Promise<void>;
  onEdit: (content: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showTray, setShowTray] = useState(false);
  const [showActions, setShowActions] = useState(false); // tap/click a bubble to show its toolbar (hover works too)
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

  const canAct = !deleted && !editing && !confirmDelete;
  // Bubbles in a run join up: the corner on the sender's side is tight, and tight on the top too
  // once it is not the first of the run.
  const corners = mine
    ? "rounded-br-md" + (startsGroup ? "" : " rounded-tr-md")
    : "rounded-bl-md" + (startsGroup ? "" : " rounded-tl-md");
  const toolButton = "flex h-8 w-8 items-center justify-center rounded-full text-base hover:bg-fill disabled:opacity-40";
  const showMeta = endsGroup || (message.editedAt && !deleted);

  return (
    <div
      className={
        "flex flex-col " +
        (mine ? "items-end " : "items-start ") +
        (startsGroup ? "mt-3 " : "mt-0.5 ") +
        (message.reactions.length > 0 ? "mb-2.5" : "")
      }
    >
      <div className="group relative max-w-[min(78%,34rem)]">
        {/* The toolbar floats above the bubble on hover / focus / tap. */}
        {canAct && (
          <div
            className={
              "absolute bottom-full z-10 pb-1 group-focus-within:flex group-hover:flex " +
              (showActions || showTray ? "flex " : "hidden ") +
              (mine ? "right-0" : "left-0")
            }
          >
            <div className="flex items-center gap-0.5 rounded-full border border-line bg-surface p-0.5 shadow-lg">
              {showTray ? (
                <>
                  {REACTION_EMOJIS.map((emoji) => (
                    <button
                      key={emoji}
                      onClick={() => pickEmoji(emoji)}
                      disabled={busy}
                      aria-label={`React ${emoji}`}
                      className={toolButton + " text-lg transition-transform hover:scale-125 " + (emoji === myReaction ? "bg-accent-soft" : "")}
                    >
                      {emoji}
                    </button>
                  ))}
                  <button onClick={() => setShowTray(false)} aria-label="Close reactions" className={toolButton + " text-sm text-ink-2"}>
                    ✕
                  </button>
                </>
              ) : (
                <>
                  <button onClick={() => setShowTray(true)} aria-label="React" title="React" className={toolButton}>
                    🙂
                  </button>
                  <button
                    onClick={() => {
                      setShowActions(false);
                      onReply();
                    }}
                    aria-label="Reply"
                    title="Reply"
                    className={toolButton + " text-ink-2"}
                  >
                    ↩
                  </button>
                  {canEdit && (
                    <button
                      onClick={() => {
                        setDraft(message.content);
                        setEditing(true);
                        setShowActions(false);
                      }}
                      aria-label="Edit"
                      title="Edit"
                      className={toolButton + " text-ink-2"}
                    >
                      ✎
                    </button>
                  )}
                  {mine && (
                    <button
                      onClick={() => {
                        setConfirmDelete(true);
                        setShowActions(false);
                      }}
                      aria-label="Delete"
                      title="Delete"
                      className={toolButton}
                    >
                      🗑
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        <div
          id={`msg-${message.id}`}
          onClick={() => canAct && !showTray && setShowActions((v) => !v)}
          title={new Date(message.createdAt).toLocaleString()}
          className={
            "rounded-[1.25rem] px-3.5 py-2 text-[15px] leading-snug transition-shadow " +
            corners +
            " " +
            (mine ? "bg-bubble-out text-on-accent" : "bg-bubble-in text-ink")
          }
        >
          {showName && (
            <button onClick={onOpenSender} className="mb-0.5 block text-left text-xs font-semibold text-accent hover:underline">
              {message.username}
            </button>
          )}

          {quote && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onJump(quote.id);
              }}
              className={
                "mb-1.5 block w-full rounded-lg border-l-2 px-2 py-1 text-left text-xs " +
                (mine ? "border-white/70 bg-white/15" : "border-accent bg-fill")
              }
            >
              <span className="block truncate font-semibold opacity-90">@{quote.username}</span>
              <span className={"block truncate opacity-75 " + (quote.deleted ? "italic" : "")}>
                {quote.deleted ? "This message was deleted" : quote.text}
              </span>
            </button>
          )}

          {deleted ? (
            <p className="italic opacity-70">This message was deleted</p>
          ) : editing ? (
            <form onSubmit={saveEdit} className="space-y-1.5" onClick={(e) => e.stopPropagation()}>
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                maxLength={MAX_LENGTH}
                aria-label="Edit message"
                className="w-full rounded-lg bg-surface px-2 py-1 text-ink outline-none"
              />
              <div className="flex items-center gap-3">
                <button type="submit" disabled={busy || !draft.trim()} className={action + " font-semibold"}>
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

          {confirmDelete && (
            <div className="mt-1.5 flex items-center gap-3" onClick={(e) => e.stopPropagation()}>
              <button
                onClick={() => void run(onDelete, () => setConfirmDelete(false))}
                disabled={busy}
                className={action + " font-semibold"}
              >
                Delete for everyone
              </button>
              <button onClick={() => setConfirmDelete(false)} className={action}>
                Cancel
              </button>
            </div>
          )}

          {error && (
            <p role="alert" className="mt-1 text-xs font-medium opacity-90">
              {error}
            </p>
          )}

          {showMeta && (
            <div className="mt-0.5 flex items-center justify-end gap-1.5 text-[11px]">
              {message.editedAt && !deleted && <span className="opacity-60">edited</span>}
              {endsGroup && <span className="opacity-60">{formatTime(message.createdAt)}</span>}
              {tick && endsGroup && (
                <span
                  aria-label={tick === "sent" ? "Sent" : tick === "delivered" ? "Delivered" : "Read"}
                  className={tick === "read" ? "font-bold text-[#9fe8ff]" : "opacity-60"}
                >
                  {tick === "sent" ? "✓" : "✓✓"}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Reactions sit on the bubble's lower edge, like little stickers. */}
        {message.reactions.length > 0 && (
          <div className={"relative z-[1] -mt-2 flex flex-wrap gap-1 px-2 " + (mine ? "justify-end" : "justify-start")}>
            {message.reactions.map((r) => (
              <button
                key={r.emoji}
                onClick={() => pickEmoji(r.emoji)}
                disabled={busy}
                aria-label={`${r.emoji} ${r.users.length}`}
                className={
                  "rounded-full px-2 py-0.5 text-xs text-ink shadow-sm ring-1 " +
                  (r.users.includes(meId) ? "bg-accent-soft ring-accent" : "bg-surface ring-line")
                }
              >
                {r.emoji}
                {r.users.length > 1 && <span className="ml-1 text-ink-2">{r.users.length}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

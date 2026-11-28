import { Fragment, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { errorText } from "./api.ts";
import { isEmojiOnly } from "./format.ts";
import HiddenLabel from "./HiddenLabel.tsx";
import MessageMenu from "./MessageMenu.tsx";
import { MENU_WIDTH, menuHeight } from "./messageMenuLayout.ts";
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
  const [menu, setMenu] = useState<{ top: number; left: number } | null>(null); // the open actions menu
  const bubbleRef = useRef<HTMLDivElement>(null);

  // Swipe a bubble to the right (touch screens) to reply, like WhatsApp / iMessage. The bubble
  // follows the finger a little, a reply arrow fades in, and letting go past SWIPE_TRIGGER replies.
  const [swipeX, setSwipeX] = useState(0);
  const swipeStart = useRef<{ x: number; y: number } | null>(null);
  const swipeLocked = useRef(false);
  const justSwiped = useRef(false); // swallow the click that may follow a swipe
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const deleted = message.deletedAt !== null;
  // Someone else's message that has just arrived pops in. Decided once, when the bubble first appears,
  // so old history never animates. (My own messages already popped in as a "Sending…" bubble.)
  const [fresh] = useState(() => Date.now() - new Date(message.createdAt).getTime() < 4000);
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
    void run(() => onReact(emoji === myReaction ? null : emoji), () => setMenu(null));

  const canAct = !deleted && !editing && !confirmDelete;
  // Bubbles in a run join up: the corner on the sender's side is tight, and tight on the top too
  // once it is not the first of the run.
  const corners = mine
    ? "rounded-br-md" + (startsGroup ? "" : " rounded-tr-md")
    : "rounded-bl-md" + (startsGroup ? "" : " rounded-tl-md");
  // Open the menu next to the bubble: below it if it fits, else above, else centred; on the
  // bubble's own side (right edge for mine, left edge for theirs), kept inside the screen.
  const openMenu = () => {
    const el = bubbleRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const actions = 1 + (canEdit ? 1 : 0) + (mine ? 1 : 0) + 1; // reply, copy, (edit), (delete)
    const h = menuHeight(actions);
    const gap = 6;
    let top = r.bottom + gap;
    if (top + h > window.innerHeight - 8) top = r.top - gap - h;
    if (top < 8) top = Math.max(8, (window.innerHeight - h) / 2);
    const left = Math.min(Math.max(8, mine ? r.right - MENU_WIDTH : r.left), window.innerWidth - MENU_WIDTH - 8);
    setMenu({ top, left });
  };
  const showMeta = endsGroup || (message.editedAt && !deleted);
  const SWIPE_TRIGGER = 44;
  // 1 to 3 emoji and nothing else: big, no bubble.
  const jumbo = !deleted && !editing && !quote && isEmojiOnly(message.content);

  return (
    <div
      className={
        "relative flex flex-col " +
        (mine ? "items-end " : "items-start ") +
        (startsGroup ? "mt-3 " : "mt-0.5 ") +
        (message.reactions.length > 0 ? "mb-2.5" : "")
      }
    >
      {/* The reply arrow that fades in behind the bubble while swiping. */}
      {swipeX > 0 && (
        <svg
          className="absolute left-3 top-1/2 -translate-y-1/2 text-accent"
          style={{ opacity: Math.min(1, swipeX / SWIPE_TRIGGER), transform: `translateY(-50%) scale(${0.6 + Math.min(0.4, swipeX / 110)})` }}
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h10a6 6 0 0 1 6 6v3" />
        </svg>
      )}

      <div
        className="group relative max-w-[min(78%,34rem)] touch-pan-y"
        style={{ transform: swipeX ? `translateX(${swipeX}px)` : undefined, transition: swipeX ? "none" : "transform 200ms ease-out" }}
        onPointerDown={(e) => {
          justSwiped.current = false;
          if (e.pointerType !== "touch" || !canAct) return;
          swipeStart.current = { x: e.clientX, y: e.clientY };
          swipeLocked.current = false;
        }}
        onPointerMove={(e) => {
          const st = swipeStart.current;
          if (!st) return;
          const dx = e.clientX - st.x;
          const dy = e.clientY - st.y;
          if (!swipeLocked.current) {
            if (dx > 10 && dx > Math.abs(dy)) {
              swipeLocked.current = true;
              e.currentTarget.setPointerCapture(e.pointerId);
            } else if (Math.abs(dy) > 10 || dx < -10) {
              swipeStart.current = null; // a scroll, or the wrong direction
              return;
            }
          }
          if (swipeLocked.current) setSwipeX(Math.min(80, dx * 0.7));
        }}
        onPointerUp={() => {
          if (swipeLocked.current) {
            justSwiped.current = true;
            if (swipeX >= SWIPE_TRIGGER) {
              navigator.vibrate?.(10);
              onReply();
            }
          }
          swipeLocked.current = false;
          swipeStart.current = null;
          setSwipeX(0);
        }}
        onPointerCancel={() => {
          swipeLocked.current = false;
          swipeStart.current = null;
          setSwipeX(0);
        }}
      >
        {/* A small chevron beside the bubble on hover (desktop). On a phone just tap the bubble. */}
        {canAct && (
          <button
            onClick={openMenu}
            aria-label="Message actions"
            title="Message actions"
            className={
              "absolute top-1/2 z-[1] flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-ink-2 opacity-0 hover:bg-fill focus:opacity-100 group-hover:opacity-100 " +
              (mine ? "right-full mr-1" : "left-full ml-1")
            }
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        )}

        <div
          id={`msg-${message.id}`}
          ref={bubbleRef}
          onClick={() => {
            // Tapping opens the menu, but not when the person was just selecting text to copy by hand.
            if (justSwiped.current) {
              justSwiped.current = false;
              return;
            }
            if (canAct && !window.getSelection()?.toString()) openMenu();
          }}
          onContextMenu={(e) => {
            if (!canAct) return;
            e.preventDefault();
            openMenu();
          }}
          title={new Date(message.createdAt).toLocaleString()}
          className={
            (fresh && !mine ? "animate-pop origin-bottom-left " : "") +
            (jumbo
              ? "px-1 text-5xl leading-tight text-ink"
              : "rounded-[1.25rem] px-3.5 py-2 text-[15px] leading-snug transition-shadow " +
                corners +
                " " +
                (mine ? "bubble-out text-on-accent" : "bg-bubble-in text-ink"))
          }
        >
          {showName && (
            <button onClick={(e) => (e.stopPropagation(), onOpenSender())} className="mb-0.5 block text-left text-xs font-semibold text-accent hover:underline">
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

          {message.hiddenFrom.length > 0 && <HiddenLabel names={message.hiddenFrom.map((h) => h.username)} />}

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
                  className={tick === "read" ? (jumbo ? "font-bold text-accent" : "font-bold text-[#9fe8ff]") : "opacity-60"}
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
                  "animate-pill rounded-full px-2 py-0.5 text-xs text-ink shadow-sm ring-1 " +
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

      {menu && canAct && (
        <MessageMenu
          top={menu.top}
          left={menu.left}
          myReaction={myReaction}
          text={message.content}
          canReply
          canCopy
          canEdit={canEdit}
          canDelete={mine}
          onReact={(emoji) => {
            setMenu(null); // close first, so an error shows on the bubble, not behind the menu
            pickEmoji(emoji);
          }}
          onReply={() => {
            setMenu(null);
            onReply();
          }}
          onEdit={() => {
            setMenu(null);
            setDraft(message.content);
            setEditing(true);
          }}
          onDelete={() => {
            setMenu(null);
            setConfirmDelete(true);
          }}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Member, Person, Room, User } from "./api.ts";
import type { ChatMessage } from "./types.ts";
import type { ConnectionStatus, Pending, Presence, Receipt } from "./useChat.ts";
import Avatar from "./Avatar.tsx";
import { lastSeenText } from "./format.ts";
import PendingBubble from "./PendingBubble.tsx";
import HideFromSheet, { type Hidden } from "./HideFromSheet.tsx";
import MembersPanel from "./MembersPanel.tsx";
import Sheet from "./Sheet.tsx";
import MessageBubble, { type Quote, type Tick } from "./MessageBubble.tsx";

const MAX_LENGTH = 2000; // same limit as the server

// "last seen today at 14:32" / "last seen yesterday at 09:05" / "last seen 3 Nov at 18:20"
// Messages from the same person within this time join into one "run" (one name, one timestamp).
const RUN_GAP_MS = 5 * 60 * 1000;

// Two "hidden from" lists as one, without duplicates (a reply to a secret keeps the secret's list).
function mergeHidden(a: Hidden[], b: Hidden[]): Hidden[] {
  const byId = new Map<string, Hidden>();
  for (const h of [...a, ...b]) byId.set(h.id, h);
  return [...byId.values()];
}

const sameDay = (a: string, b: string) => new Date(a).toDateString() === new Date(b).toDateString();

// "Today" / "Yesterday" / "Wed, 25 Nov" for the little separators between days.
function dayLabel(iso: string): string {
  const d = new Date(iso);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  if (d >= startOfToday) return "Today";
  if (d.getTime() >= startOfToday.getTime() - dayMs) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}

// "Sam is typing…" / "Sam and Ana are typing…" / "3 people are typing…"
function typingText(names: string[]): string {
  if (names.length === 1) return `@${names[0]} is typing…`;
  if (names.length === 2) return `@${names[0]} and @${names[1]} are typing…`;
  return `${names.length} people are typing…`;
}

// "Near the bottom" = within this many pixels of the newest message.
const NEAR_BOTTOM_PX = 120;

// Where to draw the "N unread messages" line: before the oldest unread message. The server counts
// unread as other people's messages that are not deleted, so we count the same way from the newest.
function firstUnread(messages: ChatMessage[], meId: string, unread: number): { dividerId: number | null; count: number } {
  if (unread <= 0) return { dividerId: null, count: 0 };
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.userId === meId || m.deletedAt) continue;
    seen++;
    if (seen === unread) return { dividerId: m.id, count: unread };
  }
  // More unread than we have loaded: the line goes above everything we have.
  const oldest = messages[0];
  return oldest && seen > 0 ? { dividerId: oldest.id, count: unread } : { dividerId: null, count: 0 };
}

export default function ChatRoom({
  room,
  title,
  user,
  messages,
  receipt,
  typingNames,
  presence,
  onTyping,
  hasMore,
  loadingOlder,
  onLoadOlder,
  onEnsureLoaded,
  jumpToId,
  onJumpHandled,
  status,
  notice,
  pending,
  onRetry,
  onDiscard,
  unreadAtOpen,
  onSend,
  onAddMember,
  onSearchPeople,
  onOpenContact,
  loadMembers,
  onRemoveMember,
  onEditMessage,
  onDeleteMessage,
  onReact,
  onEditRoom,
  onSetRole,
  onTransfer,
  onDeleteRoom,
  onLeave,
  onBack,
}: {
  room: Room;
  title: string;
  user: User;
  messages: ChatMessage[];
  receipt: Receipt | undefined; // DMs: how far the other person has received / read
  typingNames: string[]; // who else is typing in this room right now
  presence: Presence | undefined; // DMs: the other person's online / last seen (undefined = show nothing)
  onTyping: (hideFrom?: string[]) => void; // "I'm typing": sent at most every few seconds (not to hidden people)
  hasMore: boolean; // older messages exist on the server that we haven't loaded
  loadingOlder: boolean;
  onLoadOlder: () => void;
  onEnsureLoaded: (messageId: number) => Promise<boolean>; // load history until this message is here
  jumpToId: number | null; // a search result asked us to scroll to this message
  onJumpHandled: () => void;
  status: ConnectionStatus;
  notice: string | null;
  pending: Pending[]; // my messages the server has not confirmed yet (sending / failed)
  onRetry: (clientId: string) => void;
  onDiscard: (clientId: string) => void;
  unreadAtOpen: number; // how many unread messages this room had when I opened it
  onSend: (content: string, replyTo?: number, hideFrom?: Hidden[]) => boolean;
  onAddMember: (username: string) => Promise<{ added: boolean }>;
  onSearchPeople: (q: string) => Promise<Person[]>;
  onOpenContact: (userId: string, username: string) => void; // tap a name: open that person's card
  loadMembers: () => Promise<Member[]>;
  onRemoveMember: (userId: string) => Promise<void>;
  onEditMessage: (messageId: number, content: string) => Promise<void>;
  onDeleteMessage: (messageId: number) => Promise<void>;
  onReact: (messageId: number, emoji: string | null) => Promise<void>;
  onEditRoom: (changes: { name?: string; description?: string }) => Promise<void>;
  onSetRole: (userId: string, role: "admin" | "member") => Promise<void>;
  onTransfer: (userId: string) => Promise<void>;
  onDeleteRoom: () => Promise<void>;
  onLeave: () => Promise<void>;
  onBack: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [showMembers, setShowMembers] = useState(false);
  const [replyingTo, setReplyingTo] = useState<ChatMessage | null>(null);
  // SECRET mode (groups only): who the NEXT message is hidden from. One-shot: cleared after sending.
  const [hidden, setHidden] = useState<Hidden[]>([]);
  const [picking, setPicking] = useState(false);
  const [memberNames, setMemberNames] = useState<string[] | null>(null); // for @-suggestions, loaded on first "@"
  const scrollRef = useRef<HTMLDivElement>(null);
  // Remembers how the list looked after the last render, to keep the view steady when older
  // messages are added ABOVE it (otherwise the screen would jump to the top).
  const lastLayout = useRef<{ firstId: number | undefined; height: number }>({ firstId: undefined, height: 0 });
  const userScrolling = useRef(false); // set by wheel/touch, so we don't auto-load during our own scrolling

  // ---- Where am I in the conversation? ----
  // Rule of thumb: if you are reading near the bottom, new messages scroll into view. If you
  // scrolled UP to read something, the screen must not yank you away: a "↓ N new messages" button
  // appears instead. Your own messages always take you to the bottom.
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const lastId = lastMessage?.id;
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useRef(true);
  const [newBelow, setNewBelow] = useState(0);
  const seenLastId = useRef<number | undefined>(undefined);
  const seenPending = useRef(0);

  const scrollToBottom = (smooth: boolean) => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  };
  const syncBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    atBottomRef.current = near;
    setAtBottom(near);
    if (near) setNewBelow(0);
  };

  // When the room opens: jump to the "N unread" line if there is one, else to the newest message.
  // (Worked out once, as soon as the room's messages are here, and then left alone.)
  const [opened, setOpened] = useState<{ dividerId: number | null; count: number } | null>(null);
  if (opened === null && messages.length > 0) setOpened(firstUnread(messages, user.id, unreadAtOpen));
  const positioned = useRef(false);
  useLayoutEffect(() => {
    if (!opened || positioned.current) return;
    positioned.current = true;
    const line = document.getElementById("unread-divider");
    if (line) line.scrollIntoView({ block: "start" });
    else scrollToBottom(false);
    seenLastId.current = lastId;
    syncBottom();
    // runs once, when `opened` is first known
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  // A NEW message arrived (not an edit or a reaction on an old one).
  useEffect(() => {
    if (!positioned.current || lastId === seenLastId.current) return;
    const before = seenLastId.current ?? 0;
    seenLastId.current = lastId;
    if (atBottomRef.current || lastMessage?.userId === user.id) {
      scrollToBottom(true);
    } else {
      const fresh = messages.filter((m) => m.id > before && m.userId !== user.id && !m.deletedAt).length;
      if (fresh > 0) setNewBelow((n) => n + fresh);
    }
    // only a new newest message matters here
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastId]);

  // I just sent something: show it.
  useEffect(() => {
    if (pending.length > seenPending.current) scrollToBottom(true);
    seenPending.current = pending.length;
  }, [pending.length]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const firstId = messages[0]?.id;
    const last = lastLayout.current;
    if (last.firstId !== undefined && firstId !== undefined && firstId < last.firstId) {
      el.scrollTop += el.scrollHeight - last.height; // older messages were added above: stay where we were
    }
    lastLayout.current = { firstId, height: el.scrollHeight };
  });

  // A reply to a secret message stays hidden from the same people (the server enforces this too).
  const canHide = room.type === "group" && !room.isSystem;
  const inherited = canHide ? (replyingTo?.hiddenFrom ?? []) : [];
  const effectiveHidden = canHide ? mergeHidden(inherited, hidden) : [];
  const secret = effectiveHidden.length > 0;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    if (onSend(text, replyingTo?.id, secret ? effectiveHidden : undefined)) {
      // if the line is down, keep what they typed
      setDraft("");
      setReplyingTo(null);
      setHidden([]); // secret mode is one-shot: the next message goes to everyone again
    }
  };

  // Typing "@" in a group: suggest members whose name starts with what is typed after it.
  const mentionQuery = room.type === "group" ? (/(?:^|\s)@([a-z0-9_]*)$/i.exec(draft)?.[1] ?? null) : null;
  const suggestions =
    mentionQuery === null || memberNames === null
      ? []
      : memberNames
          .filter((n) => n !== user.username && n.startsWith(mentionQuery.toLowerCase()))
          .filter((n) => !effectiveHidden.some((h) => h.username === n)) // don't suggest tagging someone it is hidden from
          .slice(0, 5);

  const onDraftChange = (value: string) => {
    setDraft(value);
    if (value.trim()) onTyping(secret ? effectiveHidden.map((h) => h.id) : undefined);
    // Load the member list once, the first time someone starts an @-mention.
    if (memberNames === null && room.type === "group" && /(?:^|\s)@[a-z0-9_]*$/i.test(value)) {
      loadMembers()
        .then((list) => setMemberNames(list.map((m) => m.username)))
        .catch(() => setMemberNames([]));
    }
  };

  const pickSuggestion = (name: string) => setDraft((d) => d.replace(/@([a-z0-9_]*)$/i, `@${name} `));

  // Scroll to the original of a reply, and flash it so the eye finds it.
  const jumpTo = async (messageId: number) => {
    let el = document.getElementById(`msg-${messageId}`);
    if (!el) {
      // Older than what is loaded: fetch history until it is here, then wait for it to be drawn.
      if (!(await onEnsureLoaded(messageId))) return;
      for (let i = 0; i < 20 && !el; i++) {
        await new Promise((r) => setTimeout(r, 50));
        el = document.getElementById(`msg-${messageId}`);
      }
      if (!el) return;
    }
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("ring-4", "ring-accent/50");
    setTimeout(() => el.classList.remove("ring-4", "ring-accent/50"), 1500);
  };

  // A search result sent us here: scroll to that message once the room's messages are on screen.
  const hasMessages = messages.length > 0;
  useEffect(() => {
    if (jumpToId === null || !hasMessages) return;
    void jumpTo(jumpToId);
    onJumpHandled();
    // jumpTo and onJumpHandled change every render; this must run once per request
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpToId, hasMessages]);

  // What a reply points at. Prefer the original if it is on screen (so edits/deletes show live);
  // otherwise use the preview the server sent.
  const byId = new Map(messages.map((m) => [m.id, m]));
  const quoteFor = (m: ChatMessage): Quote | null => {
    if (!m.replyTo) return null;
    const original = byId.get(m.replyTo.id);
    if (original) {
      return { id: original.id, username: original.username, text: original.content, deleted: original.deletedAt !== null };
    }
    return { id: m.replyTo.id, username: m.replyTo.username, text: m.replyTo.content, deleted: m.replyTo.deleted };
  };

  // ✓ sent, ✓✓ received, blue ✓✓ read. Only in DMs; a group shows a single ✓.
  const tickFor = (m: ChatMessage): Tick | null => {
    if (m.userId !== user.id || m.deletedAt) return null;
    if (room.type !== "direct" || !receipt) return "sent";
    if (m.id <= receipt.read) return "read";
    if (m.id <= receipt.delivered) return "delivered";
    return "sent";
  };

  const online = status === "open";
  // #general has everyone in it and nobody can leave it: no member panel there.
  const canSeeMembers = room.type === "group" && !room.isSystem;

  // One line under the name: typing wins, then (DMs) online / last seen, then the about / description.
  const subtitle: { text: string; tone: "live" | "quiet" | "typing" } | null =
    typingNames.length > 0
      ? { text: typingText(typingNames), tone: "typing" }
      : room.type === "direct" && presence?.online
        ? { text: "online", tone: "live" }
        : room.type === "direct" && presence?.lastSeen
          ? { text: lastSeenText(presence.lastSeen), tone: "quiet" }
          : room.type === "direct" && room.otherAbout
            ? { text: room.otherAbout, tone: "quiet" }
            : room.type === "group" && room.description
              ? { text: room.description, tone: "quiet" }
              : null;

  // The title area is a button: a DM opens the person's contact card, a group opens Group info.
  const otherId = room.otherUserId;
  const titleAction: (() => void) | null =
    room.type === "direct" && otherId
      ? () => onOpenContact(otherId, room.otherUsername ?? title.replace(/^@/, ""))
      : canSeeMembers
        ? () => setShowMembers(true)
        : null;
  const headerBody = (
    <>
      <Avatar name={title.replace(/^[#@]/, "")} size="md" members={room.memberNames} online={presence?.online === true} />
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-[15px] font-semibold leading-tight text-ink">{title}</h2>
        {subtitle && (
          <p
            role={subtitle.tone === "typing" ? "status" : undefined}
            className={
              "truncate text-xs leading-tight " +
              (subtitle.tone === "typing" ? "italic text-accent" : subtitle.tone === "live" ? "text-ok" : "text-ink-2")
            }
          >
            {subtitle.text}
            {subtitle.tone === "typing" && (
              <span className="ml-1 inline-flex gap-0.5 align-middle" aria-hidden="true">
                {[0, 1, 2].map((i) => (
                  <span key={i} className="typing-dot" style={{ animationDelay: `${i * 0.16}s` }} />
                ))}
              </span>
            )}
          </p>
        )}
      </div>
      {titleAction && (
        <svg className="shrink-0 text-ink-3" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m9 18 6-6-6-6" />
        </svg>
      )}
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface">
      <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onWheel={() => (userScrolling.current = true)}
        onTouchMove={() => (userScrolling.current = true)}
        onScroll={(e) => {
          syncBottom();
          // Scrolled to the top by the user: bring in the next page of history.
          if (userScrolling.current && e.currentTarget.scrollTop < 80 && hasMore && !loadingOlder) onLoadOlder();
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {/* Frosted header: it stays at the top while messages scroll (and blur) underneath. */}
        <header className="glass sticky top-0 z-20 flex items-center gap-1 border-b border-line px-3 py-2.5">
          <button
            onClick={onBack}
            aria-label="Back to chats"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-accent hover:bg-fill md:hidden"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
          {titleAction ? (
            <button
              onClick={titleAction}
              aria-label={room.type === "direct" ? "Contact info" : "Group info"}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-xl px-1 py-0.5 text-left hover:bg-fill"
            >
              {headerBody}
            </button>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2 px-1 py-0.5">{headerBody}</div>
          )}
        </header>

        <div className="px-4 pb-4 pt-2">
          {hasMore && (
            <div className="py-2 text-center">
              <button
                onClick={onLoadOlder}
                disabled={loadingOlder}
                className="rounded-full bg-fill px-3.5 py-1 text-xs font-medium text-ink-2 hover:bg-fill-2 disabled:opacity-60"
              >
                {loadingOlder ? "Loading…" : "Load earlier messages"}
              </button>
            </div>
          )}
          {messages.length === 0 && pending.length === 0 && <p className="py-10 text-center text-sm text-ink-2">No messages yet. Say hello!</p>}
          {messages.map((m, i) => {
            const prev = messages[i - 1];
            const next = messages[i + 1];
            const newDay = !prev || !sameDay(prev.createdAt, m.createdAt);
            const startsGroup =
              newDay ||
              prev.userId !== m.userId ||
              new Date(m.createdAt).getTime() - new Date(prev.createdAt).getTime() > RUN_GAP_MS;
            const endsGroup =
              !next ||
              !sameDay(m.createdAt, next.createdAt) ||
              next.userId !== m.userId ||
              new Date(next.createdAt).getTime() - new Date(m.createdAt).getTime() > RUN_GAP_MS;
            const mine = m.userId === user.id;
            return (
              <Fragment key={m.id}>
                {newDay && (
                  <p className="mb-1 mt-4 text-center text-[11px] font-medium uppercase tracking-wide text-ink-3">
                    {dayLabel(m.createdAt)}
                  </p>
                )}
                {opened?.dividerId === m.id && (
                  <div
                    id="unread-divider"
                    className="my-3 flex scroll-mt-16 items-center gap-3 text-xs font-semibold text-accent"
                  >
                    <span className="h-px flex-1 bg-accent/30" />
                    {opened.count} unread {opened.count === 1 ? "message" : "messages"}
                    <span className="h-px flex-1 bg-accent/30" />
                  </div>
                )}
                <MessageBubble
                  message={m}
                  mine={mine}
                  tick={tickFor(m)}
                  showName={!mine && room.type === "group" && startsGroup}
                  startsGroup={startsGroup}
                  endsGroup={endsGroup}
                  meId={user.id}
                  myUsername={user.username}
                  quote={quoteFor(m)}
                  onJump={jumpTo}
                  onOpenSender={() => onOpenContact(m.userId, m.username)}
                  onReply={() => setReplyingTo(m)}
                  onReact={(emoji) => onReact(m.id, emoji)}
                  onEdit={(content) => onEditMessage(m.id, content)}
                  onDelete={() => onDeleteMessage(m.id)}
                />
              </Fragment>
            );
          })}
          {pending.map((p, i) => {
            const original = p.replyTo !== undefined ? byId.get(p.replyTo) : undefined;
            return (
              <PendingBubble
                key={p.clientId}
                pending={p}
                quote={
                  original
                    ? { id: original.id, username: original.username, text: original.content, deleted: original.deletedAt !== null }
                    : null
                }
                startsGroup={i === 0 && (!lastMessage || lastMessage.userId !== user.id)}
                onRetry={() => onRetry(p.clientId)}
                onDiscard={() => onDiscard(p.clientId)}
              />
            );
          })}
        </div>
      </div>

      {!atBottom && (
        <button
          onClick={() => {
            scrollToBottom(true);
            setNewBelow(0);
          }}
          aria-label={newBelow > 0 ? `${newBelow} new messages, jump to newest` : "Jump to newest message"}
          className="animate-fade absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-accent px-3.5 py-2 text-sm font-semibold text-on-accent shadow-lg hover:bg-accent-hover"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 5v14" />
            <path d="m19 12-7 7-7-7" />
          </svg>
          {newBelow > 0 && <span>{newBelow} new {newBelow === 1 ? "message" : "messages"}</span>}
        </button>
      )}
      </div>

      {notice && (
        <div role="status" className="mx-4 mb-2 rounded-xl bg-accent-soft px-3 py-2 text-sm text-ink">
          {notice}
        </div>
      )}

      {replyingTo && (
        <div className="animate-fade mx-3 mt-2 flex items-center justify-between gap-2 rounded-xl border-l-2 border-accent bg-fill px-3 py-1.5 text-xs">
          <span className="min-w-0">
            <span className="block truncate font-semibold text-accent">Replying to @{replyingTo.username}</span>
            <span className="block truncate text-ink-2">
              {replyingTo.deletedAt ? "This message was deleted" : replyingTo.content}
            </span>
          </span>
          <button
            onClick={() => setReplyingTo(null)}
            aria-label="Cancel reply"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-fill-2 text-ink-2"
          >
            ✕
          </button>
        </div>
      )}

      {suggestions.length > 0 && (
        <ul className="animate-fade mx-3 mt-2 overflow-hidden rounded-xl border border-line bg-surface text-sm shadow-lg">
          {suggestions.map((name) => (
            <li key={name}>
              <button
                type="button"
                onClick={() => pickSuggestion(name)}
                className="block w-full px-3 py-2 text-left text-ink hover:bg-fill"
              >
                @{name}
              </button>
            </li>
          ))}
        </ul>
      )}

      {secret && (
        <div className="animate-fade mx-3 mt-2 flex items-center justify-between gap-2 rounded-xl border-l-2 border-secret bg-secret-soft px-3 py-1.5 text-xs">
          <button type="button" onClick={() => setPicking(true)} className="min-w-0 text-left">
            <span className="block truncate font-semibold text-secret">
              Secret · hidden from {effectiveHidden.map((h) => `@${h.username}`).join(", ")}
            </span>
            <span className="block truncate text-ink-2">
              {inherited.length > 0 ? "A reply to a secret stays hidden · tap to hide more" : "Only your next message · tap to change"}
            </span>
          </button>
          {hidden.length > 0 && (
            <button
              type="button"
              onClick={() => setHidden([])}
              aria-label="Send to everyone again"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-fill-2 text-ink-2"
            >
              ✕
            </button>
          )}
        </div>
      )}

      <form onSubmit={submit} className="glass flex items-center gap-2 border-t border-line px-3 py-2.5">
        {canHide && (
          <button
            type="button"
            onClick={() => setPicking(true)}
            aria-label="Hide next message from some people"
            title="Hide next message from some people"
            className={
              "flex h-10 w-10 shrink-0 items-center justify-center rounded-full " +
              (secret ? "bg-secret text-white" : "bg-fill text-ink-2 hover:bg-fill-2")
            }
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9.9 4.2A10.6 10.6 0 0 1 12 4c6.5 0 10 8 10 8a17 17 0 0 1-2.2 3.2" />
              <path d="M6.6 6.6A16.5 16.5 0 0 0 2 12s3.5 8 10 8c1.9 0 3.6-.6 5-1.5" />
              <path d="M14.1 14.1A3 3 0 1 1 9.9 9.9" />
              <path d="m2 2 20 20" />
            </svg>
          </button>
        )}
        <input
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            // Tab accepts the first suggestion.
            const first = suggestions[0];
            if (e.key === "Tab" && first) {
              e.preventDefault();
              pickSuggestion(first);
            }
          }}
          maxLength={MAX_LENGTH}
          placeholder={online ? "Message" : "Reconnecting…"}
          aria-label="Message"
          className={
            "min-w-0 flex-1 rounded-full bg-fill px-4 py-2.5 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 " +
            (secret ? "focus:ring-secret" : "focus:ring-accent")
          }
        />
        {draft.trim() && (
          <button
            type="submit"
            disabled={!online}
            aria-label="Send"
            className={
              "animate-sheet flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-on-accent disabled:opacity-40 " +
              (secret ? "bg-secret hover:opacity-90" : "bg-accent hover:bg-accent-hover")
            }
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5" />
              <path d="m5 12 7-7 7 7" />
            </svg>
          </button>
        )}
      </form>

      {picking && canHide && (
        <HideFromSheet loadMembers={loadMembers} meId={user.id} chosen={hidden} onChange={setHidden} onClose={() => setPicking(false)} />
      )}

      {showMembers && canSeeMembers && (
        <Sheet title="Group info" onClose={() => setShowMembers(false)}>
          <MembersPanel
            room={room}
            user={user}
            loadMembers={loadMembers}
            onRemove={onRemoveMember}
            onEdit={onEditRoom}
            onSetRole={onSetRole}
            onTransfer={onTransfer}
            onDelete={onDeleteRoom}
            onLeave={onLeave}
            onAddMember={onAddMember}
            onSearchPeople={onSearchPeople}
            onOpenContact={onOpenContact}
          />
        </Sheet>
      )}
    </div>
  );
}

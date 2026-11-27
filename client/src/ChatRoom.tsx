import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { errorText, type Member, type Person, type Room, type User } from "./api.ts";
import type { ChatMessage } from "./types.ts";
import type { ConnectionStatus, Presence, Receipt } from "./useChat.ts";
import Avatar from "./Avatar.tsx";
import PeoplePicker from "./PeoplePicker.tsx";
import MembersPanel from "./MembersPanel.tsx";
import Sheet from "./Sheet.tsx";
import MessageBubble, { type Quote, type Tick } from "./MessageBubble.tsx";

const MAX_LENGTH = 2000; // same limit as the server

// "last seen today at 14:32" / "last seen yesterday at 09:05" / "last seen 3 Nov at 18:20"
function lastSeenText(iso: string): string {
  const seen = new Date(iso);
  const time = seen.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  if (seen >= startOfToday) return `last seen today at ${time}`;
  if (seen.getTime() >= startOfToday.getTime() - dayMs) return `last seen yesterday at ${time}`;
  return `last seen ${seen.toLocaleDateString([], { day: "numeric", month: "short" })} at ${time}`;
}

// Messages from the same person within this time join into one "run" (one name, one timestamp).
const RUN_GAP_MS = 5 * 60 * 1000;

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
  onSend,
  onAddMember,
  onSearchPeople,
  loadMembers,
  onRemoveMember,
  onEditMessage,
  onDeleteMessage,
  onReact,
  onDeleteChat,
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
  onTyping: () => void; // "I'm typing": the screen sends it at most every few seconds
  hasMore: boolean; // older messages exist on the server that we haven't loaded
  loadingOlder: boolean;
  onLoadOlder: () => void;
  onEnsureLoaded: (messageId: number) => Promise<boolean>; // load history until this message is here
  jumpToId: number | null; // a search result asked us to scroll to this message
  onJumpHandled: () => void;
  status: ConnectionStatus;
  notice: string | null;
  onSend: (content: string, replyTo?: number) => boolean;
  onAddMember: (username: string) => Promise<{ added: boolean }>;
  onSearchPeople: (q: string) => Promise<Person[]>;
  loadMembers: () => Promise<Member[]>;
  onRemoveMember: (userId: string) => Promise<void>;
  onEditMessage: (messageId: number, content: string) => Promise<void>;
  onDeleteMessage: (messageId: number) => Promise<void>;
  onReact: (messageId: number, emoji: string | null) => Promise<void>;
  onDeleteChat: () => Promise<void>;
  onEditRoom: (changes: { name?: string; description?: string }) => Promise<void>;
  onSetRole: (userId: string, role: "admin" | "member") => Promise<void>;
  onTransfer: (userId: string) => Promise<void>;
  onDeleteRoom: () => Promise<void>;
  onLeave: () => Promise<void>;
  onBack: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  // Who is already in the group (loaded when the "Add people" sheet opens) and who I just added.
  const [memberIds, setMemberIds] = useState<Set<string>>(new Set());
  const [justAdded, setJustAdded] = useState<Set<string>>(new Set());
  const [addError, setAddError] = useState<string | null>(null);
  const [confirmDeleteChat, setConfirmDeleteChat] = useState(false);
  const [deleteChatError, setDeleteChatError] = useState<string | null>(null);
  const [replyingTo, setReplyingTo] = useState<ChatMessage | null>(null);
  const [memberNames, setMemberNames] = useState<string[] | null>(null); // for @-suggestions, loaded on first "@"
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Remembers how the list looked after the last render, to keep the view steady when older
  // messages are added ABOVE it (otherwise the screen would jump to the top).
  const lastLayout = useRef<{ firstId: number | undefined; height: number }>({ firstId: undefined, height: 0 });
  const userScrolling = useRef(false); // set by wheel/touch, so we don't auto-load during our own scrolling

  // Keep the newest message in view: only when a NEW message arrives (not when someone reacts to or
  // edits an old one, which would yank the screen away from what you are reading).
  const lastId = messages.length > 0 ? messages[messages.length - 1]?.id : undefined;
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [lastId]);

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

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    if (onSend(text, replyingTo?.id)) {
      // if the line is down, keep what they typed
      setDraft("");
      setReplyingTo(null);
    }
  };

  // Typing "@" in a group: suggest members whose name starts with what is typed after it.
  const mentionQuery = room.type === "group" ? (/(?:^|\s)@([a-z0-9_]*)$/i.exec(draft)?.[1] ?? null) : null;
  const suggestions =
    mentionQuery === null || memberNames === null
      ? []
      : memberNames.filter((n) => n !== user.username && n.startsWith(mentionQuery.toLowerCase())).slice(0, 5);

  const onDraftChange = (value: string) => {
    setDraft(value);
    if (value.trim()) onTyping();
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

  const openAdd = () => {
    setAdding(true);
    setAddError(null);
    setJustAdded(new Set());
    loadMembers()
      .then((list) => setMemberIds(new Set(list.map((m) => m.id))))
      .catch(() => undefined); // not fatal: the server ignores someone who is already in
  };

  const addPerson = async (person: Person) => {
    setAddError(null);
    try {
      await onAddMember(person.username);
      setJustAdded((set) => new Set(set).add(person.id));
    } catch (err) {
      setAddError(errorText(err));
    }
  };

  const deleteChat = async () => {
    setDeleteChatError(null);
    try {
      await onDeleteChat(); // on success this whole screen goes away
    } catch (err) {
      setDeleteChatError(errorText(err));
      setConfirmDeleteChat(false);
    }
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
  const canAdd = room.type === "group" && room.canManage;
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

  // On a phone the header only has room for icons; from "sm" up the words appear next to them.
  const headerButton = "flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-sm font-medium text-accent hover:bg-fill";
  const icon = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface">
      <div
        ref={scrollRef}
        onWheel={() => (userScrolling.current = true)}
        onTouchMove={() => (userScrolling.current = true)}
        onScroll={(e) => {
          // Scrolled to the top by the user: bring in the next page of history.
          if (userScrolling.current && e.currentTarget.scrollTop < 80 && hasMore && !loadingOlder) onLoadOlder();
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {/* Frosted header: it stays at the top while messages scroll (and blur) underneath. */}
        <header className="glass sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-line px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              onClick={onBack}
              aria-label="Back to chats"
              className="flex h-9 w-9 items-center justify-center rounded-full text-accent hover:bg-fill md:hidden"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m15 18-6-6 6-6" />
              </svg>
            </button>
            <Avatar name={title.replace(/^[#@]/, "")} size="md" />
            <div className="min-w-0">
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
                </p>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {!online && (
              <span className="rounded-full bg-fill px-2.5 py-1 text-xs font-medium text-ink-2">Reconnecting…</span>
            )}
            {canAdd && (
              <button
                onClick={openAdd}
                className={headerButton}
                aria-label="Add people"
                title="Add people"
              >
                <svg {...icon}>
                  <path d="M15 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1" />
                  <circle cx="8.5" cy="7" r="3.5" />
                  <path d="M19 8v6M16 11h6" />
                </svg>
                <span className="hidden sm:inline">Add people</span>
              </button>
            )}
            {room.type === "direct" &&
              (confirmDeleteChat ? (
                <span className="flex items-center gap-1 text-sm">
                  <button onClick={deleteChat} className="rounded-full px-3 py-1 font-medium text-danger hover:bg-fill">
                    Delete for me?
                  </button>
                  <button onClick={() => setConfirmDeleteChat(false)} className="rounded-full px-3 py-1 text-ink-2 hover:bg-fill">
                    Cancel
                  </button>
                </span>
              ) : (
                <button
                  onClick={() => setConfirmDeleteChat(true)}
                  className={headerButton}
                  aria-label="Delete chat"
                  title="Delete chat"
                >
                  <svg {...icon}>
                    <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" />
                  </svg>
                  <span className="hidden sm:inline">Delete chat</span>
                </button>
              ))}
            {canSeeMembers && (
              <button
                onClick={() => setShowMembers(true)}
                className={headerButton}
                aria-label="Group info"
                title="Group info"
              >
                <svg {...icon}>
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 11v5M12 8h.01" />
                </svg>
                <span className="hidden sm:inline">Group info</span>
              </button>
            )}
          </div>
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
          {messages.length === 0 && <p className="py-10 text-center text-sm text-ink-2">No messages yet. Say hello!</p>}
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
                  onReply={() => setReplyingTo(m)}
                  onReact={(emoji) => onReact(m.id, emoji)}
                  onEdit={(content) => onEditMessage(m.id, content)}
                  onDelete={() => onDeleteMessage(m.id)}
                />
              </Fragment>
            );
          })}
          <div ref={bottomRef} />
        </div>
      </div>

      {deleteChatError && (
        <p role="alert" className="mx-4 mb-2 text-xs text-danger">
          {deleteChatError}
        </p>
      )}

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

      <form onSubmit={submit} className="glass flex items-center gap-2 border-t border-line px-3 py-2.5">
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
          className="min-w-0 flex-1 rounded-full bg-fill px-4 py-2.5 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent"
        />
        {draft.trim() && (
          <button
            type="submit"
            disabled={!online}
            aria-label="Send"
            className="animate-sheet flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent hover:bg-accent-hover disabled:opacity-40"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5" />
              <path d="m5 12 7-7 7 7" />
            </svg>
          </button>
        )}
      </form>

      {adding && canAdd && (
        <Sheet title="Add people" onClose={() => setAdding(false)}>
          {addError && (
            <p role="alert" className="mb-2 rounded-xl bg-fill px-3 py-2 text-sm text-danger">
              {addError}
            </p>
          )}
          <PeoplePicker
            search={onSearchPeople}
            onPick={(p) => void addPerson(p)}
            disabledNote={(p) => (justAdded.has(p.id) ? "Added ✓" : memberIds.has(p.id) ? "In group" : null)}
          />
        </Sheet>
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
          />
        </Sheet>
      )}
    </div>
  );
}

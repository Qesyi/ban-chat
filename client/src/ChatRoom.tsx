import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { errorText, type Member, type Room, type User } from "./api.ts";
import type { ChatMessage } from "./types.ts";
import type { ConnectionStatus, Presence, Receipt } from "./useChat.ts";
import InlineForm from "./InlineForm.tsx";
import MembersPanel from "./MembersPanel.tsx";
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
  const [addedNote, setAddedNote] = useState<string | null>(null);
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
    el.classList.add("ring-4", "ring-amber-400");
    setTimeout(() => el.classList.remove("ring-4", "ring-amber-400"), 1500);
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

  const addPerson = async (username: string) => {
    const result = await onAddMember(username);
    setAddedNote(result.added ? `Added @${username}` : `@${username} is already in this group`);
    setAdding(false);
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

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-200 px-4 py-2 text-sm dark:border-zinc-800">
        <div className="flex min-w-0 items-center gap-2">
          <button onClick={onBack} aria-label="Back to chats" className="text-violet-600 md:hidden">
            ←
          </button>
          <div className="min-w-0">
            <span className="block truncate font-medium text-zinc-900 dark:text-zinc-100">{title}</span>
            {/* Typing wins over everything; in a DM, online / last seen comes next. */}
            {typingNames.length > 0 ? (
              <span role="status" className="block truncate text-xs italic text-emerald-600">
                {typingText(typingNames)}
              </span>
            ) : (
              room.type === "direct" &&
              presence &&
              (presence.online ? (
                <span className="block truncate text-xs text-emerald-600">online</span>
              ) : (
                presence.lastSeen && (
                  <span className="block truncate text-xs text-zinc-500">{lastSeenText(presence.lastSeen)}</span>
                )
              ))
            )}
            {room.type === "direct" && room.otherAbout && (
              <span className="block truncate text-xs text-zinc-500">{room.otherAbout}</span>
            )}
            {room.type === "group" && room.description && typingNames.length === 0 && (
              <span className="block truncate text-xs text-zinc-500">{room.description}</span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-3">
          {addedNote && <span className="text-xs text-emerald-600">{addedNote}</span>}
          {canAdd && (
            <button
              onClick={() => {
                setAdding((v) => !v);
                setAddedNote(null);
              }}
              className="text-violet-600 hover:underline"
            >
              {adding ? "Cancel" : "+ Add person"}
            </button>
          )}
          {room.type === "direct" &&
            (confirmDeleteChat ? (
              <span className="flex items-center gap-2 text-xs">
                <button onClick={deleteChat} className="font-medium text-red-600 hover:underline">
                  Delete for me?
                </button>
                <button onClick={() => setConfirmDeleteChat(false)} className="text-zinc-500 hover:underline">
                  Cancel
                </button>
              </span>
            ) : (
              <button onClick={() => setConfirmDeleteChat(true)} className="text-violet-600 hover:underline">
                Delete chat
              </button>
            ))}
          {canSeeMembers && (
            <button onClick={() => setShowMembers((v) => !v)} className="text-violet-600 hover:underline">
              {showMembers ? "Hide info" : "Group info"}
            </button>
          )}
          <span className={online ? "text-emerald-600" : "text-amber-600"}>
            {online ? "● Connected" : "● Reconnecting…"}
          </span>
        </div>
      </div>

      {showMembers && canSeeMembers && (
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
      )}

      {adding && (
        <div className="border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
          <InlineForm placeholder="username to add" button="Add" onSubmit={addPerson} />
        </div>
      )}

      <div
        ref={scrollRef}
        onWheel={() => (userScrolling.current = true)}
        onTouchMove={() => (userScrolling.current = true)}
        onScroll={(e) => {
          // Scrolled to the top by the user: bring in the next page of history.
          if (userScrolling.current && e.currentTarget.scrollTop < 80 && hasMore && !loadingOlder) onLoadOlder();
        }}
        className="flex-1 space-y-2 overflow-y-auto p-4"
      >
        {hasMore && (
          <div className="text-center">
            <button
              onClick={onLoadOlder}
              disabled={loadingOlder}
              className="rounded-full bg-zinc-100 px-3 py-1 text-xs text-zinc-600 hover:bg-zinc-200 disabled:opacity-60 dark:bg-zinc-800 dark:text-zinc-300"
            >
              {loadingOlder ? "Loading…" : "Load earlier messages"}
            </button>
          </div>
        )}
        {messages.length === 0 && (
          <p className="text-center text-sm text-zinc-500">No messages yet. Say hello!</p>
        )}
        {messages.map((m) => (
          <MessageBubble
            key={m.id}
            message={m}
            mine={m.userId === user.id}
            tick={tickFor(m)}
            showName={m.userId !== user.id && room.type === "group"}
            meId={user.id}
            myUsername={user.username}
            quote={quoteFor(m)}
            onJump={jumpTo}
            onReply={() => setReplyingTo(m)}
            onReact={(emoji) => onReact(m.id, emoji)}
            onEdit={(content) => onEditMessage(m.id, content)}
            onDelete={() => onDeleteMessage(m.id)}
          />
        ))}
        <div ref={bottomRef} />
      </div>

      {deleteChatError && (
        <p role="alert" className="mx-4 mb-2 text-xs text-red-600">
          {deleteChatError}
        </p>
      )}

      {notice && (
        <div role="status" className="mx-4 mb-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          {notice}
        </div>
      )}

      {replyingTo && (
        <div className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-lg border-l-4 border-violet-500 bg-zinc-100 px-3 py-1 text-xs dark:bg-zinc-800">
          <span className="min-w-0">
            <span className="block truncate font-semibold text-zinc-900 dark:text-zinc-100">
              Replying to @{replyingTo.username}
            </span>
            <span className="block truncate text-zinc-500">
              {replyingTo.deletedAt ? "This message was deleted" : replyingTo.content}
            </span>
          </span>
          <button onClick={() => setReplyingTo(null)} aria-label="Cancel reply" className="text-zinc-500 hover:underline">
            ✕
          </button>
        </div>
      )}

      {suggestions.length > 0 && (
        <ul className="mx-3 mt-2 overflow-hidden rounded-lg border border-zinc-200 bg-white text-sm shadow dark:border-zinc-700 dark:bg-zinc-800">
          {suggestions.map((name) => (
            <li key={name}>
              <button
                type="button"
                onClick={() => pickSuggestion(name)}
                className="block w-full px-3 py-1.5 text-left text-zinc-900 hover:bg-violet-50 dark:text-zinc-100 dark:hover:bg-zinc-700"
              >
                @{name}
              </button>
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={submit} className="flex gap-2 border-t border-zinc-200 p-3 dark:border-zinc-800">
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

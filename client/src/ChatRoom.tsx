import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { errorText, type Member, type Room, type User } from "./api.ts";
import type { ChatMessage } from "./types.ts";
import type { ConnectionStatus, Receipt } from "./useChat.ts";
import InlineForm from "./InlineForm.tsx";
import MembersPanel from "./MembersPanel.tsx";
import MessageBubble, { type Tick } from "./MessageBubble.tsx";

const MAX_LENGTH = 2000; // same limit as the server

export default function ChatRoom({
  room,
  title,
  user,
  messages,
  receipt,
  status,
  notice,
  onSend,
  onAddMember,
  loadMembers,
  onRemoveMember,
  onEditMessage,
  onDeleteMessage,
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
  status: ConnectionStatus;
  notice: string | null;
  onSend: (content: string) => boolean;
  onAddMember: (username: string) => Promise<{ added: boolean }>;
  loadMembers: () => Promise<Member[]>;
  onRemoveMember: (userId: string) => Promise<void>;
  onEditMessage: (messageId: number, content: string) => Promise<void>;
  onDeleteMessage: (messageId: number) => Promise<void>;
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
  const bottomRef = useRef<HTMLDivElement>(null);

  // Keep the newest message in view.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    if (onSend(text)) setDraft(""); // if the line is down, keep what they typed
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
            {room.type === "direct" && room.otherAbout && (
              <span className="block truncate text-xs text-zinc-500">{room.otherAbout}</span>
            )}
            {room.type === "group" && room.description && (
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

      <div className="flex-1 space-y-2 overflow-y-auto p-4">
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

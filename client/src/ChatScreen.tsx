import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, roomLabel, type Room, type SearchResult, type User } from "./api.ts";
import Avatar from "./Avatar.tsx";
import ChatRoom from "./ChatRoom.tsx";
import ProfilePanel from "./ProfilePanel.tsx";
import Sidebar from "./Sidebar.tsx";
import { useChat } from "./useChat.ts";

type LoadState = { status: "loading" } | { status: "error"; message: string } | { status: "ready" };

export default function ChatScreen({
  user,
  onUserUpdated,
  onLogout,
  onSessionExpired,
}: {
  user: User;
  onUserUpdated: (user: User) => void;
  onLogout: () => void;
  onSessionExpired: () => void;
}) {
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [rooms, setRooms] = useState<Room[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [showProfile, setShowProfile] = useState(false);
  // A search result was clicked: scroll to this message once its room is open.
  const [pendingJump, setPendingJump] = useState<{ roomId: string; messageId: number } | null>(null);
  // useChat is created AFTER refreshRooms (it needs it), so refreshRooms reaches useChat's
  // "use the server's unread counts and ticks" function through this box, filled in below.
  const seedRef = useRef<(list: Room[]) => void>(() => undefined);
  const seedFrom = (list: Room[]) => seedRef.current(list);

  const refreshRooms = useCallback(async () => {
    const list = await api.rooms();
    setRooms(list);
    seedFrom(list);
    // If the room on screen is gone (we left, or were removed), move to #general instead of
    // showing a room we can no longer use. (null = "showing the list" on a phone: leave it.)
    setActiveId((current) => {
      if (current === null || list.some((r) => r.id === current)) return current;
      return (list.find((r) => r.isSystem) ?? list[0])?.id ?? null;
    });
  }, []);

  const roomIds = useMemo(() => rooms.map((r) => r.id), [rooms]);
  const dmRoomIds = useMemo(() => rooms.filter((r) => r.type === "direct").map((r) => r.id), [rooms]);
  const chat = useChat({
    roomIds,
    dmRoomIds,
    activeRoomId: activeId,
    userId: user.id,
    onSessionExpired,
    // A live note ("you were added to #club") arrived: re-read our rooms. The new room is then
    // joined automatically, because the connection watches the list of room ids.
    onRoomsChanged: () => {
      refreshRooms().catch(() => undefined);
    },
  });
  const {
    messagesByRoom,
    unread,
    receipts,
    typing,
    presence,
    hasMore,
    loadingOlder,
    loadOlder,
    ensureLoaded,
    status,
    notice,
    send,
    sendTyping,
    markRead,
    forgetRoom,
    applyMessage,
    seedFromRooms,
  } = chat;

  useEffect(() => {
    seedRef.current = seedFromRooms;
  });

  // Which rooms am I allowed in? The server tells us.
  useEffect(() => {
    let cancelled = false;
    api
      .rooms()
      .then((list) => {
        if (cancelled) return;
        setRooms(list);
        seedFrom(list);
        const first = list.find((r) => r.name === "general") ?? list[0];
        setActiveId((current) => current ?? first?.id ?? null);
        setLoad({ status: "ready" });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) onSessionExpired();
        else setLoad({ status: "error", message: "Could not load your rooms." });
      });
    return () => {
      cancelled = true;
    };
  }, [onSessionExpired]);

  const openRoom = useCallback(
    (roomId: string | null) => {
      setActiveId(roomId);
      if (roomId) markRead(roomId);
    },
    [markRead],
  );

  const openResult = useCallback(
    (result: SearchResult) => {
      openRoom(result.roomId);
      setPendingJump({ roomId: result.roomId, messageId: result.messageId });
    },
    [openRoom],
  );

  // Wraps any request: if our login expired, go to the login screen; otherwise let the
  // caller show the error.
  const guard = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T> => {
      try {
        return await action();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onSessionExpired();
        throw err;
      }
    },
    [onSessionExpired],
  );

  const search = useCallback((q: string) => guard(() => api.search(q)), [guard]);

  const createGroup = async (name: string) => {
    const room = await guard(() => api.createRoom(name));
    await guard(refreshRooms);
    openRoom(room.id);
  };

  const openDm = async (username: string) => {
    const room = await guard(() => api.openDm(username));
    await guard(refreshRooms);
    openRoom(room.id);
  };

  const saveAbout = async (about: string) => {
    const updated = await guard(() => api.updateAbout(about));
    onUserUpdated(updated);
  };

  // The privacy switch. Re-reading the list makes the other people's status appear / disappear.
  const savePresence = async (showPresence: boolean) => {
    const updated = await guard(() => api.setShowPresence(showPresence));
    onUserUpdated(updated);
    await guard(refreshRooms);
  };

  const logout = async () => {
    await api.logout().catch(() => undefined);
    onLogout();
  };

  const activeRoom = rooms.find((r) => r.id === activeId);

  return (
    <div className="mx-auto flex h-full max-w-4xl flex-col bg-white shadow-lg dark:bg-zinc-900">
      <header className="flex items-center justify-between bg-violet-600 px-4 py-3 text-white">
        <h1 className="text-lg font-semibold">Chat</h1>
        <div className="flex items-center gap-3 text-sm">
          <button
            onClick={() => setShowProfile((v) => !v)}
            aria-expanded={showProfile}
            className="flex items-center gap-2 rounded-full bg-white/10 py-0.5 pl-0.5 pr-3 hover:bg-white/20"
          >
            <Avatar name={user.username} size="sm" />
            <span>@{user.username}</span>
          </button>
        </div>
      </header>

      {showProfile && (
        <ProfilePanel
          user={user}
          onSave={saveAbout}
          onSavePresence={savePresence}
          onLogout={logout}
          onClose={() => setShowProfile(false)}
        />
      )}

      {load.status === "loading" && <p className="p-4 text-zinc-500">Loading…</p>}
      {load.status === "error" && <p className="p-4 text-red-600">{load.message}</p>}
      {load.status === "ready" && (
        <div className="flex min-h-0 flex-1">
          {/* Phones show EITHER the list OR the chat; wider screens show both. */}
          <Sidebar
            className={activeRoom ? "hidden md:flex" : "flex"}
            rooms={rooms}
            activeId={activeId}
            unread={unread}
            onSelect={openRoom}
            onCreateGroup={createGroup}
            onOpenDm={openDm}
            onSearch={search}
            onOpenResult={openResult}
          />
          {activeRoom ? (
            // key = room id: switching rooms starts with a fresh draft box
            <ChatRoom
              key={activeRoom.id}
              room={activeRoom}
              title={roomLabel(activeRoom)}
              user={user}
              messages={messagesByRoom[activeRoom.id] ?? []}
              receipt={receipts[activeRoom.id]}
              typingNames={Object.values(typing[activeRoom.id] ?? {})}
              // If I hide my own status, I don't see anyone else's either.
              presence={
                user.showPresence && activeRoom.otherUserId ? presence[activeRoom.otherUserId] : undefined
              }
              onTyping={() => sendTyping(activeRoom.id)}
              hasMore={hasMore[activeRoom.id] ?? false}
              loadingOlder={loadingOlder === activeRoom.id}
              onLoadOlder={() => void loadOlder(activeRoom.id)}
              onEnsureLoaded={(messageId) => ensureLoaded(activeRoom.id, messageId)}
              jumpToId={pendingJump?.roomId === activeRoom.id ? pendingJump.messageId : null}
              onJumpHandled={() => setPendingJump(null)}
              status={status}
              notice={notice}
              onSend={(content, replyTo) => send(activeRoom.id, content, replyTo)}
              onAddMember={(username) => guard(() => api.addMember(activeRoom.id, username))}
              loadMembers={() => guard(() => api.members(activeRoom.id))}
              onRemoveMember={(userId) => guard(() => api.removeMember(activeRoom.id, userId))}
              onEditMessage={async (messageId, content) => {
                applyMessage(await guard(() => api.editMessage(activeRoom.id, messageId, content)));
              }}
              onDeleteMessage={async (messageId) => {
                await guard(() => api.deleteMessage(activeRoom.id, messageId));
                // Show the placeholder now; everyone else gets it through the live note.
                const old = (messagesByRoom[activeRoom.id] ?? []).find((m) => m.id === messageId);
                if (old) applyMessage({ ...old, content: "", deletedAt: new Date().toISOString() });
              }}
              onReact={async (messageId, emoji) => {
                const updated = await guard(() =>
                  emoji ? api.react(activeRoom.id, messageId, emoji) : api.unreact(activeRoom.id, messageId),
                );
                applyMessage(updated);
              }}
              onDeleteChat={async () => {
                await guard(() => api.hideRoom(activeRoom.id));
                forgetRoom(activeRoom.id); // don't wait for the note
                await guard(refreshRooms); // it is gone from the list: we land on #general
              }}
              onEditRoom={async (changes) => {
                await guard(() => api.updateRoom(activeRoom.id, changes));
                await guard(refreshRooms);
              }}
              onSetRole={(userId, role) => guard(() => api.setRole(activeRoom.id, userId, role))}
              onTransfer={async (userId) => {
                await guard(() => api.transferRoom(activeRoom.id, userId));
                await guard(refreshRooms); // we are no longer the owner: the buttons change
              }}
              onDeleteRoom={async () => {
                await guard(() => api.deleteRoom(activeRoom.id));
                await guard(refreshRooms); // the room is gone: we land on #general
              }}
              onLeave={async () => {
                await guard(() => api.removeMember(activeRoom.id, user.id));
                await guard(refreshRooms);
              }}
              onBack={() => openRoom(null)}
            />
          ) : (
            <div className="hidden flex-1 items-center justify-center text-zinc-500 md:flex">
              Pick a chat, or start a new one.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

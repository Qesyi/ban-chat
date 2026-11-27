import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, roomLabel, type Room, type SearchResult, type User } from "./api.ts";
import ChatRoom from "./ChatRoom.tsx";
import ContactSheet from "./ContactSheet.tsx";
import NewChatSheet from "./NewChatSheet.tsx";
import ProfilePanel from "./ProfilePanel.tsx";
import Sheet from "./Sheet.tsx";
import Sidebar, { type Preview } from "./Sidebar.tsx";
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
  const [showNew, setShowNew] = useState(false);
  // Whose contact card is open (tap a name anywhere).
  const [contact, setContact] = useState<{ id: string; username: string } | null>(null);
  // How many unread messages the room had when I opened it (the chat draws an "N unread" line).
  const [openUnread, setOpenUnread] = useState<{ roomId: string; count: number } | null>(null);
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
    // If the room on screen is gone (we deleted it, left, or were removed), go back to the chat
    // list: nothing selected. (A phone shows the list; a wide screen shows "No chat selected".)
    setActiveId((current) => (current === null || list.some((r) => r.id === current) ? current : null));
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
    pending,
    send,
    retry,
    discard,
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
        // On a wide screen open #general straight away. On a phone start at the chat list instead
        // (the screen only has room for one of the two).
        const first = list.find((r) => r.name === "general") ?? list[0];
        const wide = window.matchMedia("(min-width: 768px)").matches;
        setActiveId((current) => current ?? (wide ? (first?.id ?? null) : null));
        if (wide && first) setOpenUnread((cur) => cur ?? { roomId: first.id, count: first.unreadCount });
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
      if (roomId) {
        setOpenUnread({ roomId, count: unread[roomId] ?? 0 }); // before the badge is cleared
        markRead(roomId);
      }
    },
    [markRead, unread],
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

  // "Delete chat" for a DM (from the contact card or by swiping its row): hidden from MY list only.
  const deleteChat = async (roomId: string) => {
    await guard(() => api.hideRoom(roomId));
    forgetRoom(roomId); // don't wait for the note
    await guard(refreshRooms); // it is gone from the list: back to the chat list
  };

  const loadProfile = useCallback((userId: string) => guard(() => api.profile(userId)), [guard]);

  const people = useCallback((q: string) => guard(() => api.people(q)), [guard]);

  const createGroup = async (name: string, memberIds: string[]) => {
    const room = await guard(() => api.createRoom(name, memberIds));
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

  // The browser tab shows how many unread messages there are: "(3) BorakApani".
  const baseTitle = useRef(document.title);
  const totalUnread = useMemo(() => Object.values(unread).reduce((sum, n) => sum + n, 0), [unread]);
  useEffect(() => {
    const base = baseTitle.current;
    document.title = totalUnread > 0 ? `(${totalUnread > 99 ? "99+" : totalUnread}) ${base}` : base;
    return () => {
      document.title = base;
    };
  }, [totalUnread]);

  const logout = async () => {
    await api.logout().catch(() => undefined);
    onLogout();
  };

  const activeRoom = rooms.find((r) => r.id === activeId);

  // The line under each chat's name: the newest message. The live list wins (it updates as people
  // talk); before a room is joined we use what the server sent with the room list.
  const previews = useMemo(() => {
    const out: Record<string, Preview | null> = {};
    for (const room of rooms) {
      const live = messagesByRoom[room.id];
      const m = live && live.length > 0 ? live[live.length - 1] : undefined;
      const source = m
        ? { userId: m.userId, username: m.username, content: m.content, createdAt: m.createdAt, deleted: m.deletedAt !== null }
        : room.lastMessage;
      if (!source) {
        out[room.id] = null;
        continue;
      }
      const who = source.userId === user.id ? "You" : source.username;
      // In a group say who spoke; in a DM only say it when it was me.
      const prefix = room.type === "group" || source.userId === user.id ? `${who}: ` : "";
      out[room.id] = {
        text: source.deleted ? "This message was deleted" : prefix + source.content,
        at: source.createdAt,
        deleted: source.deleted,
      };
    }
    return out;
  }, [rooms, messagesByRoom, user.id]);

  // #general is pinned at the top; below it the most recent conversation first, like every
  // messaging app. Chats with no messages go last.
  const sortedRooms = useMemo(
    () =>
      [...rooms].sort(
        (a, b) =>
          Number(b.isSystem) - Number(a.isSystem) ||
          (previews[b.id]?.at ?? "").localeCompare(previews[a.id]?.at ?? ""),
      ),
    [rooms, previews],
  );

  return (
    <div className="flex h-full flex-col bg-canvas text-ink">
      {status === "reconnecting" && (
        <div role="status" className="animate-fade bg-fill px-4 py-1.5 text-center text-xs font-medium text-ink-2">
          Connection lost. Reconnecting…
        </div>
      )}
      <div className="flex min-h-0 flex-1">
      {load.status === "loading" && <p className="p-6 text-ink-2">Loading…</p>}
      {load.status === "error" && <p className="p-6 text-danger">{load.message}</p>}
      {load.status === "ready" && (
        <>
          {/* Phones show EITHER the list OR the chat; wider screens show both. */}
          <Sidebar
            className={activeRoom ? "hidden md:flex" : "flex"}
            user={user}
            rooms={sortedRooms}
            previews={previews}
            activeId={activeId}
            unread={unread}
            presence={user.showPresence ? presence : {}}
            onSelect={openRoom}
            onDeleteChat={deleteChat}
            onNewChat={() => setShowNew(true)}
            onSearchPeople={people}
            onOpenPerson={openDm}
            onSearch={search}
            onOpenResult={openResult}
            onOpenProfile={() => setShowProfile(true)}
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
              pending={pending.filter((p) => p.roomId === activeRoom.id)}
              onRetry={retry}
              onDiscard={discard}
              unreadAtOpen={openUnread?.roomId === activeRoom.id ? openUnread.count : 0}
              onSend={(content, replyTo) => send(activeRoom.id, content, replyTo)}
              onAddMember={(username) => guard(() => api.addMember(activeRoom.id, username))}
              onSearchPeople={people}
              onOpenContact={(id, username) => setContact({ id, username })}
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
                await guard(refreshRooms); // the room is gone: we go back to the chat list
              }}
              onLeave={async () => {
                await guard(() => api.removeMember(activeRoom.id, user.id));
                await guard(refreshRooms);
              }}
              onBack={() => openRoom(null)}
            />
          ) : (
            <div className="hidden flex-1 flex-col items-center justify-center gap-1 bg-surface text-center md:flex">
              <p className="text-lg font-semibold text-ink">No chat selected</p>
              <p className="text-sm text-ink-2">Pick a conversation, or start a new one.</p>
              <button
                onClick={() => setShowNew(true)}
                className="mt-3 rounded-full bg-accent px-5 py-2 text-sm font-semibold text-on-accent hover:bg-accent-hover"
              >
                New chat
              </button>
            </div>
          )}
        </>
      )}

      </div>

      {showNew && (
        <NewChatSheet
          search={people}
          onOpenDm={async (username) => {
            await openDm(username);
            setShowNew(false);
          }}
          onCreateGroup={async (name, memberIds) => {
            await createGroup(name, memberIds);
            setShowNew(false);
          }}
          onClose={() => setShowNew(false)}
        />
      )}

      {contact && (
        <ContactSheet
          person={contact}
          presence={user.showPresence ? presence[contact.id] : undefined}
          loadProfile={loadProfile}
          onMessage={openDm}
          onOpenGroup={openRoom}
          onDeleteChat={deleteChat}
          onClose={() => setContact(null)}
        />
      )}

      {showProfile && (
        <Sheet title="Profile" onClose={() => setShowProfile(false)}>
          <ProfilePanel user={user} onSave={saveAbout} onSavePresence={savePresence} onLogout={logout} />
        </Sheet>
      )}
    </div>
  );
}

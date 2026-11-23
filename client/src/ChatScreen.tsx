import { useEffect, useState } from "react";
import { api, ApiError, type Room, type User } from "./api.ts";
import ChatRoom from "./ChatRoom.tsx";

type RoomsState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; room: Room };

export default function ChatScreen({
  user,
  onLogout,
  onSessionExpired,
}: {
  user: User;
  onLogout: () => void;
  onSessionExpired: () => void;
}) {
  const [state, setState] = useState<RoomsState>({ status: "loading" });

  // Which room do we open? The server tells us which rooms we're allowed in.
  useEffect(() => {
    let cancelled = false;
    api
      .rooms()
      .then((rooms) => {
        if (cancelled) return;
        const room = rooms.find((r) => r.name === "general") ?? rooms[0];
        setState(room ? { status: "ready", room } : { status: "error", message: "You are not in any rooms yet." });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) onSessionExpired();
        else setState({ status: "error", message: "Could not load your rooms." });
      });
    return () => {
      cancelled = true;
    };
  }, [onSessionExpired]);

  const logout = async () => {
    await api.logout().catch(() => undefined);
    onLogout();
  };

  return (
    <div className="mx-auto flex h-full max-w-2xl flex-col bg-white shadow-lg dark:bg-zinc-900">
      <header className="flex items-center justify-between bg-violet-600 px-4 py-3 text-white">
        <h1 className="text-lg font-semibold">Chat</h1>
        <div className="flex items-center gap-3 text-sm">
          <span>@{user.username}</span>
          <button onClick={logout} className="rounded-full bg-white/20 px-3 py-1 hover:bg-white/30">
            Log out
          </button>
        </div>
      </header>

      {state.status === "loading" && <p className="p-4 text-zinc-500">Loading…</p>}
      {state.status === "error" && <p className="p-4 text-red-600">{state.message}</p>}
      {state.status === "ready" && (
        // key = room id, so switching rooms later starts a fresh connection and message list
        <ChatRoom key={state.room.id} room={state.room} user={user} onSessionExpired={onSessionExpired} />
      )}
    </div>
  );
}

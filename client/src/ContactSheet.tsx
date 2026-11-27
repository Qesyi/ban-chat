import { useEffect, useRef, useState } from "react";
import { errorText, type Profile } from "./api.ts";
import Avatar from "./Avatar.tsx";
import { lastSeenText } from "./format.ts";
import Sheet from "./Sheet.tsx";
import type { Presence } from "./useChat.ts";

// Someone's profile card: who they are, the groups you share, message them, delete your chat with them.
export default function ContactSheet({
  person,
  presence,
  loadProfile,
  onMessage,
  onOpenGroup,
  onDeleteChat,
  onClose,
}: {
  person: { id: string; username: string };
  presence: Presence | undefined; // only known for people I have a DM with (and only if they allow it)
  loadProfile: (userId: string) => Promise<Profile>;
  onMessage: (username: string) => Promise<void>;
  onOpenGroup: (roomId: string) => void;
  onDeleteChat: (roomId: string) => Promise<void>;
  onClose: () => void;
}) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // The parent passes a fresh function every render: keep the latest in a ref (no refetch loops).
  const loadRef = useRef(loadProfile);
  useEffect(() => {
    loadRef.current = loadProfile;
  });
  useEffect(() => {
    let cancelled = false;
    loadRef
      .current(person.id)
      .then((p) => !cancelled && setProfile(p))
      .catch((err: unknown) => !cancelled && setError(errorText(err)));
    return () => {
      cancelled = true;
    };
  }, [person.id]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  const about = profile?.user.about;
  const status = presence?.online ? "online" : presence?.lastSeen ? lastSeenText(presence.lastSeen) : null;

  return (
    <Sheet title="Contact info" onClose={onClose}>
      <div className="flex flex-col items-center gap-0.5 pb-4 text-center">
        <Avatar name={person.username} size="lg" online={presence?.online === true} />
        <p className="mt-2 text-xl font-semibold tracking-tight text-ink">@{person.username}</p>
        {status && <p className={"text-xs " + (presence?.online ? "text-ok" : "text-ink-2")}>{status}</p>}
        {about && <p className="mt-1 max-w-xs text-sm text-ink-2">{about}</p>}
        <button
          onClick={() => void run(() => onMessage(person.username))}
          disabled={busy}
          className="mt-3 rounded-full bg-accent px-6 py-2 text-[15px] font-semibold text-on-accent hover:bg-accent-hover disabled:opacity-50"
        >
          Message
        </button>
      </div>

      {error && (
        <p role="alert" className="mb-3 rounded-xl bg-fill px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}
      {!profile && !error && <p className="py-2 text-center text-sm text-ink-2">Loading…</p>}

      {profile && (
        <div className="space-y-3 text-sm">
          <div>
            <p className="px-1 pb-1 text-xs font-medium text-ink-2">
              {profile.commonGroups.length === 0
                ? "No groups in common"
                : `${profile.commonGroups.length} ${profile.commonGroups.length === 1 ? "group" : "groups"} in common`}
            </p>
            {profile.commonGroups.length > 0 && (
              <ul className="divide-y divide-line overflow-hidden rounded-2xl bg-fill">
                {profile.commonGroups.map((g) => (
                  <li key={g.id}>
                    <button
                      onClick={() => {
                        onOpenGroup(g.id);
                        onClose();
                      }}
                      className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-fill-2"
                    >
                      <Avatar name={g.name} size="md" />
                      <span className="truncate font-medium text-ink">#{g.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {profile.dmRoomId &&
            (confirmDelete ? (
              <div className="space-y-2 rounded-2xl bg-fill p-3">
                <p className="text-xs text-ink-2">
                  This removes the chat from YOUR list. @{person.username} keeps their copy, and a new message from
                  either of you brings the chat back (without the old messages).
                </p>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => {
                      const dmId = profile.dmRoomId;
                      if (dmId) void run(() => onDeleteChat(dmId));
                    }}
                    disabled={busy}
                    className="rounded-full bg-danger px-4 py-1.5 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40"
                  >
                    Delete for me
                  </button>
                  <button
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-full px-3 py-1.5 text-sm text-ink-2 hover:bg-fill-2"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                onClick={() => setConfirmDelete(true)}
                className="w-full rounded-2xl bg-fill py-3 text-[15px] font-semibold text-danger hover:bg-fill-2"
              >
                Delete chat
              </button>
            ))}
        </div>
      )}
    </Sheet>
  );
}

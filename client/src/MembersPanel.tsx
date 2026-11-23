import { useEffect, useRef, useState } from "react";
import { errorText, type Member, type Room, type User } from "./api.ts";
import Avatar from "./Avatar.tsx";

export default function MembersPanel({
  room,
  user,
  loadMembers,
  onRemove,
  onLeave,
}: {
  room: Room;
  user: User;
  loadMembers: () => Promise<Member[]>;
  onRemove: (userId: string) => Promise<void>;
  onLeave: () => Promise<void>;
}) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [reloads, setReloads] = useState(0); // bump to re-read the list

  // The parent passes a fresh function every render: keep the latest in a ref so that does not
  // make us re-fetch over and over.
  const loadRef = useRef(loadMembers);
  useEffect(() => {
    loadRef.current = loadMembers;
  });

  useEffect(() => {
    let cancelled = false;
    loadRef
      .current()
      .then((list) => !cancelled && setMembers(list))
      .catch((err: unknown) => !cancelled && setError(errorText(err)));
    return () => {
      cancelled = true;
    };
  }, [reloads]);

  const remove = async (member: Member) => {
    setBusy(true);
    setError(null);
    try {
      await onRemove(member.id);
      setReloads((n) => n + 1);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    setBusy(true);
    setError(null);
    try {
      await onLeave(); // on success this whole screen goes away
    } catch (err) {
      setError(errorText(err));
      setConfirmLeave(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-h-56 overflow-y-auto border-b border-zinc-200 px-4 py-3 text-sm dark:border-zinc-800">
      {error && (
        <p role="alert" className="mb-2 text-xs text-red-600">
          {error}
        </p>
      )}

      {members === null && !error && <p className="text-zinc-500">Loading…</p>}
      <ul className="space-y-1">
        {members?.map((m) => (
          <li key={m.id} className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2">
              <Avatar name={m.username} size="sm" />
              <span className="min-w-0">
                <span className="block truncate text-zinc-900 dark:text-zinc-100">
                  @{m.username}
                  {m.isCreator && <span className="ml-2 text-xs text-zinc-500">creator</span>}
                  {m.id === user.id && <span className="ml-2 text-xs text-zinc-500">you</span>}
                </span>
                {m.about && <span className="block truncate text-xs text-zinc-500">{m.about}</span>}
              </span>
            </span>
            {room.isCreator && m.id !== user.id && (
              <button
                onClick={() => remove(m)}
                disabled={busy}
                className="text-xs text-red-600 hover:underline disabled:opacity-50"
              >
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>

      {room.isCreator ? (
        <p className="mt-3 text-xs text-zinc-500">As the creator you can't leave this group yet.</p>
      ) : confirmLeave ? (
        <div className="mt-3 flex items-center gap-3 text-xs">
          <button onClick={leave} disabled={busy} className="font-medium text-red-600 hover:underline disabled:opacity-50">
            Really leave?
          </button>
          <button onClick={() => setConfirmLeave(false)} className="text-zinc-500 hover:underline">
            Cancel
          </button>
        </div>
      ) : (
        <button onClick={() => setConfirmLeave(true)} className="mt-3 text-xs text-red-600 hover:underline">
          Leave group
        </button>
      )}
    </div>
  );
}

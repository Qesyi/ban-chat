import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { errorText, type Member, type Room, type User } from "./api.ts";
import Avatar from "./Avatar.tsx";

const link = "text-xs hover:underline disabled:opacity-50";

export default function MembersPanel({
  room,
  user,
  loadMembers,
  onRemove,
  onEdit,
  onSetRole,
  onTransfer,
  onDelete,
  onLeave,
}: {
  room: Room;
  user: User;
  loadMembers: () => Promise<Member[]>;
  onRemove: (userId: string) => Promise<void>;
  onEdit: (changes: { name?: string; description?: string }) => Promise<void>;
  onSetRole: (userId: string, role: "admin" | "member") => Promise<void>;
  onTransfer: (userId: string) => Promise<void>;
  onDelete: () => Promise<void>;
  onLeave: () => Promise<void>;
}) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmTransfer, setConfirmTransfer] = useState<string | null>(null); // user id
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [typedName, setTypedName] = useState("");
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState(room.name ?? "");
  const [descDraft, setDescDraft] = useState(room.description ?? "");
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

  // Run one action: show the server's reason if it fails, re-read the list if it works.
  const run = async (action: () => Promise<void>, { reload = true }: { reload?: boolean } = {}) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      if (reload) setReloads((n) => n + 1);
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (e: FormEvent) => {
    e.preventDefault();
    const changes: { name?: string; description?: string } = {};
    if (nameDraft.trim() !== (room.name ?? "")) changes.name = nameDraft.trim();
    if (descDraft.trim() !== (room.description ?? "")) changes.description = descDraft.trim();
    if (Object.keys(changes).length === 0) {
      setEditing(false);
      return;
    }
    if (await run(() => onEdit(changes), { reload: false })) setEditing(false);
  };

  const isOwner = room.isOwner;
  const nameMatches = typedName.trim().toLowerCase() === (room.name ?? "").toLowerCase();

  return (
    <div className="max-h-72 overflow-y-auto border-b border-zinc-200 px-4 py-3 text-sm dark:border-zinc-800">
      {error && (
        <p role="alert" className="mb-2 text-xs text-red-600">
          {error}
        </p>
      )}

      {room.canManage &&
        (editing ? (
          <form onSubmit={saveEdit} className="mb-3 space-y-2">
            <input
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              maxLength={32}
              aria-label="Group name"
              className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-zinc-900 outline-none focus:border-violet-500 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
            />
            <textarea
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
              maxLength={200}
              rows={2}
              placeholder="Group description (optional)"
              aria-label="Group description"
              className="w-full resize-none rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-zinc-900 outline-none focus:border-violet-500 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
            />
            <div className="flex items-center gap-3">
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-violet-600 px-3 py-1 text-xs font-medium text-white hover:bg-violet-500 disabled:opacity-50"
              >
                Save
              </button>
              <button type="button" onClick={() => setEditing(false)} className={link + " text-zinc-500"}>
                Cancel
              </button>
              <span className="ml-auto text-xs text-zinc-500">{descDraft.length}/200</span>
            </div>
          </form>
        ) : (
          <button
            onClick={() => {
              setNameDraft(room.name ?? "");
              setDescDraft(room.description ?? "");
              setEditing(true);
            }}
            className={link + " mb-3 text-violet-600"}
          >
            Edit name &amp; description
          </button>
        ))}

      {members === null && !error && <p className="text-zinc-500">Loading…</p>}
      <ul className="space-y-2">
        {members?.map((m) => {
          const isMe = m.id === user.id;
          // Owner may remove anyone; an admin only regular members. (The server enforces this too.)
          const canRemove = !isMe && (isOwner || (room.canManage && m.role === "member"));
          return (
            <li key={m.id} className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2">
                <Avatar name={m.username} size="sm" />
                <span className="min-w-0">
                  <span className="block truncate text-zinc-900 dark:text-zinc-100">
                    @{m.username}
                    {m.role === "owner" && <span className="ml-2 text-xs text-zinc-500">owner</span>}
                    {m.role === "admin" && <span className="ml-2 text-xs text-violet-600">admin</span>}
                    {isMe && <span className="ml-2 text-xs text-zinc-500">you</span>}
                  </span>
                  {m.about && <span className="block truncate text-xs text-zinc-500">{m.about}</span>}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-3">
                {isOwner && !isMe && confirmTransfer === m.id ? (
                  <>
                    <button
                      onClick={() => run(() => onTransfer(m.id))}
                      disabled={busy}
                      className={link + " font-medium text-red-600"}
                    >
                      Hand over?
                    </button>
                    <button onClick={() => setConfirmTransfer(null)} className={link + " text-zinc-500"}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    {isOwner && !isMe && (
                      <>
                        <button
                          onClick={() => run(() => onSetRole(m.id, m.role === "admin" ? "member" : "admin"))}
                          disabled={busy}
                          className={link + " text-violet-600"}
                        >
                          {m.role === "admin" ? "Remove admin" : "Make admin"}
                        </button>
                        <button onClick={() => setConfirmTransfer(m.id)} className={link + " text-violet-600"}>
                          Make owner
                        </button>
                      </>
                    )}
                    {canRemove && (
                      <button
                        onClick={() => run(() => onRemove(m.id))}
                        disabled={busy}
                        className={link + " text-red-600"}
                      >
                        Remove
                      </button>
                    )}
                  </>
                )}
              </span>
            </li>
          );
        })}
      </ul>

      {isOwner ? (
        <div className="mt-3 space-y-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
          <p className="text-xs text-zinc-500">
            To leave, first hand the group to someone else ("Make owner"), or delete it.
          </p>
          {confirmDelete ? (
            <div className="space-y-2">
              <p className="text-xs text-red-600">
                This deletes the group and ALL its messages for everyone. It cannot be undone. Type{" "}
                <b>{room.name}</b> to confirm.
              </p>
              <div className="flex items-center gap-2">
                <input
                  value={typedName}
                  onChange={(e) => setTypedName(e.target.value)}
                  aria-label="Type the group name to confirm"
                  className="min-w-0 flex-1 rounded-lg border border-zinc-300 bg-white px-3 py-1 text-zinc-900 outline-none focus:border-red-500 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
                />
                <button
                  onClick={() => run(onDelete, { reload: false })}
                  disabled={busy || !nameMatches}
                  className="rounded-lg bg-red-600 px-3 py-1 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50"
                >
                  Delete forever
                </button>
                <button
                  onClick={() => {
                    setConfirmDelete(false);
                    setTypedName("");
                  }}
                  className={link + " text-zinc-500"}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button onClick={() => setConfirmDelete(true)} className={link + " text-red-600"}>
              Delete group
            </button>
          )}
        </div>
      ) : confirmLeave ? (
        <div className="mt-3 flex items-center gap-3 text-xs">
          <button
            onClick={async () => {
              if (!(await run(onLeave, { reload: false }))) setConfirmLeave(false);
            }}
            disabled={busy}
            className="font-medium text-red-600 hover:underline disabled:opacity-50"
          >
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

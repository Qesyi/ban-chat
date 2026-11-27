import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { errorText, type Member, type Person, type Room, type User } from "./api.ts";
import Avatar from "./Avatar.tsx";
import PeoplePicker from "./PeoplePicker.tsx";

// Small text actions inside a member row.
const act = "text-xs font-medium hover:underline disabled:opacity-50";
const field =
  "w-full rounded-xl bg-fill px-3 py-2 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent";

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
  onAddMember,
  onSearchPeople,
  onOpenContact,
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
  onAddMember: (username: string) => Promise<{ added: boolean }>;
  onSearchPeople: (q: string) => Promise<Person[]>;
  onOpenContact: (userId: string, username: string) => void;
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
  const [view, setView] = useState<"main" | "add">("main");
  const [justAdded, setJustAdded] = useState<Set<string>>(new Set());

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

  const addPerson = (p: Person) =>
    void run(
      async () => {
        await onAddMember(p.username);
        setJustAdded((set) => new Set(set).add(p.id));
      },
      { reload: true },
    );

  // "Add people": the same phonebook as New chat, right inside Group info.
  if (view === "add") {
    const inGroup = new Set((members ?? []).map((m) => m.id));
    return (
      <div className="text-sm">
        <button
          onClick={() => setView("main")}
          className="mb-2 flex items-center gap-1 rounded-full py-1 pr-3 text-[15px] font-medium text-accent hover:underline"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m15 18-6-6 6-6" />
          </svg>
          Group info
        </button>
        {error && (
          <p role="alert" className="mb-2 rounded-xl bg-fill px-3 py-2 text-xs text-danger">
            {error}
          </p>
        )}
        <PeoplePicker
          search={onSearchPeople}
          onPick={addPerson}
          disabledNote={(p) => (justAdded.has(p.id) ? "Added ✓" : inGroup.has(p.id) ? "In group" : null)}
        />
      </div>
    );
  }

  return (
    <div className="text-sm">
      {/* Who this group is. */}
      <div className="flex flex-col items-center gap-0.5 pb-4 text-center">
        <Avatar name={room.name ?? "group"} size="lg" members={room.memberNames} />
        <p className="mt-2 text-xl font-semibold tracking-tight text-ink">#{room.name}</p>
        {room.description && <p className="text-sm text-ink-2">{room.description}</p>}
        {members && (
          <p className="text-xs text-ink-3">
            {members.length} {members.length === 1 ? "member" : "members"}
          </p>
        )}
        {room.canManage && !editing && (
          <button
            onClick={() => {
              setNameDraft(room.name ?? "");
              setDescDraft(room.description ?? "");
              setEditing(true);
            }}
            className="mt-2 rounded-full bg-fill px-3.5 py-1.5 text-xs font-semibold text-accent hover:bg-fill-2"
          >
            Edit name &amp; description
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className="mb-3 rounded-xl bg-fill px-3 py-2 text-xs text-danger">
          {error}
        </p>
      )}

      {room.canManage && editing && (
        <form onSubmit={saveEdit} className="mb-4 space-y-2">
          <input
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            maxLength={32}
            aria-label="Group name"
            className={field}
          />
          <textarea
            value={descDraft}
            onChange={(e) => setDescDraft(e.target.value)}
            maxLength={200}
            rows={2}
            placeholder="Group description (optional)"
            aria-label="Group description"
            className={field + " resize-none"}
          />
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={busy}
              className="rounded-full bg-accent px-4 py-1.5 text-sm font-semibold text-on-accent hover:bg-accent-hover disabled:opacity-40"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-full px-3 py-1.5 text-sm text-ink-2 hover:bg-fill"
            >
              Cancel
            </button>
            <span className="ml-auto text-xs text-ink-3">{descDraft.length}/200</span>
          </div>
        </form>
      )}

      {/* Members: one rounded card, hairlines between rows. */}
      {members === null && !error && <p className="py-2 text-center text-ink-2">Loading…</p>}
      {members && (
        <ul className="divide-y divide-line overflow-hidden rounded-2xl bg-fill">
          {room.canManage && (
            <li>
              <button
                onClick={() => {
                  setError(null);
                  setView("add");
                }}
                className="flex w-full items-center gap-3 px-3 py-2.5 text-left font-medium text-accent hover:bg-fill-2"
              >
                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-accent-soft">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                </span>
                Add people
              </button>
            </li>
          )}
          {members.map((m) => {
            const isMe = m.id === user.id;
            // Owner may remove anyone; an admin only regular members. (The server enforces this too.)
            const canRemove = !isMe && (isOwner || (room.canManage && m.role === "member"));
            const hasActions = (isOwner && !isMe) || canRemove;
            return (
              <li key={m.id} className="px-3 py-2.5">
                <button
                  type="button"
                  onClick={() => onOpenContact(m.id, m.username)}
                  disabled={isMe}
                  className="flex w-full items-center gap-3 text-left disabled:cursor-default"
                >
                  <Avatar name={m.username} size="md" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-ink">@{m.username}</span>
                      {m.role === "owner" && (
                        <span className="shrink-0 rounded-full bg-fill-2 px-2 py-0.5 text-[10px] font-semibold text-ink-2">
                          owner
                        </span>
                      )}
                      {m.role === "admin" && (
                        <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-semibold text-accent">
                          admin
                        </span>
                      )}
                      {isMe && <span className="shrink-0 text-[11px] text-ink-3">you</span>}
                    </span>
                    {m.about && <span className="block truncate text-xs text-ink-2">{m.about}</span>}
                  </span>
                </button>

                {hasActions && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 pl-12">
                    {isOwner && !isMe && confirmTransfer === m.id ? (
                      <>
                        <button
                          onClick={() => run(() => onTransfer(m.id))}
                          disabled={busy}
                          className={act + " text-danger"}
                        >
                          Hand the group over?
                        </button>
                        <button onClick={() => setConfirmTransfer(null)} className={act + " text-ink-2"}>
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
                              className={act + " text-accent"}
                            >
                              {m.role === "admin" ? "Remove admin" : "Make admin"}
                            </button>
                            <button onClick={() => setConfirmTransfer(m.id)} className={act + " text-accent"}>
                              Make owner
                            </button>
                          </>
                        )}
                        {canRemove && (
                          <button
                            onClick={() => run(() => onRemove(m.id))}
                            disabled={busy}
                            className={act + " text-danger"}
                          >
                            Remove
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* Leave / delete. */}
      <div className="mt-4 space-y-2">
        {isOwner ? (
          <>
            <p className="px-1 text-xs text-ink-2">
              To leave, first hand the group to someone else ("Make owner"), or delete it.
            </p>
            {confirmDelete ? (
              <div className="space-y-2 rounded-2xl bg-fill p-3">
                <p className="text-xs text-danger">
                  This deletes the group and ALL its messages for everyone. It cannot be undone. Type{" "}
                  <b>{room.name}</b> to confirm.
                </p>
                <input
                  value={typedName}
                  onChange={(e) => setTypedName(e.target.value)}
                  aria-label="Type the group name to confirm"
                  className={field + " bg-surface"}
                />
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => run(onDelete, { reload: false })}
                    disabled={busy || !nameMatches}
                    className="rounded-full bg-danger px-4 py-1.5 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40"
                  >
                    Delete forever
                  </button>
                  <button
                    onClick={() => {
                      setConfirmDelete(false);
                      setTypedName("");
                    }}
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
                Delete group
              </button>
            )}
          </>
        ) : confirmLeave ? (
          <div className="flex items-center gap-2 rounded-2xl bg-fill p-3">
            <button
              onClick={async () => {
                if (!(await run(onLeave, { reload: false }))) setConfirmLeave(false);
              }}
              disabled={busy}
              className="rounded-full bg-danger px-4 py-1.5 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40"
            >
              Really leave?
            </button>
            <button onClick={() => setConfirmLeave(false)} className="rounded-full px-3 py-1.5 text-sm text-ink-2 hover:bg-fill-2">
              Cancel
            </button>
          </div>
        ) : (
          <button
            onClick={() => setConfirmLeave(true)}
            className="w-full rounded-2xl bg-fill py-3 text-[15px] font-semibold text-danger hover:bg-fill-2"
          >
            Leave group
          </button>
        )}
      </div>
    </div>
  );
}

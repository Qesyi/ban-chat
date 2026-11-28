import { useEffect, useRef, useState } from "react";
import type { Member } from "./api.ts";
import Avatar from "./Avatar.tsx";
import Sheet from "./Sheet.tsx";

// Someone a secret message is hidden from.
export type Hidden = { id: string; username: string };

// "Hide this message from…": tick the people who should NOT get the next message. They stay in the
// group and see everything else; only this one message skips them.
export default function HideFromSheet({
  loadMembers,
  meId,
  chosen,
  onChange,
  onClose,
}: {
  loadMembers: () => Promise<Member[]>;
  meId: string;
  chosen: Hidden[];
  onChange: (next: Hidden[]) => void;
  onClose: () => void;
}) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [failed, setFailed] = useState(false);
  const loadRef = useRef(loadMembers);

  useEffect(() => {
    let off = false;
    loadRef
      .current()
      .then((list) => !off && setMembers(list.filter((m) => m.id !== meId)))
      .catch(() => !off && setFailed(true));
    return () => {
      off = true;
    };
  }, [meId]);

  const isChosen = (id: string) => chosen.some((c) => c.id === id);
  const toggle = (m: Member) =>
    onChange(isChosen(m.id) ? chosen.filter((c) => c.id !== m.id) : [...chosen, { id: m.id, username: m.username }]);
  // At least one other person must still get the message.
  const everyoneHidden = members !== null && members.length > 0 && chosen.length >= members.length;

  return (
    <Sheet title="Hide next message from…" onClose={onClose}>
      <p className="pb-2 text-sm text-ink-2">They stay in the group and see everything else. Only your next message skips them.</p>
      {!members && !failed && <p className="py-4 text-sm text-ink-2">Loading…</p>}
      {failed && <p className="py-4 text-sm text-danger">Could not load the members. Try again.</p>}
      <ul className="space-y-0.5">
        {members?.map((m) => {
          const on = isChosen(m.id);
          return (
            <li key={m.id}>
              <button
                onClick={() => toggle(m)}
                aria-pressed={on}
                className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-fill"
              >
                <Avatar name={m.username} size="md" />
                <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-ink">@{m.username}</span>
                <span
                  aria-hidden="true"
                  className={
                    "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs " +
                    (on ? "border-secret bg-secret text-white" : "border-line text-transparent")
                  }
                >
                  ✓
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {everyoneHidden && (
        <p role="alert" className="pt-2 text-sm text-danger">
          Someone has to receive it: leave at least one person unticked.
        </p>
      )}
      <div className="flex items-center justify-between gap-3 pt-4">
        <button onClick={() => onChange([])} disabled={chosen.length === 0} className="text-sm font-medium text-ink-2 hover:text-ink disabled:opacity-40">
          Clear
        </button>
        <button
          onClick={onClose}
          disabled={everyoneHidden}
          className="rounded-full bg-accent px-5 py-2 text-sm font-semibold text-on-accent hover:bg-accent-hover disabled:opacity-40"
        >
          Done
        </button>
      </div>
    </Sheet>
  );
}

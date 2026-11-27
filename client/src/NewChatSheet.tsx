import { useState } from "react";
import type { FormEvent } from "react";
import { errorText, type Person } from "./api.ts";
import Avatar from "./Avatar.tsx";
import PeoplePicker from "./PeoplePicker.tsx";
import Sheet from "./Sheet.tsx";

// "New chat": pick one person to message, or pick several and name a group.
export default function NewChatSheet({
  search,
  onOpenDm,
  onCreateGroup,
  onClose,
}: {
  search: (q: string) => Promise<Person[]>;
  onOpenDm: (username: string) => Promise<void>;
  onCreateGroup: (name: string, memberIds: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<"chat" | "group">("chat");
  const [step, setStep] = useState<"pick" | "name">("pick");
  const [chosen, setChosen] = useState<Person[]>([]);
  const [groupName, setGroupName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action(); // on success the screen closes this sheet
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  const toggle = (p: Person) =>
    setChosen((list) => (list.some((x) => x.id === p.id) ? list.filter((x) => x.id !== p.id) : [...list, p]));

  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(() =>
      onCreateGroup(
        groupName.trim(),
        chosen.map((p) => p.id),
      ),
    );
  };

  const switchMode = (next: "chat" | "group") => {
    setMode(next);
    setStep("pick");
    setError(null);
  };

  const chips = (
    <ul className="flex flex-wrap gap-1.5">
      {chosen.map((p) => (
        <li key={p.id}>
          <button
            onClick={() => toggle(p)}
            aria-label={`Remove ${p.username}`}
            className="flex items-center gap-1.5 rounded-full bg-fill py-1 pl-1 pr-2.5 text-sm text-ink hover:bg-fill-2"
          >
            <Avatar name={p.username} size="sm" />@{p.username}
            <span aria-hidden="true" className="text-ink-3">✕</span>
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <Sheet title={mode === "chat" ? "New chat" : step === "pick" ? "New group" : "Group name"} onClose={onClose}>
      {step === "pick" && (
        <div className="mb-2 grid grid-cols-2 gap-1 rounded-xl bg-fill p-1 text-sm font-medium">
          {(["chat", "group"] as const).map((m) => (
            <button
              key={m}
              onClick={() => switchMode(m)}
              aria-pressed={mode === m}
              className={
                "rounded-lg py-1.5 transition-colors " +
                (mode === m ? "bg-surface text-ink shadow-sm" : "text-ink-2 hover:text-ink")
              }
            >
              {m === "chat" ? "Message" : "New group"}
            </button>
          ))}
        </div>
      )}

      {error && (
        <p role="alert" className="mb-2 rounded-xl bg-fill px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}

      {step === "pick" && mode === "chat" && (
        <PeoplePicker search={search} onPick={(p) => void run(() => onOpenDm(p.username))} />
      )}

      {step === "pick" && mode === "group" && (
        <>
          {chosen.length > 0 && <div className="mb-1 mt-2">{chips}</div>}
          <PeoplePicker search={search} onPick={toggle} selectedIds={new Set(chosen.map((p) => p.id))} />
          <div className="sticky bottom-0 -mx-5 bg-surface px-5 pb-1 pt-3">
            <button
              onClick={() => setStep("name")}
              className="w-full rounded-full bg-accent py-2.5 text-[15px] font-semibold text-on-accent hover:bg-accent-hover"
            >
              {chosen.length === 0 ? "Next (just you for now)" : `Next · ${chosen.length} selected`}
            </button>
          </div>
        </>
      )}

      {step === "name" && (
        <form onSubmit={create} className="space-y-4">
          {chosen.length > 0 ? chips : <p className="text-sm text-ink-2">Just you for now. You can add people later.</p>}
          <label className="block space-y-1.5 text-xs font-medium text-ink-2">
            Group name
            <input
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="weekend-plans"
              maxLength={32}
              autoFocus
              className="w-full rounded-xl bg-fill px-3.5 py-2.5 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent"
            />
            <span className="block font-normal text-ink-3">3-32 characters: letters, numbers, _ or -</span>
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setStep("pick");
                setError(null);
              }}
              className="rounded-full px-4 py-2 text-[15px] text-ink-2 hover:bg-fill"
            >
              Back
            </button>
            <button
              type="submit"
              disabled={busy || groupName.trim().length < 3}
              className="flex-1 rounded-full bg-accent py-2.5 text-[15px] font-semibold text-on-accent hover:bg-accent-hover disabled:opacity-40"
            >
              {busy ? "Creating…" : "Create group"}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}

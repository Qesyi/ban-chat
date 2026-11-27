import { useEffect, useState } from "react";
import type { Person } from "./api.ts";
import Avatar from "./Avatar.tsx";

// The "phonebook": a search box and a list of people. Empty box = people you already chat with;
// typing searches everyone. Used by New chat, New group and Add people.
export default function PeoplePicker({
  search,
  onPick,
  selectedIds,
  disabledNote,
}: {
  search: (q: string) => Promise<Person[]>;
  onPick: (person: Person) => void;
  // Group mode: these people get a tick.
  selectedIds?: Set<string>;
  // People who cannot be picked, with the reason shown on their row ("In group", "Added").
  disabledNote?: (person: Person) => string | null;
}) {
  const [query, setQuery] = useState("");
  // The answer remembers WHICH query it is for, so a slow old answer can never be shown for a newer one.
  const [answer, setAnswer] = useState<{ q: string; people: Person[]; failed: boolean } | null>(null);
  const q = query.trim().toLowerCase();

  // The suggestions load straight away; searches wait until the user pauses typing (250 ms).
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(
      () => {
        search(q)
          .then((people) => !cancelled && setAnswer({ q, people, failed: false }))
          .catch(() => !cancelled && setAnswer({ q, people: [], failed: true }));
      },
      q === "" ? 0 : 250,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, search]);

  const current = answer?.q === q ? answer : null;

  return (
    <div>
      <div className="sticky top-0 z-10 -mx-5 bg-surface px-5 pb-2 pt-1">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by username"
          aria-label="Search people"
          maxLength={32}
          autoFocus
          className="w-full rounded-xl bg-fill px-3.5 py-2.5 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent"
        />
      </div>

      <p className="px-1 pb-1 pt-2 text-xs font-medium text-ink-2">{q === "" ? "People you chat with" : "Results"}</p>

      {!current && <p className="px-1 py-4 text-sm text-ink-2">{q === "" ? "Loading…" : "Searching…"}</p>}
      {current?.failed && <p className="px-1 py-4 text-sm text-danger">Could not load people. Try again.</p>}
      {current && !current.failed && current.people.length === 0 && (
        <p className="px-1 py-4 text-sm text-ink-2">
          {q === ""
            ? "Nobody here yet. Type a username above to find someone."
            : "No one found. Check the spelling (usernames are lowercase)."}
        </p>
      )}

      <ul className="space-y-0.5">
        {current?.people.map((p) => {
          const note = disabledNote?.(p) ?? null;
          const selected = selectedIds?.has(p.id) ?? false;
          return (
            <li key={p.id}>
              <button
                onClick={() => onPick(p)}
                disabled={note !== null}
                aria-pressed={selectedIds ? selected : undefined}
                className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-fill disabled:opacity-60 disabled:hover:bg-transparent"
              >
                <Avatar name={p.username} size="md" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-medium text-ink">@{p.username}</span>
                  {p.about && <span className="block truncate text-xs text-ink-2">{p.about}</span>}
                </span>
                {note && <span className="shrink-0 text-xs font-medium text-ink-3">{note}</span>}
                {selectedIds && !note && (
                  <span
                    aria-hidden="true"
                    className={
                      "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs " +
                      (selected ? "border-accent bg-accent text-on-accent" : "border-line text-transparent")
                    }
                  >
                    ✓
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

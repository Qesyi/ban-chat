import { useEffect, useState } from "react";
import { roomLabel, type Room, type SearchResult } from "./api.ts";
import InlineForm from "./InlineForm.tsx";

// Show the snippet with the searched words highlighted.
function Highlighted({ text, query }: { text: string; query: string }) {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded bg-amber-200 px-0.5 text-zinc-900">{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}

function resultLabel(r: SearchResult): string {
  return r.roomType === "group" ? `#${r.roomName ?? "group"}` : `@${r.otherUsername ?? "deleted user"}`;
}

export default function Sidebar({
  rooms,
  activeId,
  unread,
  onSelect,
  onCreateGroup,
  onOpenDm,
  onSearch,
  onOpenResult,
  className,
}: {
  rooms: Room[];
  activeId: string | null;
  unread: Record<string, number>;
  onSelect: (roomId: string) => void;
  onCreateGroup: (name: string) => Promise<void>;
  onOpenDm: (username: string) => Promise<void>;
  onSearch: (q: string) => Promise<SearchResult[]>;
  onOpenResult: (result: SearchResult) => void;
  className: string;
}) {
  const [query, setQuery] = useState("");
  // The answer remembers WHICH query it is for, so a slow old answer can never be shown for a newer query.
  const [answer, setAnswer] = useState<{ q: string; hits: SearchResult[]; failed: boolean } | null>(null);
  const q = query.trim();
  const searching = q.length >= 2;

  // Wait until the user pauses typing (300 ms), then search.
  useEffect(() => {
    if (!searching) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      onSearch(q)
        .then((hits) => !cancelled && setAnswer({ q, hits, failed: false }))
        .catch(() => !cancelled && setAnswer({ q, hits: [], failed: true }));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, searching, onSearch]);

  const current = searching && answer?.q === q ? answer : null;

  return (
    <aside className={"min-h-0 w-full shrink-0 flex-col border-r border-zinc-200 md:w-64 dark:border-zinc-800 " + className}>
      <div className="relative border-b border-zinc-200 p-2 dark:border-zinc-800">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search messages"
          aria-label="Search messages"
          maxLength={100}
          className="w-full rounded-full border border-zinc-300 bg-white py-1.5 pl-3 pr-8 text-sm text-zinc-900 outline-none focus:border-violet-500 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
        />
        {query && (
          <button
            onClick={() => setQuery("")}
            aria-label="Clear search"
            className="absolute right-4 top-1/2 -translate-y-1/2 text-xs text-zinc-500 hover:text-zinc-800"
          >
            ✕
          </button>
        )}
      </div>

      {query && (
        <div className="flex-1 overflow-y-auto text-sm">
          {!searching && <p className="p-4 text-xs text-zinc-500">Type at least 2 characters.</p>}
          {searching && !current && <p className="p-4 text-xs text-zinc-500">Searching…</p>}
          {current?.failed && <p className="p-4 text-xs text-red-600">Search failed. Try again.</p>}
          {current && !current.failed && current.hits.length === 0 && (
            <p className="p-4 text-xs text-zinc-500">No messages found.</p>
          )}
          <ul>
            {current?.hits.map((r) => (
              <li key={r.messageId}>
                <button
                  onClick={() => {
                    setQuery("");
                    onOpenResult(r);
                  }}
                  className="block w-full px-4 py-2 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="truncate font-medium text-zinc-900 dark:text-zinc-100">{resultLabel(r)}</span>
                    <span className="shrink-0 text-[11px] text-zinc-500">
                      {new Date(r.createdAt).toLocaleDateString([], { day: "numeric", month: "short" })}
                    </span>
                  </span>
                  <span className="block truncate text-xs text-zinc-500">@{r.username}</span>
                  <span className="mt-0.5 block break-words text-xs text-zinc-700 dark:text-zinc-300">
                    <Highlighted text={r.snippet} query={q} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <ul className={"flex-1 overflow-y-auto " + (query ? "hidden" : "")}>
        {rooms.map((room) => {
          const count = unread[room.id] ?? 0;
          const active = room.id === activeId;
          return (
            <li key={room.id}>
              <button
                onClick={() => onSelect(room.id)}
                className={
                  "flex w-full items-center justify-between gap-2 px-4 py-3 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800 " +
                  (active ? "bg-violet-50 dark:bg-zinc-800" : "")
                }
              >
                <span className="truncate text-zinc-900 dark:text-zinc-100">{roomLabel(room)}</span>
                {count > 0 && (
                  <span className="rounded-full bg-violet-600 px-2 py-0.5 text-xs font-medium text-white">
                    {count > 99 ? "99+" : count}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>

      <div className={"space-y-3 border-t border-zinc-200 p-3 dark:border-zinc-800 " + (query ? "hidden" : "")}>
        <div>
          <p className="mb-1 text-xs font-medium text-zinc-500">New group</p>
          <InlineForm placeholder="group-name" button="Create" onSubmit={onCreateGroup} />
        </div>
        <div>
          <p className="mb-1 text-xs font-medium text-zinc-500">Message someone</p>
          <InlineForm placeholder="their username" button="Open" onSubmit={onOpenDm} />
        </div>
      </div>
    </aside>
  );
}

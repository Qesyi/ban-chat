import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { roomLabel, type Person, type Room, type SearchResult } from "./api.ts";
import Avatar from "./Avatar.tsx";
import BottomNav, { type Tab } from "./BottomNav.tsx";
import SwipeRow from "./SwipeRow.tsx";
import type { Presence } from "./useChat.ts";

// What the sidebar shows under a chat's name. Worked out by the screen (it knows the live messages).
export type Preview = { text: string; at: string; deleted: boolean };

// Show the snippet with the searched words highlighted.
function Highlighted({ text, query }: { text: string; query: string }) {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-sm bg-accent-soft px-0.5 text-ink">{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}

function resultLabel(r: SearchResult): string {
  return r.roomType === "group" ? `#${r.roomName ?? "group"}` : `@${r.otherUsername ?? "deleted user"}`;
}

// "14:32" today, "Yesterday", a weekday within the last week, otherwise "3 Nov".
function shortTime(iso: string): string {
  const then = new Date(iso);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  const daysAgo = Math.floor((startOfToday.getTime() - then.getTime()) / dayMs) + 1;
  if (then >= startOfToday) return then.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (daysAgo <= 1) return "Yesterday";
  if (daysAgo < 7) return then.toLocaleDateString([], { weekday: "short" });
  return then.toLocaleDateString([], { day: "numeric", month: "short" });
}

const iconButton =
  "flex h-9 w-9 items-center justify-center rounded-full text-accent hover:bg-fill active:bg-fill-2";

export default function Sidebar({
  rooms,
  previews,
  activeId,
  unread,
  presence,
  onSelect,
  onDeleteChat,
  onNewChat,
  onSearch,
  onSearchPeople,
  onOpenPerson,
  onOpenResult,
  tab,
  onTab,
  totalUnread,
  profile,
  className,
}: {
  rooms: Room[];
  previews: Record<string, Preview | null>;
  activeId: string | null;
  unread: Record<string, number>;
  presence: Record<string, Presence>; // who is online (empty when I hide my own status)
  onSelect: (roomId: string) => void;
  onDeleteChat: (roomId: string) => Promise<void>; // the swipe action on a DM row
  onNewChat: () => void;
  onSearch: (q: string) => Promise<SearchResult[]>;
  onSearchPeople: (q: string) => Promise<Person[]>;
  onOpenPerson: (username: string) => Promise<void>; // open (or start) a chat with this person
  onOpenResult: (result: SearchResult) => void;
  tab: Tab; // which bottom tab is showing: the chat list or my profile
  onTab: (tab: Tab) => void;
  totalUnread: number; // the badge on the Chats tab
  profile: ReactNode; // the profile page (shown when the Profile tab is selected)
  className: string;
}) {
  const [query, setQuery] = useState("");
  const [swipeOpenId, setSwipeOpenId] = useState<string | null>(null); // the one row swiped open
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

  // People: anyone on the app whose username matches (1+ characters). Same "answer remembers its query" rule.
  const [peopleAnswer, setPeopleAnswer] = useState<{ q: string; list: Person[]; failed: boolean } | null>(null);
  const wantsPeople = q.length >= 1;
  useEffect(() => {
    if (!wantsPeople) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      onSearchPeople(q)
        .then((list) => !cancelled && setPeopleAnswer({ q, list, failed: false }))
        .catch(() => !cancelled && setPeopleAnswer({ q, list: [], failed: true }));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, wantsPeople, onSearchPeople]);
  const currentPeople = wantsPeople && peopleAnswer?.q === q ? peopleAnswer : null;

  // Chats: my own conversations whose name matches (instant, no server needed).
  const isOnline = (room: Room) => room.otherUserId !== null && presence[room.otherUserId]?.online === true;
  const lowered = q.toLowerCase();
  const matchingChats = q ? rooms.filter((r) => roomLabel(r).replace(/^[#@]/, "").toLowerCase().includes(lowered)) : [];
  // Someone I already have a DM with shows up under Chats, so leave them out of People.
  const dmNames = new Set(rooms.filter((r) => r.type === "direct").map((r) => r.otherUsername));
  const peopleToShow = (currentPeople?.list ?? []).filter((p) => !dmNames.has(p.username));
  const waiting = !currentPeople || (searching && !current);
  const nothingFound =
    !waiting && matchingChats.length === 0 && peopleToShow.length === 0 && (current?.hits.length ?? 0) === 0;
  const sectionTitle = "px-3 pb-1 pt-3 text-xs font-semibold uppercase tracking-wide text-ink-3";

  // Rows glide to their new place when the order changes (a chat that just got a message jumps to the
  // top). "FLIP": remember where each row was, see where it is now, start it at the OLD spot with
  // a transform, then let it transition to the new one.
  const rowNodes = useRef(new Map<string, HTMLLIElement>());
  const rowTops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    if (rowNodes.current.size === 0) rowTops.current.clear(); // the list was hidden (searching)
    rowNodes.current.forEach((el, id) => {
      const top = el.offsetTop;
      const before = rowTops.current.get(id);
      if (before !== undefined && before !== top) {
        el.style.transition = "none";
        el.style.transform = `translateY(${before - top}px)`;
        void el.offsetHeight; // force the browser to apply the starting position
        el.style.transition = "transform 320ms cubic-bezier(0.2, 0.8, 0.2, 1)";
        el.style.transform = "";
      }
      rowTops.current.set(id, top);
    });
  });

  return (
    <aside
      className={
        "relative min-h-0 w-full shrink-0 flex-col border-line bg-surface md:w-[22rem] md:border-r " + className
      }
    >
      {tab === "profile" ? (
        <>
          <div className="glass sticky top-0 z-10 px-4 pb-3 pt-4">
            <h1 className="text-[28px] font-bold leading-9 tracking-tight text-ink">Profile</h1>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-28 pt-2">{profile}</div>
        </>
      ) : (
        <>
      {/* Frosted header: large title + "+" + search pill. */}
      <div className="glass sticky top-0 z-10 px-4 pb-3 pt-4">
        <div className="flex items-center justify-between">
          <h1 className="text-[28px] font-bold leading-9 tracking-tight text-ink">Chats</h1>
          <button onClick={onNewChat} aria-label="New chat" title="New chat" className={iconButton}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <path d="M12 5v14" />
              <path d="M5 12h14" />
            </svg>
          </button>
        </div>

        <div className="relative mt-3">
          <svg
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-3"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats, people, messages"
            aria-label="Search"
            maxLength={100}
            className="w-full rounded-xl bg-fill py-2 pl-9 pr-8 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent"
          />
          {query && (
            <button
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full bg-ink-3 text-[10px] text-surface"
            >
              ✕
            </button>
          )}
        </div>

      </div>

      {query ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-28 text-sm">
          {matchingChats.length > 0 && (
            <>
              <p className={sectionTitle}>Chats</p>
              <ul className="space-y-0.5">
                {matchingChats.map((room) => {
                  const label = roomLabel(room);
                  return (
                    <li key={room.id}>
                      <button
                        onClick={() => {
                          setQuery("");
                          onSelect(room.id);
                        }}
                        className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left hover:bg-fill"
                      >
                        <Avatar
                          name={label.replace(/^[#@]/, "")}
                          size="md"
                          members={room.memberNames}
                          online={isOnline(room)}
                        />
                        <span className="truncate text-[15px] font-medium text-ink">{label}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {peopleToShow.length > 0 && (
            <>
              <p className={sectionTitle}>People</p>
              <ul className="space-y-0.5">
                {peopleToShow.map((p) => (
                  <li key={p.id}>
                    <button
                      onClick={() => {
                        setQuery("");
                        onOpenPerson(p.username).catch(() => undefined);
                      }}
                      className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left hover:bg-fill"
                    >
                      <Avatar name={p.username} size="md" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[15px] font-medium text-ink">@{p.username}</span>
                        {p.about && <span className="block truncate text-xs text-ink-2">{p.about}</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}

          {current && !current.failed && current.hits.length > 0 && (
            <>
              <p className={sectionTitle}>Messages</p>
              <ul className="space-y-0.5">
                {current.hits.map((r) => (
                  <li key={r.messageId}>
                    <button
                      onClick={() => {
                        setQuery("");
                        onOpenResult(r);
                      }}
                      className="block w-full rounded-xl px-3 py-2.5 text-left hover:bg-fill"
                    >
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate font-semibold text-ink">{resultLabel(r)}</span>
                        <span className="shrink-0 text-xs text-ink-3">{shortTime(r.createdAt)}</span>
                      </span>
                      <span className="block truncate text-xs text-ink-2">@{r.username}</span>
                      <span className="mt-0.5 block break-words text-[13px] text-ink">
                        <Highlighted text={r.snippet} query={q} />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}

          {waiting && matchingChats.length === 0 && <p className="p-4 text-xs text-ink-2">Searching…</p>}
          {current?.failed && <p className="p-4 text-xs text-danger">Message search failed. Try again.</p>}
          {currentPeople?.failed && <p className="p-4 text-xs text-danger">Could not search people. Try again.</p>}
          {nothingFound && <p className="p-4 text-xs text-ink-2">No chats, people or messages found.</p>}
        </div>
      ) : (
        <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-28">
          {rooms.map((room) => {
            const count = unread[room.id] ?? 0;
            const active = room.id === activeId;
            const label = roomLabel(room);
            const preview = previews[room.id];
            const rowButton = (
                <button
                  onClick={() => onSelect(room.id)}
                  aria-current={active ? "true" : undefined}
                  className={
                    "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors " +
                    (active ? "bg-accent-soft" : "hover:bg-fill")
                  }
                >
                  <Avatar name={label.replace(/^[#@]/, "")} size="row" members={room.memberNames} online={isOnline(room)} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="truncate text-[15px] font-semibold text-ink">{label}</span>
                        {room.isSystem && (
                          <svg
                            className="shrink-0 text-ink-3"
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="currentColor"
                            role="img"
                            aria-label="Pinned"
                          >
                            <path d="M16 3a1 1 0 0 1 .7 1.7L15 6.4v4.2l2.6 3.4a1 1 0 0 1-.8 1.6H13v5l-1 1-1-1v-5H7.2a1 1 0 0 1-.8-1.6L9 10.6V6.4L7.3 4.7A1 1 0 0 1 8 3Z" />
                          </svg>
                        )}
                      </span>
                      {preview && (
                        <span className={"shrink-0 text-xs " + (count > 0 ? "font-medium text-accent" : "text-ink-3")}>
                          {shortTime(preview.at)}
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 flex items-center justify-between gap-2">
                      <span className={"truncate text-sm text-ink-2 " + (preview?.deleted ? "italic" : "")}>
                        {preview ? preview.text : room.description || "No messages yet"}
                      </span>
                      {count > 0 && (
                        <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-accent px-1.5 text-xs font-semibold text-on-accent">
                          {count > 99 ? "99+" : count}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
            );
            return (
              <li
                key={room.id}
                ref={(el) => {
                  if (el) rowNodes.current.set(room.id, el);
                  else rowNodes.current.delete(room.id);
                }}
              >
                {room.type === "direct" ? (
                  // Swipe a DM left (phone) to delete it from my list, like the Messages app.
                  <SwipeRow
                    actionLabel="Delete"
                    open={swipeOpenId === room.id}
                    onOpenChange={(open) => setSwipeOpenId(open ? room.id : null)}
                    onAction={() => {
                      setSwipeOpenId(null);
                      onDeleteChat(room.id).catch(() => undefined); // errors already show as a notice
                    }}
                  >
                    {rowButton}
                  </SwipeRow>
                ) : (
                  rowButton
                )}
              </li>
            );
          })}
        </ul>
      )}
        </>
      )}

      <BottomNav tab={tab} onTab={onTab} unread={totalUnread} />
    </aside>
  );
}

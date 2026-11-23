import { roomLabel, type Room } from "./api.ts";
import InlineForm from "./InlineForm.tsx";

export default function Sidebar({
  rooms,
  activeId,
  unread,
  onSelect,
  onCreateGroup,
  onOpenDm,
  className,
}: {
  rooms: Room[];
  activeId: string | null;
  unread: Record<string, number>;
  onSelect: (roomId: string) => void;
  onCreateGroup: (name: string) => Promise<void>;
  onOpenDm: (username: string) => Promise<void>;
  className: string;
}) {
  return (
    <aside className={"min-h-0 w-full shrink-0 flex-col border-r border-zinc-200 md:w-64 dark:border-zinc-800 " + className}>
      <ul className="flex-1 overflow-y-auto">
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

      <div className="space-y-3 border-t border-zinc-200 p-3 dark:border-zinc-800">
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

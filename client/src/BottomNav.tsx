// The floating glass pill at the bottom of the app: two tabs, Chats and Profile (like the tab
// bar in iMessage / Instagram). It floats OVER the content, so the screens below it keep some
// empty room at the bottom (pb-28) and the frosted glass shows what scrolls underneath.
export type Tab = "chats" | "profile";

const icon = {
  width: 24,
  height: 24,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

function TabButton({
  label,
  active,
  onClick,
  badge,
  children,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  badge?: number;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={
        "relative flex w-24 flex-col items-center gap-0.5 rounded-full px-3 py-1.5 text-[11px] font-medium transition-colors " +
        (active ? "bg-accent-soft text-accent" : "text-ink-2 hover:text-ink")
      }
    >
      <span className="relative">
        {children}
        {badge !== undefined && badge > 0 && (
          <span
            aria-label={`${badge} unread`}
            className="absolute -right-2.5 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-danger px-1 text-[10px] font-semibold text-white"
          >
            {badge > 99 ? "99+" : badge}
          </span>
        )}
      </span>
      {label}
    </button>
  );
}

export default function BottomNav({
  tab,
  onTab,
  unread,
}: {
  tab: Tab;
  onTab: (tab: Tab) => void;
  unread: number;
}) {
  return (
    // The wrapper lets clicks fall through everywhere except the pill itself.
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <nav
        aria-label="Main"
        className="glass animate-sheet pointer-events-auto flex items-center gap-1 rounded-full border border-line p-1 shadow-xl"
      >
        <TabButton label="Chats" active={tab === "chats"} onClick={() => onTab("chats")} badge={unread}>
          <svg {...icon}>
            <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.6A8 8 0 1 1 21 12Z" />
          </svg>
        </TabButton>
        <TabButton label="Profile" active={tab === "profile"} onClick={() => onTab("profile")}>
          <svg {...icon}>
            <circle cx="12" cy="8" r="4" />
            <path d="M4 20c0-3.5 3.6-6 8-6s8 2.5 8 6" />
          </svg>
        </TabButton>
      </nav>
    </div>
  );
}

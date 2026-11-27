// A coloured circle with the person's initial. (Real photos come later, with file storage.)
// The colour is worked out from the name, so the same person always gets the same colour.
// Soft vertical gradients (lighter on top) give the flat circle a little depth.
const COLOURS = [
  "from-[#5ac8fa] to-[#007aff]",
  "from-[#ff9f6a] to-[#ff6b35]",
  "from-[#c58cff] to-[#8e4ef0]",
  "from-[#6ee7a0] to-[#1fa84f]",
  "from-[#ff8aa1] to-[#e5436a]",
  "from-[#ffd666] to-[#f5a300]",
  "from-[#7ee0d4] to-[#17a398]",
];

function colourFor(name: string): string {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return COLOURS[hash % COLOURS.length] ?? COLOURS[0]!;
}

const SIZES = {
  sm: "h-7 w-7 text-xs",
  md: "h-9 w-9 text-sm",
  row: "h-12 w-12 text-lg",
  lg: "h-20 w-20 text-3xl",
};
// The initials inside a group collage are smaller (each cell is a quarter of the circle).
const COLLAGE_TEXT = { sm: "text-[8px]", md: "text-[10px]", row: "text-xs", lg: "text-lg" };
// The green "online" dot, sized to the avatar.
const DOT = { sm: "h-2 w-2", md: "h-2.5 w-2.5", row: "h-3.5 w-3.5", lg: "h-5 w-5" };

// `members`: for a group, the first few usernames: 2 or more draw a collage of their initials
// (like iMessage) instead of one letter. `online`: shows the green dot (DM partners only).
export default function Avatar({
  name,
  size = "md",
  members,
  online = false,
}: {
  name: string;
  size?: keyof typeof SIZES;
  members?: string[];
  online?: boolean;
}) {
  const cells = members && members.length >= 2 ? members.slice(0, 4) : null;
  return (
    <span className="relative inline-flex shrink-0">
      {cells ? (
        <span
          aria-hidden="true"
          className={`grid gap-px overflow-hidden rounded-full bg-surface ${SIZES[size].split(" ").slice(0, 2).join(" ")} ${
            cells.length === 2 ? "grid-cols-2" : "grid-cols-2 grid-rows-2"
          }`}
        >
          {cells.map((n, i) => (
            <span
              key={n}
              className={`flex select-none items-center justify-center bg-gradient-to-b font-semibold text-white ${COLLAGE_TEXT[size]} ${colourFor(n)} ${
                cells.length === 3 && i === 0 ? "row-span-2" : ""
              }`}
            >
              {n.charAt(0).toUpperCase()}
            </span>
          ))}
        </span>
      ) : (
        <span
          aria-hidden="true"
          className={`flex select-none items-center justify-center rounded-full bg-gradient-to-b font-semibold text-white ${SIZES[size]} ${colourFor(name)}`}
        >
          {name.charAt(0).toUpperCase()}
        </span>
      )}
      {online && (
        <span
          role="img"
          aria-label="Online"
          className={`absolute bottom-0 right-0 rounded-full bg-ok ring-2 ring-surface ${DOT[size]}`}
        />
      )}
    </span>
  );
}

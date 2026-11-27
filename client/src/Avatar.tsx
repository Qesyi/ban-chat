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

export default function Avatar({ name, size = "md" }: { name: string; size?: keyof typeof SIZES }) {
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 select-none items-center justify-center rounded-full bg-gradient-to-b font-semibold text-white ${SIZES[size]} ${colourFor(name)}`}
    >
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

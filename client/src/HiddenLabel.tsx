// The little "👁‍🗨 Hidden from Sam, Mia" line on a secret message (seen only by people who may see it).
export default function HiddenLabel({ names }: { names: string[] }) {
  const text = names.length <= 3 ? names.map((n) => `@${n}`).join(", ") : `${names.length} people`;
  return (
    <p className="mt-0.5 flex items-center gap-1 text-[11px] font-medium opacity-80">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M9.9 4.2A10.6 10.6 0 0 1 12 4c6.5 0 10 8 10 8a17 17 0 0 1-2.2 3.2" />
        <path d="M6.6 6.6A16.5 16.5 0 0 0 2 12s3.5 8 10 8c1.9 0 3.6-.6 5-1.5" />
        <path d="M14.1 14.1A3 3 0 1 1 9.9 9.9" />
        <path d="m2 2 20 20" />
      </svg>
      <span className="truncate">Hidden from {text}</span>
    </p>
  );
}

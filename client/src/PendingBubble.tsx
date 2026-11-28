import type { Pending } from "./useChat.ts";
import type { Quote } from "./MessageBubble.tsx";
import HiddenLabel from "./HiddenLabel.tsx";

// My message that the server has not confirmed yet: a pale bubble with "Sending…", or a failed one
// with "Not sent · Retry · Delete". It is replaced by the real message when that arrives.
export default function PendingBubble({
  pending,
  quote,
  startsGroup,
  onRetry,
  onDiscard,
}: {
  pending: Pending;
  quote: Quote | null;
  startsGroup: boolean;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  const failed = pending.status === "failed";
  return (
    <div className={"flex flex-col items-end " + (startsGroup ? "mt-3" : "mt-0.5")}>
      <div
        className={
          "animate-pop origin-bottom-right max-w-[min(78%,34rem)] rounded-[1.25rem] rounded-br-md bubble-out px-3.5 py-2 text-[15px] leading-snug text-on-accent " +
          (failed ? "opacity-60" : "opacity-70")
        }
      >
        {quote && (
          <p className="mb-1 truncate border-l-2 border-white/60 pl-2 text-xs opacity-80">
            @{quote.username}: {quote.deleted ? "This message was deleted" : quote.text}
          </p>
        )}
        <p className="whitespace-pre-wrap break-words">{pending.content}</p>
        {pending.hideFrom && pending.hideFrom.length > 0 && <HiddenLabel names={pending.hideFrom.map((h) => h.username)} />}
        {!failed && <p className="mt-0.5 text-right text-[11px] opacity-70">Sending…</p>}
      </div>
      {failed && (
        <p role="alert" className="mt-1 flex flex-wrap items-center justify-end gap-x-3 text-xs">
          <span className="text-danger">Not sent{pending.error ? ` · ${pending.error}` : ""}</span>
          <button onClick={onRetry} className="font-semibold text-accent hover:underline">
            Retry
          </button>
          <button onClick={onDiscard} className="text-ink-2 hover:underline">
            Delete
          </button>
        </p>
      )}
    </div>
  );
}

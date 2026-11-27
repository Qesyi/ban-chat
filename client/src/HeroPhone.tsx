import { useEffect, useState } from "react";

// The little scripted conversation inside the landing page's glass phone. It is only a picture:
// nothing here talks to the server. The story plays in stages and loops.
//   0 Sam is typing · 1 Sam's message · 2 my reply · 3 Sam is typing again · 4 Sam's second message
//   5 Sam reacts to my reply · 6 my emoji-only message, read · 7 pause, then clear and start over
const STAGE_MS = [900, 1300, 1500, 1000, 1700, 1100, 3000, 700];
const LAST = STAGE_MS.length - 1;

function Dots() {
  return (
    <div className="animate-pop flex w-fit origin-bottom-left items-center gap-1 rounded-[1.1rem] rounded-bl-md bg-bubble-in px-3.5 py-3 text-ink-2">
      {[0, 1, 2].map((i) => (
        <span key={i} className="typing-dot" style={{ animationDelay: `${i * 0.16}s` }} />
      ))}
    </div>
  );
}

export default function HeroPhone() {
  // People who asked their system for less motion see the finished conversation, still.
  const [still] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [stage, setStage] = useState(still ? 6 : 0);

  useEffect(() => {
    if (still) return;
    const timer = setTimeout(() => setStage((s) => (s >= LAST ? -1 : s + 1)), STAGE_MS[Math.max(stage, 0)] ?? 800);
    return () => clearTimeout(timer);
  }, [stage, still]);

  const bubbleIn = "animate-pop w-fit max-w-[85%] origin-bottom-left rounded-[1.1rem] rounded-bl-md bg-bubble-in px-3.5 py-2 text-[13px] leading-snug text-ink";
  const bubbleOut = "animate-pop ml-auto w-fit max-w-[85%] origin-bottom-right rounded-[1.1rem] rounded-br-md bubble-out px-3.5 py-2 text-[13px] leading-snug text-on-accent";

  return (
    <div
      aria-hidden="true"
      className="relative mx-auto h-[540px] w-[270px] rounded-[2.6rem] bg-[#111113] p-[7px] shadow-2xl ring-1 ring-black/10 dark:ring-white/25"
    >
      <div className="relative flex h-full flex-col overflow-hidden rounded-[2.1rem] bg-canvas">
        {/* the "island" */}
        <div className="absolute left-1/2 top-2 z-10 h-5 w-20 -translate-x-1/2 rounded-full bg-black" />

        {/* chat header */}
        <div className="glass flex items-center gap-2 border-b border-line px-3 pb-2.5 pt-9">
          <span className="relative inline-flex">
            <span className="flex size-8 items-center justify-center rounded-full bg-gradient-to-b from-[#5ac8fa] to-[#007aff] text-xs font-semibold text-white">
              S
            </span>
            <span className="absolute bottom-0 right-0 size-2.5 rounded-full bg-ok ring-2 ring-surface" />
          </span>
          <div className="leading-tight">
            <p className="text-[13px] font-semibold text-ink">@sam</p>
            <p className="text-[10px] text-ok">online</p>
          </div>
        </div>

        {/* messages: the newest sit at the bottom, like a real chat */}
        <div className="flex min-h-0 flex-1 flex-col justify-end gap-1.5 px-3 pb-4">
          {stage >= 1 && <div className={bubbleIn}>Weekend trip, are we still on? 🏔️</div>}
          {stage >= 2 && (
            <div className={"relative ml-auto w-fit max-w-[85%] " + (stage >= 5 ? "mb-2.5" : "")}>
              <div className={bubbleOut + " !max-w-full"}>Yes!! Booking the cabin tonight</div>
              {stage >= 5 && (
                <span className="animate-pill absolute -bottom-2.5 left-2 rounded-full bg-surface px-1.5 py-0.5 text-[11px] shadow ring-1 ring-line">
                  ❤️
                </span>
              )}
            </div>
          )}
          {stage === 3 && <Dots />}
          {stage >= 4 && <div className={bubbleIn + " mt-1"}>Perfect, I'll bring the snacks</div>}
          {stage >= 6 && (
            <div className="animate-pop ml-auto flex origin-bottom-right items-end gap-1 pt-1">
              <span className="text-4xl leading-none">🎉</span>
              <span className="pb-1 text-[10px] font-bold text-accent">✓✓</span>
            </div>
          )}
          {stage === 0 && <Dots />}
        </div>

        {/* composer */}
        <div className="glass flex items-center gap-2 border-t border-line px-3 py-2.5">
          <div className="flex-1 rounded-full bg-fill px-3 py-1.5 text-[11px] text-ink-3">Message</div>
        </div>
      </div>
    </div>
  );
}

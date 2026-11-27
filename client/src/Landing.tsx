import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import HeroPhone from "./HeroPhone.tsx";

// The public front page, shown before signing up. Everything on it is drawn with CSS and SVG
// (no images, no animation libraries) so it loads instantly. It only promises things the app
// really does.

function Reveal({ children, delay = 0, className = "" }: { children: ReactNode; delay?: number; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const watcher = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setShown(true);
        watcher.disconnect();
      }
    }, { threshold: 0.15 });
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);
  return (
    <div
      ref={ref}
      style={{ transitionDelay: `${delay}ms` }}
      className={`transition-all duration-700 ${shown ? "translate-y-0 opacity-100" : "translate-y-6 opacity-0"} ${className}`}
    >
      {children}
    </div>
  );
}

const icon = {
  width: 22,
  height: 22,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

const FEATURES: { title: string; text: string; icon: ReactNode }[] = [
  {
    title: "Instant delivery",
    text: "Messages show up the moment they are sent. No refreshing, no waiting.",
    icon: (
      <svg {...icon}>
        <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" />
      </svg>
    ),
  },
  {
    title: "Direct messages and groups",
    text: "Talk one-on-one, or start a group with owners and admins to keep it tidy.",
    icon: (
      <svg {...icon}>
        <circle cx="9" cy="8" r="3.2" />
        <path d="M3 20c0-3.2 2.7-5.2 6-5.2s6 2 6 5.2" />
        <circle cx="17" cy="9" r="2.4" />
        <path d="M17 14.4c2.2.1 4 1.5 4 3.6" />
      </svg>
    ),
  },
  {
    title: "Replies and reactions",
    text: "Quote a message and jump back to it, or answer with a tap of a reaction.",
    icon: (
      <svg {...icon}>
        <path d="M9 14 4 9l5-5" />
        <path d="M4 9h10a6 6 0 0 1 6 6v3" />
      </svg>
    ),
  },
  {
    title: "Typing and read receipts",
    text: "See when someone is typing, and in direct chats when your message was delivered and read.",
    icon: (
      <svg {...icon}>
        <path d="m3 13 4 4 8-9" />
        <path d="m11 15 2 2 8-9" />
      </svg>
    ),
  },
  {
    title: "Edit and delete",
    text: "Fix a typo within 15 minutes, or delete a message for everyone.",
    icon: (
      <svg {...icon}>
        <path d="M4 20h4L19 9l-4-4L4 16v4Z" />
        <path d="m13.5 6.5 4 4" />
      </svg>
    ),
  },
  {
    title: "Your privacy, your call",
    text: "Hide your online status and last seen whenever you like.",
    icon: (
      <svg {...icon}>
        <rect x="5" y="11" width="14" height="9" rx="2.5" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </svg>
    ),
  },
];

export default function Landing({ onStart }: { onStart: (mode: "login" | "register") => void }) {
  const primary =
    "rounded-full bg-accent px-6 py-3 text-[15px] font-semibold text-on-accent shadow-lg shadow-accent/30 transition hover:-translate-y-0.5 hover:bg-accent-hover active:translate-y-0";
  const secondary =
    "glass rounded-full border border-line px-6 py-3 text-[15px] font-semibold text-ink transition hover:-translate-y-0.5 active:translate-y-0";

  return (
    <div className="relative h-full overflow-y-auto overflow-x-hidden bg-canvas text-ink">
      {/* drifting colour blobs behind everything */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[900px] overflow-hidden">
        <div className="animate-drift absolute -left-24 top-10 size-[420px] rounded-full bg-accent/30 blur-3xl" />
        <div className="animate-drift-slow absolute right-[-6rem] top-24 size-[460px] rounded-full bg-[#8e4ef0]/25 blur-3xl" />
        <div className="animate-drift absolute left-1/3 top-[420px] size-[380px] rounded-full bg-[#5ac8fa]/25 blur-3xl" />
      </div>

      {/* top bar */}
      <header className="glass sticky top-0 z-20 border-b border-line">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-3">
          <div className="flex items-center">
            <img src="/brand/logo-on-light.png" alt="BorakApaNi?!" width={180} height={70} className="h-8 w-auto dark:hidden" />
            <img src="/brand/logo-on-dark.png" alt="BorakApaNi?!" width={180} height={70} className="hidden h-8 w-auto dark:block" />
          </div>
          <div className="flex items-center gap-2">
            <button onClick={() => onStart("login")} className="rounded-full px-4 py-2 text-sm font-semibold text-ink-2 hover:text-ink">
              Log in
            </button>
            <button onClick={() => onStart("register")} className="rounded-full bg-accent px-4 py-2 text-sm font-semibold text-on-accent hover:bg-accent-hover">
              Get started
            </button>
          </div>
        </div>
      </header>

      {/* hero */}
      <section className="relative mx-auto grid max-w-6xl items-center gap-14 px-5 pb-24 pt-14 md:grid-cols-2 md:pt-24">
        <div className="text-center md:text-left">
          <p className="glass mx-auto mb-6 w-fit rounded-full border border-line px-3.5 py-1.5 text-xs font-medium text-ink-2 md:mx-0">
            <span className="mr-2 inline-block size-1.5 rounded-full bg-ok align-middle" />
            Real-time messaging
          </p>
          <h1 className="text-5xl font-bold leading-[1.05] tracking-tight sm:text-6xl lg:text-7xl">
            Say it.
            <br />
            <span className="bg-gradient-to-r from-[#5ac8fa] via-accent to-[#8e4ef0] bg-clip-text text-transparent">Instantly.</span>
          </h1>
          <p className="mx-auto mt-6 max-w-md text-lg text-ink-2 md:mx-0">
            Private chats and group chats where messages arrive the second they are sent, with typing indicators,
            replies, reactions and read receipts.
          </p>
          <div className="mt-9 flex flex-wrap items-center justify-center gap-3 md:justify-start">
            <button onClick={() => onStart("register")} className={primary}>
              Get started
            </button>
            <button onClick={() => onStart("login")} className={secondary}>
              Log in
            </button>
          </div>
          <p className="mt-5 text-xs text-ink-3">Works on your phone and your computer.</p>
        </div>

        {/* the glass phone, with floating chips around it */}
        <div className="relative mx-auto w-full max-w-[26rem]">
          <div className="animate-bob">
            <HeroPhone />
          </div>
          <div aria-hidden="true" className="glass animate-bob absolute -left-2 top-16 hidden rounded-2xl border border-line px-3 py-2 text-xs font-medium shadow-lg [animation-delay:-1.5s] sm:block md:-left-10">
            <span className="mr-1.5 inline-block size-2 rounded-full bg-ok align-middle" />
            Sam is online
          </div>
          <div aria-hidden="true" className="glass animate-bob absolute -right-2 top-52 hidden rounded-2xl border border-line px-3 py-2 text-xs font-medium shadow-lg [animation-delay:-3s] sm:block md:-right-8">
            ❤️ Sam reacted
          </div>
          <div aria-hidden="true" className="glass animate-bob absolute -left-2 bottom-24 hidden rounded-2xl border border-line px-3 py-2 text-xs font-medium shadow-lg [animation-delay:-4.2s] sm:block md:-left-12">
            <span className="font-bold text-accent">✓✓</span> Read
          </div>
        </div>
      </section>

      {/* features */}
      <section className="relative mx-auto max-w-6xl px-5 pb-24">
        <Reveal className="mx-auto mb-12 max-w-xl text-center">
          <h2 className="text-3xl font-bold tracking-tight sm:text-4xl">Everything a good chat needs</h2>
          <p className="mt-3 text-ink-2">Simple on the surface, careful underneath.</p>
        </Reveal>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map((f, i) => (
            <Reveal key={f.title} delay={(i % 3) * 90}>
              <div className="glass h-full rounded-3xl border border-line p-6 transition hover:-translate-y-1 hover:shadow-xl">
                <span className="flex size-11 items-center justify-center rounded-2xl bg-accent-soft text-accent">{f.icon}</span>
                <h3 className="mt-4 text-lg font-semibold tracking-tight">{f.title}</h3>
                <p className="mt-1.5 text-[15px] leading-relaxed text-ink-2">{f.text}</p>
              </div>
            </Reveal>
          ))}
        </div>
      </section>

      {/* final call to action */}
      <section className="relative mx-auto max-w-4xl px-5 pb-24">
        <Reveal>
          <div className="glass relative overflow-hidden rounded-[2rem] border border-line px-6 py-14 text-center">
            <div aria-hidden="true" className="animate-drift pointer-events-none absolute -top-24 left-1/2 size-72 -translate-x-1/2 rounded-full bg-accent/25 blur-3xl" />
            <h2 className="relative text-3xl font-bold tracking-tight sm:text-4xl">Ready when you are.</h2>
            <p className="relative mx-auto mt-3 max-w-md text-ink-2">Make an account in a few seconds and say hello.</p>
            <div className="relative mt-8 flex flex-wrap items-center justify-center gap-3">
              <button onClick={() => onStart("register")} className={primary}>
                Create your account
              </button>
              <button onClick={() => onStart("login")} className={secondary}>
                I already have one
              </button>
            </div>
          </div>
        </Reveal>
      </section>

      <footer className="relative border-t border-line px-5 py-8 text-center text-xs text-ink-3">
        BorakApaNi?! is a hobby project, built with React, Fastify, PostgreSQL and Redis.
      </footer>
    </div>
  );
}

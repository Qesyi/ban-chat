import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { MENU_WIDTH } from "./messageMenuLayout.ts";
import { REACTION_EMOJIS } from "./reactions.ts";

// The menu that opens when you tap a message: a row of reactions on top, then the actions
// (like WhatsApp). It floats above everything (a portal on <body>) at a fixed spot next to the
// bubble, so the scrolling message list can never clip it.
const icon = {
  width: 20,
  height: 20,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};
const ReplyIcon = () => (
  <svg {...icon}>
    <path d="M9 14 4 9l5-5" />
    <path d="M4 9h10a6 6 0 0 1 6 6v3" />
  </svg>
);
const CopyIcon = () => (
  <svg {...icon}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15V6a2 2 0 0 1 2-2h9" />
  </svg>
);
const EditIcon = () => (
  <svg {...icon}>
    <path d="M4 20h4L19 9l-4-4L4 16v4Z" />
    <path d="m13.5 6.5 4 4" />
  </svg>
);
const TrashIcon = () => (
  <svg {...icon}>
    <path d="M4 7h16" />
    <path d="M9 7V4h6v3" />
    <path d="M6 7l1 13h10l1-13" />
  </svg>
);

// Copy to the clipboard. The modern API only exists on https / localhost, and the dev server is
// opened from a phone over plain http, so fall back to the old textarea trick.
async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("copy failed");
}

function Item({ label, onClick, danger, children }: { label: string; onClick: () => void; danger?: boolean; children: ReactNode }) {
  return (
    <button
      role="menuitem"
      onClick={onClick}
      className={
        "flex h-11 w-full items-center justify-between gap-3 px-4 text-[15px] hover:bg-fill " +
        (danger ? "text-danger" : "text-ink")
      }
    >
      <span>{label}</span>
      {children}
    </button>
  );
}

export default function MessageMenu({
  top,
  left,
  myReaction,
  text,
  canReply,
  canCopy,
  canEdit,
  canDelete,
  onReact,
  onReply,
  onEdit,
  onDelete,
  onClose,
}: {
  top: number;
  left: number;
  myReaction: string | null;
  text: string;
  canReply: boolean;
  canCopy: boolean;
  canEdit: boolean;
  canDelete: boolean;
  onReact: (emoji: string) => void;
  onReply: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  // Esc closes; so does resizing or rotating the phone (the saved position would be wrong).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  // After "Copy" show a brief "Copied" and then close by itself.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(onClose, 700);
    return () => clearTimeout(timer);
  }, [copied, onClose]);

  const copy = () => {
    copyText(text)
      .then(() => setCopied(true))
      .catch(() => onClose());
  };

  const hasActions = canReply || canCopy || canEdit || canDelete;

  return createPortal(
    <div className="fixed inset-0 z-50" onClick={onClose} onContextMenu={(e) => (e.preventDefault(), onClose())}>
      <div
        role="menu"
        aria-label="Message actions"
        onClick={(e) => e.stopPropagation()}
        style={{ top, left, width: MENU_WIDTH }}
        className="animate-fade glass absolute overflow-hidden rounded-2xl border border-line shadow-2xl"
      >
        <div className="flex items-center justify-between px-2 py-1.5">
          {REACTION_EMOJIS.map((emoji) => (
            <button
              key={emoji}
              onClick={() => onReact(emoji)}
              aria-label={`React ${emoji}`}
              className={
                "flex h-10 w-10 items-center justify-center rounded-full text-xl transition-transform hover:scale-125 active:scale-110 " +
                (emoji === myReaction ? "bg-accent-soft" : "")
              }
            >
              {emoji}
            </button>
          ))}
        </div>
        {hasActions && <div className="mx-3 border-t border-line" />}
        {canReply && (
          <Item label="Reply" onClick={onReply}>
            <ReplyIcon />
          </Item>
        )}
        {canCopy && (
          <Item label={copied ? "Copied" : "Copy"} onClick={copy}>
            <CopyIcon />
          </Item>
        )}
        {canEdit && (
          <Item label="Edit" onClick={onEdit}>
            <EditIcon />
          </Item>
        )}
        {canDelete && (
          <Item label="Delete" danger onClick={onDelete}>
            <TrashIcon />
          </Item>
        )}
      </div>
    </div>,
    document.body,
  );
}

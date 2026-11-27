import { useRef, useState } from "react";
import type { ReactNode } from "react";

const ACTION_WIDTH = 88; // how far the row slides to show its button

// A list row you can swipe LEFT (on a touch screen) to reveal one red button, like the Messages
// app. A swipe past halfway snaps open, anything less springs back. While it is open, tapping the
// row only closes it. The button asks twice ("Delete", then "Confirm") so one slip can't do harm.
export default function SwipeRow({
  actionLabel,
  onAction,
  open,
  onOpenChange,
  children,
}: {
  actionLabel: string;
  onAction: () => void;
  open: boolean; // owned by the parent, so only one row is open at a time
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const [dx, setDx] = useState(0); // finger movement during a drag
  const [dragging, setDragging] = useState(false);
  const [armed, setArmed] = useState(false); // the button was tapped once: now says "Confirm"
  const start = useRef<{ x: number; y: number } | null>(null);
  const locked = useRef(false); // true once we know this is a sideways swipe
  const swiped = useRef(false); // a swipe just ended: swallow the click that may follow

  // When the row closes (by itself or because another one opened), the confirm step resets.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) setArmed(false);
  }

  const base = open ? -ACTION_WIDTH : 0;
  const offset = dragging ? Math.min(0, Math.max(-ACTION_WIDTH - 24, base + dx)) : base;

  return (
    <div className="relative overflow-hidden rounded-xl">
      <button
        tabIndex={open ? 0 : -1}
        aria-hidden={!open}
        onClick={() => (armed ? onAction() : setArmed(true))}
        style={{ width: Math.max(0, -offset) }}
        className={
          "absolute inset-y-0 right-0 overflow-hidden whitespace-nowrap text-sm font-semibold text-white " +
          (dragging ? "" : "transition-[width] duration-200 ") +
          (armed ? "bg-[#b3261e]" : "bg-danger")
        }
      >
        {armed ? "Confirm" : actionLabel}
      </button>
      <div
        style={{ transform: `translateX(${offset}px)` }}
        className={"touch-pan-y " + (dragging ? "" : "transition-transform duration-200")}
        onPointerDown={(e) => {
          swiped.current = false;
          if (e.pointerType !== "touch") return;
          start.current = { x: e.clientX, y: e.clientY };
          locked.current = false;
          setDx(0);
        }}
        onPointerMove={(e) => {
          const s = start.current;
          if (!s) return;
          const ddx = e.clientX - s.x;
          const ddy = e.clientY - s.y;
          if (!locked.current) {
            if (Math.abs(ddx) > 10 && Math.abs(ddx) > Math.abs(ddy)) {
              locked.current = true;
              setDragging(true);
              e.currentTarget.setPointerCapture(e.pointerId);
            } else if (Math.abs(ddy) > 10) {
              start.current = null; // it is a scroll, not a swipe
              return;
            }
          }
          if (locked.current) setDx(ddx);
        }}
        onPointerUp={() => {
          if (locked.current) {
            swiped.current = true;
            onOpenChange(offset < -ACTION_WIDTH / 2);
          }
          locked.current = false;
          start.current = null;
          setDragging(false);
          setDx(0);
        }}
        onPointerCancel={() => {
          locked.current = false;
          start.current = null;
          setDragging(false);
          setDx(0);
        }}
        onClickCapture={(e) => {
          if (swiped.current) {
            swiped.current = false;
            e.stopPropagation();
            e.preventDefault();
          } else if (open) {
            e.stopPropagation(); // an open row: a tap just closes it
            onOpenChange(false);
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}

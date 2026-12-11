import { useRef, useState, type ReactNode } from "react";
import { swipeDragOffset, swipeOutcome } from "../lib/swipe-reveal.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/**
 * OP044: a phone-only swipe-left shortcut. Touch swipes on narrow screens reveal `actions`; mouse,
 * pen and wide screens are untouched. The actions themselves are the regular controls (with their
 * own review step and Observe block), so the gesture adds a way in, never a new effect.
 */
export function SwipeReveal({ label, actions, children }: { label: string; actions: ReactNode; children: ReactNode }) {
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const [offset, setOffset] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const narrow = () => {
    try {
      return window.matchMedia("(max-width: 639px)").matches;
    } catch {
      return false;
    }
  };
  return (
    <div className="relative">
      <div
        style={offset ? { transform: `translateX(${offset}px)` } : undefined}
        className={offset ? "touch-pan-y" : "touch-pan-y transition-transform"}
        onPointerDown={(event) => {
          if (event.pointerType !== "touch" || !narrow()) return;
          start.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
        }}
        onPointerMove={(event) => {
          const from = start.current;
          if (!from || from.id !== event.pointerId) return;
          setOffset(swipeDragOffset(event.clientX - from.x, event.clientY - from.y, revealed));
        }}
        onPointerUp={(event) => {
          const from = start.current;
          start.current = null;
          setOffset(0);
          if (!from || from.id !== event.pointerId) return;
          const outcome = swipeOutcome(event.clientX - from.x, event.clientY - from.y, revealed);
          if (outcome === "reveal") setRevealed(true);
          if (outcome === "hide") setRevealed(false);
        }}
        onPointerCancel={() => {
          start.current = null;
          setOffset(0);
        }}
      >
        {children}
      </div>
      {revealed && (
        <div
          role="group"
          aria-label={t("swipeReveal.actionsFor", { title: label })}
          className="flex flex-wrap items-start justify-end gap-2 border-b border-rule bg-raised px-3 py-2"
        >
          {actions}
          <Button variant="ghost" onClick={() => setRevealed(false)}>
            {t("swipeReveal.close")}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Long press (MA057): holding a poster for half a second starts selection with that card chosen,
 * the way photo apps do. Movement past a few pixels is a scroll, not a press; the click that ends a
 * completed press is swallowed so the card does not also open.
 */
export const LONG_PRESS_MS = 500;
export const LONG_PRESS_SLOP_PX = 10;

interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface LongPressTracker {
  down(x: number, y: number): void;
  move(x: number, y: number): void;
  up(): void;
  cancel(): void;
  /** true once, right after a completed long press: the caller suppresses that click */
  consumeClick(): boolean;
}

export function createLongPress(onLongPress: () => void, timers: Timers = defaultTimers): LongPressTracker {
  let timer: unknown = null;
  let origin: { x: number; y: number } | null = null;
  let fired = false;
  const clear = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    origin = null;
  };
  return {
    down(x, y) {
      clear();
      fired = false;
      origin = { x, y };
      timer = timers.setTimeout(() => {
        timer = null;
        fired = true;
        onLongPress();
      }, LONG_PRESS_MS);
    },
    move(x, y) {
      if (!origin) return;
      if (Math.hypot(x - origin.x, y - origin.y) > LONG_PRESS_SLOP_PX) clear();
    },
    up() {
      clear();
    },
    cancel() {
      clear();
      fired = false;
    },
    consumeClick() {
      const swallow = fired;
      fired = false;
      return swallow;
    },
  };
}

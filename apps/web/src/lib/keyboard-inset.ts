/**
 * MA060 — how much of the layout viewport the on-screen keyboard covers, published as the CSS
 * variable `--keyboard-inset` so dialogs, sheets and their save bars can end above it instead of
 * behind it. Small differences (a collapsing browser toolbar) are not a keyboard and stay 0.
 */
export const KEYBOARD_MIN_PX = 80;

export function keyboardInset(
  layoutHeight: number,
  viewport: { height: number; offsetTop: number } | null | undefined
): number {
  if (!viewport || !Number.isFinite(layoutHeight) || layoutHeight <= 0) return 0;
  const covered = Math.round(layoutHeight - viewport.height - viewport.offsetTop);
  return covered >= KEYBOARD_MIN_PX ? covered : 0;
}

/** Keeps `--keyboard-inset` on <html> current; a no-op without the Visual Viewport API. */
export function startKeyboardInset(): () => void {
  if (typeof window === "undefined" || !window.visualViewport) return () => undefined;
  const viewport = window.visualViewport;
  const root = document.documentElement;
  let last = -1;
  const update = () => {
    const inset = keyboardInset(window.innerHeight, viewport);
    if (inset === last) return;
    last = inset;
    root.style.setProperty("--keyboard-inset", `${inset}px`);
  };
  update();
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  return () => {
    viewport.removeEventListener("resize", update);
    viewport.removeEventListener("scroll", update);
  };
}

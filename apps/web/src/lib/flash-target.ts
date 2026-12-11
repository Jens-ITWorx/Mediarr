/**
 * SN053: after jumping to a setting from the palette the target is easy to find: it is scrolled
 * into view, outlined for two seconds and its first field takes focus.
 */
export const FLASH_MS = 2_000;
const WAIT_MS = 2_000;

/** The element id a `#hash` names, or null for an empty or unusable one. */
export function flashTargetId(hash: string): string | null {
  let id = hash.startsWith("#") ? hash.slice(1) : hash;
  try {
    id = decodeURIComponent(id);
  } catch {
    return null;
  }
  return /^[A-Za-z][\w:.-]{0,120}$/.test(id) ? id : null;
}

/**
 * SN087: the incident a notification names (`#attention-<id>`), for the arrival highlight. Null for
 * any other hash, so a page's ordinary section anchors are never flashed by this path.
 */
export function attentionArrivalHash(hash: string): string | null {
  return /^#attention-[A-Za-z0-9-]{1,64}$/.test(hash) ? hash : null;
}

export function flashTarget(hash: string, options: { focus?: boolean } = {}): void {
  const id = flashTargetId(hash);
  if (!id || typeof document === "undefined") return;
  const started = performance.now();
  const attempt = (): void => {
    const element = document.getElementById(id);
    if (!element || element.getClientRects().length === 0) {
      if (performance.now() - started < WAIT_MS) requestAnimationFrame(attempt);
      return;
    }
    const box = element.getBoundingClientRect();
    if (box.top < 0 || box.top > window.innerHeight * 0.8) element.scrollIntoView({ block: "start" });
    element.setAttribute("data-flash", "");
    window.setTimeout(() => element.removeAttribute("data-flash"), FLASH_MS);
    // MA062: on a touch screen focusing a field would pop up the keyboard; the outline is enough there
    if (options.focus && !window.matchMedia("(pointer: coarse)").matches) {
      const field = element.querySelector<HTMLElement>(
        "input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled])"
      );
      field?.focus({ preventScroll: true });
    }
  };
  requestAnimationFrame(attempt);
}
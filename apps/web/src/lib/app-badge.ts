/**
 * App icon badge (Badging API). Two signals share the one icon:
 * - VI087: while Mediarr is open, the icon shows the number of open problems.
 * - MA004/SN123: a push that arrived while Mediarr was closed marks the installed icon (public/sw.js);
 *   opening or returning to the app replaces that mark, because you are now looking at it. When an
 *   open-problem count is known it is shown again; otherwise the badge clears.
 * Browsers without the API, or that refuse it, are left alone; the badge is a hint, never the only signal.
 */
interface BadgeNavigator {
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
}

/** The last open-problem count shown via syncAppBadge; restored when the app returns to the front. */
let lastProblemCount = 0;

export function syncAppBadge(openProblems: number | null | undefined, nav: BadgeNavigator | undefined = globalThis.navigator as BadgeNavigator | undefined): "set" | "cleared" | "unsupported" {
  if (!nav?.setAppBadge || !nav.clearAppBadge) return "unsupported";
  if (typeof openProblems === "number" && Number.isFinite(openProblems) && openProblems > 0) {
    lastProblemCount = Math.min(99, Math.floor(openProblems));
    void nav.setAppBadge(lastProblemCount).catch(() => undefined);
    return "set";
  }
  lastProblemCount = 0;
  void nav.clearAppBadge().catch(() => undefined);
  return "cleared";
}

interface BadgeEnv {
  readonly visibilityState: string;
  clearAppBadge?: (() => Promise<void>) | undefined;
  setAppBadge?: ((count?: number) => Promise<void>) | undefined;
  addEventListener(type: "visibilitychange", listener: () => void): void;
}

export function startAppBadgeClearing(env: BadgeEnv | null = browserEnv()): () => void {
  if (!env || typeof env.clearAppBadge !== "function") return () => undefined;
  const clear = env.clearAppBadge;
  const set = env.setAppBadge;
  let active = true;
  const update = () => {
    if (!active || env.visibilityState !== "visible") return;
    if (lastProblemCount > 0 && typeof set === "function") void set(lastProblemCount).catch(() => undefined);
    else void clear().catch(() => undefined);
  };
  update();
  env.addEventListener("visibilitychange", update);
  return () => {
    active = false;
  };
}

function browserEnv(): BadgeEnv | null {
  if (typeof document === "undefined" || typeof navigator === "undefined") return null;
  const nav = navigator as Navigator & BadgeNavigator;
  return {
    get visibilityState() {
      return document.visibilityState;
    },
    clearAppBadge: nav.clearAppBadge ? () => nav.clearAppBadge!() : undefined,
    setAppBadge: nav.setAppBadge ? (count?: number) => nav.setAppBadge!(count) : undefined,
    addEventListener: (type, listener) => document.addEventListener(type, listener),
  };
}

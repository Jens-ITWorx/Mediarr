import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useSession } from "../auth.js";
import { api } from "./api.js";

/**
 * SN025/SN033/SN059/SN075: small per-account shell choices — own shortcut keys, the order of the
 * media types in the Library menu group, and which tour and "what is new" card were seen. The
 * account copy arrives with the session read (no extra request); a browser copy keeps working when
 * saving is refused (Observe, a previewed role or an older server).
 */
export interface ShellPreferences {
  shortcuts?: Record<string, string>;
  navOrder?: string[];
  tourDone?: boolean;
  whatsNewSeen?: string;
}

const SHORTCUT_KEYS = /^[a-z0-9?/](?: [a-z0-9])?$/;
const NAV_PATH = /^\/[a-z0-9-][a-z0-9/-]{0,37}$/;
const SEEN_ID = /^[A-Za-z0-9._-]{1,40}$/;

/** Keeps only well-formed fields; anything else is dropped (the server validates the same shape). */
export function normalizeShellPreferences(value: unknown): ShellPreferences {
  if (!value || typeof value !== "object") return {};
  const v = value as Record<string, unknown>;
  const out: ShellPreferences = {};
  if (v.shortcuts && typeof v.shortcuts === "object") {
    const entries = Object.entries(v.shortcuts as Record<string, unknown>)
      .filter((entry): entry is [string, string] => SHORTCUT_KEYS.test(entry[0]) && typeof entry[1] === "string" && SHORTCUT_KEYS.test(entry[1]))
      .slice(0, 40);
    if (entries.length) out.shortcuts = Object.fromEntries(entries);
  }
  if (Array.isArray(v.navOrder)) {
    const order = [...new Set(v.navOrder.filter((path): path is string => typeof path === "string" && NAV_PATH.test(path)))].slice(0, 20);
    if (order.length) out.navOrder = order;
  }
  if (typeof v.tourDone === "boolean") out.tourDone = v.tourDone;
  if (typeof v.whatsNewSeen === "string" && SEEN_ID.test(v.whatsNewSeen)) out.whatsNewSeen = v.whatsNewSeen;
  return out;
}

const storageKey = (userId: string) => `mediarr.shell.${userId}`;

function readLocal(userId: string): ShellPreferences | null {
  try {
    const raw = localStorage.getItem(storageKey(userId));
    return raw ? normalizeShellPreferences(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function writeLocal(userId: string, prefs: ShellPreferences): void {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(prefs));
  } catch {
    /* private mode — the choice lasts for this page load */
  }
}

const store = new Map<string, ShellPreferences>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const emit = () => listeners.forEach((listener) => listener());
const EMPTY: ShellPreferences = {};

/** The account copy wins once it exists; before that the browser copy is used. */
export function initialShellPreferences(server: unknown, local: ShellPreferences | null): ShellPreferences {
  return server ? normalizeShellPreferences(server) : (local ?? {});
}

export function useShellPreferences(): {
  prefs: ShellPreferences;
  ready: boolean;
  update: (patch: ShellPreferences) => void;
} {
  const session = useSession();
  const userId = session.data?.user.id ?? null;
  const server = session.data?.preferences?.shell ?? null;
  useEffect(() => {
    if (!userId || store.has(userId)) return;
    store.set(userId, initialShellPreferences(server, readLocal(userId)));
    emit();
  }, [userId, server]);
  const prefs = useSyncExternalStore(
    subscribe,
    () => (userId ? store.get(userId) ?? EMPTY : EMPTY),
    () => EMPTY
  );
  const update = useCallback(
    (patch: ShellPreferences) => {
      if (!userId) return;
      const next = normalizeShellPreferences({ ...(store.get(userId) ?? {}), ...patch });
      store.set(userId, next);
      writeLocal(userId, next);
      emit();
      void api<unknown>("/account/shell-preferences", { method: "PUT", body: JSON.stringify(next) }).catch(() => undefined);
    },
    [userId]
  );
  return { prefs, ready: Boolean(userId && store.has(userId)), update };
}

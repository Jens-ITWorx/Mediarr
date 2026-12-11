/**
 * Small pure helpers that keep the app shell continuous across a deploy (SN032), an expired
 * session (SN082), a phone's back gesture over a dialog (SN065) and several open tabs (SN124).
 */

/** SN032: the server now runs another build than the one this tab loaded. */
export function isNewDeployment(loadedRevision: string | null | undefined, currentRevision: string | null | undefined): boolean {
  return Boolean(loadedRevision) && Boolean(currentRevision) && loadedRevision !== currentRevision;
}

const RETURN_KEY = "mediarr.auth.return-to";

/** SN082: only an in-app path is ever restored after signing in. */
export function safeReturnTo(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2_000) return null;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return null;
  const path = raw.split(/[?#]/, 1)[0]!;
  if (path === "/" || path === "/login" || path.startsWith("/api/")) return null;
  return raw;
}

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function sessionStore(): KeyValueStore | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Remember where the sign-in form appeared, so a sign-in elsewhere (SSO) can come back here. */
export function rememberReturnTo(location: string, store: KeyValueStore | null = sessionStore()): void {
  const safe = safeReturnTo(location);
  try {
    if (safe) store?.setItem(RETURN_KEY, safe);
  } catch {
    /* storage unavailable: the user simply lands on Start */
  }
}

/** Read and forget the remembered place. */
export function takeReturnTo(store: KeyValueStore | null = sessionStore()): string | null {
  try {
    const value = safeReturnTo(store?.getItem(RETURN_KEY));
    store?.removeItem(RETURN_KEY);
    return value;
  } catch {
    return null;
  }
}

/** SN065: the history entry an open dialog adds, marked so only that dialog removes it again. */
export function dialogHistoryState(state: unknown, dialogId: string): Record<string, unknown> {
  const base = state && typeof state === "object" ? (state as Record<string, unknown>) : {};
  return { ...base, mediarrDialog: dialogId };
}

/** Whether the current entry is still the one this dialog added (a navigation replaces it). */
export function ownsDialogEntry(state: unknown, dialogId: string): boolean {
  return Boolean(state && typeof state === "object" && (state as Record<string, unknown>).mediarrDialog === dialogId);
}

/** SN124: the one message tabs exchange; anything else on the channel is ignored. */
export const TAB_SYNC_CHANNEL = "mediarr.tab-sync";
export interface TabSyncMessage {
  type: "changed";
}
export function isTabSyncMessage(value: unknown): value is TabSyncMessage {
  return Boolean(value && typeof value === "object" && (value as { type?: unknown }).type === "changed");
}

/**
 * MA010: offer push notifications right after the first title you add — the moment it is clear
 * what a notification would be for — instead of only deep in Settings. Asked once per browser,
 * and never when the browser cannot push or the choice was already made.
 */
const KEY = "mediarr.push-offered";

export function shouldOfferPush(signals: { supported: boolean; permission: string | undefined; offered: boolean; canConfigure: boolean }): boolean {
  return signals.supported && signals.canConfigure && signals.permission === "default" && !signals.offered;
}

export function pushOfferSignals(canConfigure: boolean): { supported: boolean; permission: string | undefined; offered: boolean; canConfigure: boolean } {
  const supported = typeof window !== "undefined" && "Notification" in window && "PushManager" in window && "serviceWorker" in navigator;
  let offered = false;
  try {
    offered = localStorage.getItem(KEY) === "1";
  } catch {
    offered = true; // no storage: do not nag on every add
  }
  return { supported, permission: supported ? Notification.permission : undefined, offered, canConfigure };
}

export function markPushOffered(): void {
  try {
    localStorage.setItem(KEY, "1");
  } catch {
    /* nothing to remember */
  }
}
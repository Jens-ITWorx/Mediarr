import type { QueryClient } from "@tanstack/react-query";
import { createTrailingCoalescer } from "./live-updates.js";
import { isTabSyncMessage, TAB_SYNC_CHANNEL, type TabSyncMessage } from "./shell-continuity.js";

export interface TabChannel {
  postMessage(message: TabSyncMessage): void;
  close(): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

/**
 * SN124: a change made in one tab (follow, delete, a setting, signing out) refreshes the same data
 * in the other open tabs. Every successful mutation tells the others; each of them refetches what it
 * shows once per short window. Signing out is a mutation too, so the other tabs re-read the session
 * and fall back to the sign-in page.
 */
export function startTabSync(
  qc: QueryClient,
  open: () => TabChannel | null = () =>
    typeof BroadcastChannel === "undefined" ? null : (new BroadcastChannel(TAB_SYNC_CHANNEL) as unknown as TabChannel),
  windowMs = 1_500
): () => void {
  const channel = open();
  if (!channel) return () => undefined;
  let staleWhileHidden = false;
  const refresh = createTrailingCoalescer(() => {
    if (typeof document !== "undefined" && document.hidden) {
      staleWhileHidden = true;
      void qc.invalidateQueries({ refetchType: "none" });
      return;
    }
    void qc.invalidateQueries();
  }, windowMs);
  const onVisible = (): void => {
    if (document.hidden || !staleWhileHidden) return;
    staleWhileHidden = false;
    void qc.invalidateQueries();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  channel.onmessage = (event) => {
    if (isTabSyncMessage(event.data)) refresh.schedule();
  };
  const unsubscribe = qc.getMutationCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success") {
      try {
        channel.postMessage({ type: "changed" });
      } catch {
        /* a closed channel only means the other tabs refresh on their own schedule */
      }
    }
  });
  return () => {
    unsubscribe();
    refresh.cancel();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
    channel.close();
  };
}

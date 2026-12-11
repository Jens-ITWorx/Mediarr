import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  dialogHistoryState,
  isNewDeployment,
  isTabSyncMessage,
  ownsDialogEntry,
  rememberReturnTo,
  safeReturnTo,
  takeReturnTo,
} from "./shell-continuity.js";
import { startTabSync, type TabChannel } from "./tab-sync.js";

function memoryStore() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

describe("shell continuity", () => {
  it("notices a new deployment only when both revisions are known (SN032)", () => {
    expect(isNewDeployment("abc", "def")).toBe(true);
    expect(isNewDeployment("abc", "abc")).toBe(false);
    expect(isNewDeployment(null, "def")).toBe(false);
    expect(isNewDeployment("abc", undefined)).toBe(false);
  });

  it("restores only in-app places after signing in, once (SN082)", () => {
    expect(safeReturnTo("/activity?tab=history#x")).toBe("/activity?tab=history#x");
    expect(safeReturnTo("//evil.example")).toBeNull();
    expect(safeReturnTo("https://evil.example/")).toBeNull();
    expect(safeReturnTo("/")).toBeNull();
    expect(safeReturnTo("/login?oidc=error")).toBeNull();
    expect(safeReturnTo("/api/v1/x")).toBeNull();
    const store = memoryStore();
    rememberReturnTo("/series/abc?season=2", store);
    expect(takeReturnTo(store)).toBe("/series/abc?season=2");
    expect(takeReturnTo(store)).toBeNull();
    rememberReturnTo("/", store);
    expect(takeReturnTo(store)).toBeNull();
  });

  it("marks the dialog's own history entry (SN065)", () => {
    const state = dialogHistoryState({ __TSR_key: "k" }, "d1");
    expect(state).toEqual({ __TSR_key: "k", mediarrDialog: "d1" });
    expect(ownsDialogEntry(state, "d1")).toBe(true);
    expect(ownsDialogEntry(state, "d2")).toBe(false);
    expect(ownsDialogEntry(null, "d1")).toBe(false);
  });

  it("tells other tabs about a change and refreshes once per window (SN124)", async () => {
    vi.useFakeTimers();
    try {
      const qc = new QueryClient();
      const sent: unknown[] = [];
      const channel: TabChannel = { postMessage: (m) => void sent.push(m), close: vi.fn(), onmessage: null };
      const invalidate = vi.spyOn(qc, "invalidateQueries").mockResolvedValue();
      const stop = startTabSync(qc, () => channel, 1_000);
      await qc.getMutationCache().build(qc, { mutationFn: async () => "ok" }).execute(undefined);
      expect(sent).toEqual([{ type: "changed" }]);
      channel.onmessage!({ data: { type: "changed" } } as MessageEvent);
      channel.onmessage!({ data: { type: "changed" } } as MessageEvent);
      channel.onmessage!({ data: { type: "other" } } as MessageEvent);
      vi.advanceTimersByTime(1_000);
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(isTabSyncMessage({ type: "changed" })).toBe(true);
      stop();
      expect(channel.close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

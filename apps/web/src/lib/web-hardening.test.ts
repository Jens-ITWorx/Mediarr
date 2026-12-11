import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { isChunkLoadError, reloadOnceForChunkError } from "./chunk-reload.js";
import {
  hasActiveDetail,
  hasActiveDownload,
  hasActiveRepresentation,
  IDLE_POLL_MS,
  pollWhileActive,
} from "./polling.js";
import {
  observeGate,
  OBSERVE_QUERY_KEY,
  RUNTIME_STATE_STALE_MS,
} from "./observe-mode.js";
import { safeIdsSignature } from "../components/FixItWizard.js";
import { LIST_MAX_PAGES, LIST_STALE_TIME_MS } from "./library-list.js";

describe("observe gate (audits W4/W5/W6)", () => {
  const gate = (data: unknown, isSuccess = true, isStale = false) =>
    observeGate({ data, isSuccess, isStale } as Parameters<typeof observeGate>[0]);

  it("allows mutations only for fresh, successful, well-formed Observe-off state", () => {
    expect(gate({ observe: false })).toEqual({
      known: true,
      observing: false,
      mutationsAllowed: true,
    });
    expect(gate({ observe: true }).mutationsAllowed).toBe(false);
    expect(gate({ observe: true }).observing).toBe(true);
  });

  it("fails closed while unknown, errored, stale or malformed", () => {
    expect(gate(undefined, false)).toMatchObject({ known: false, mutationsAllowed: false });
    expect(gate({ observe: false }, false)).toMatchObject({ known: false, mutationsAllowed: false });
    expect(gate({ observe: false }, true, true)).toMatchObject({ mutationsAllowed: false });
    expect(gate(false)).toMatchObject({ known: false, mutationsAllowed: false });
    expect(gate({ observe: "no" })).toMatchObject({ known: false, mutationsAllowed: false });
  });

  it("a background poll keeps the gate open; an invalidation closes it until re-read", async () => {
    const client = new QueryClient();
    client.setQueryData(OBSERVE_QUERY_KEY, { observe: false });
    let resolve: (value: { observe: boolean }) => void = () => undefined;
    const observer = new QueryObserver(client, {
      queryKey: OBSERVE_QUERY_KEY,
      queryFn: () => new Promise<{ observe: boolean }>((r) => (resolve = r)),
      staleTime: RUNTIME_STATE_STALE_MS,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      // a poll-style refetch in flight: still fresh, the gate stays open (no flicker)
      void observer.refetch();
      expect(observer.getCurrentResult().isFetching).toBe(true);
      expect(observeGate(observer.getCurrentResult()).mutationsAllowed).toBe(true);
      resolve({ observe: false });
      await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));

      // a mode change elsewhere invalidates the shared key: closed until the re-read lands
      void client.invalidateQueries({ queryKey: OBSERVE_QUERY_KEY });
      await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(true));
      expect(observeGate(observer.getCurrentResult()).mutationsAllowed).toBe(false);
      resolve({ observe: true });
      await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));
      expect(observeGate(observer.getCurrentResult())).toMatchObject({
        known: true,
        observing: true,
        mutationsAllowed: false,
      });
    } finally {
      unsubscribe();
      client.clear();
    }
  });
});

describe("conditional polling (audit W11)", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = (data: any, status = "success") => ({ state: { data, status } });

  it("polls fast only while work is in flight, slowly when idle, never after an error", () => {
    const reps = pollWhileActive(hasActiveRepresentation, 6000);
    expect(reps(state({ representations: [{ status: "downloading" }] }))).toBe(6000);
    expect(reps(state({ representations: [{ status: "present" }] }))).toBe(IDLE_POLL_MS);
    expect(reps(state(undefined, "pending"))).toBe(false);
    expect(reps(state({ representations: [{ status: "searching" }] }, "error"))).toBe(false);
    const downloads = pollWhileActive(hasActiveDownload, 15_000);
    expect(downloads(state({ downloads: [{ status: "sent" }] }))).toBe(15_000);
    expect(downloads(state({ downloads: [{ status: "imported" }] }))).toBe(IDLE_POLL_MS);
  });

  it("follows the server's in-flight marker on artist/game/podcast/collection detail", () => {
    const detail = pollWhileActive(hasActiveDetail, 15_000);
    expect(detail(state({ activity: { active: true, jobs: 1, downloads: 0 } }))).toBe(15_000);
    expect(detail(state({ activity: { active: false, jobs: 0, downloads: 0 } }))).toBe(IDLE_POLL_MS);
    // An older server without the marker counts as idle rather than polling fast forever.
    expect(detail(state({ artist: {} }))).toBe(IDLE_POLL_MS);
    expect(detail(state({ activity: { active: true } }, "error"))).toBe(false);
  });
});

describe("library infinite lists (audit W3)", () => {
  it("keep loaded pages fresh for a while and bound the refetch fan-out", () => {
    expect(LIST_STALE_TIME_MS).toBeGreaterThanOrEqual(30_000);
    expect(LIST_MAX_PAGES).toBeGreaterThan(0);
    expect(LIST_MAX_PAGES).toBeLessThanOrEqual(100);
  });
});

describe("stale-tab chunk recovery (audit W10)", () => {
  it("recognises chunk-load failures only", () => {
    expect(
      isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: /assets/x.js"))
    ).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("Request failed with 500"))).toBe(false);
    expect(isChunkLoadError("Failed to fetch dynamically imported module")).toBe(false);
  });

  it("reloads once and then shows the error instead of looping", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    };
    const reload = vi.fn();
    let now = 1_000_000;
    const env = { storage, reload, now: () => now };
    expect(reloadOnceForChunkError(env)).toBe(true);
    expect(reloadOnceForChunkError(env)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    now += 120_000;
    expect(reloadOnceForChunkError(env)).toBe(true);
    expect(reloadOnceForChunkError({ storage: null, reload, now: () => now })).toBe(false);
  });
});

describe("Fix-it preview identity (audit W8)", () => {
  it("treats the same ids in any order as the same previewed set and any change as different", () => {
    expect(safeIdsSignature(["b", "a"])).toBe(safeIdsSignature(["a", "b"]));
    expect(safeIdsSignature(["a", "b"])).not.toBe(safeIdsSignature(["a", "b", "c"]));
    expect(safeIdsSignature([])).not.toBe(safeIdsSignature(["a"]));
  });
});

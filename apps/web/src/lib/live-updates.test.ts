import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  createLiveBatcher,
  createTrailingCoalescer,
  isProgressOnlyActivityEvent,
  JobStatusTracker,
  LiveConnectionRegistry,
  openLiveEventStream,
  parseJobChange,
  patchActivityJobProgress,
  patchRecentJobProgress,
  type LiveJobChange,
} from "./live-updates.js";

const change = (overrides: Partial<LiveJobChange> = {}): LiveJobChange => ({
  jobId: "job-1",
  type: "import.grab",
  status: "running",
  phase: "copying",
  progressCurrent: 5,
  progressTotal: 10,
  ...overrides,
});

describe("live render batching (MA029)", () => {
  it("hands a burst over once per window, keeping the latest value per key", () => {
    vi.useFakeTimers();
    try {
      const flush = vi.fn();
      const batcher = createLiveBatcher<LiveJobChange>(flush, (c) => c.jobId, 500);
      for (let i = 1; i <= 40; i += 1) batcher.push(change({ progressCurrent: i }));
      batcher.push(change({ jobId: "job-2" }));
      vi.advanceTimersByTime(499);
      expect(flush).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(flush).toHaveBeenCalledTimes(1);
      const [items, count] = flush.mock.calls[0] as [LiveJobChange[], number];
      expect(count).toBe(41);
      expect(items.map((c) => [c.jobId, c.progressCurrent])).toEqual([
        ["job-1", 40],
        ["job-2", 5],
      ]);
      batcher.push(change());
      batcher.cancel();
      vi.advanceTimersByTime(1_000);
      expect(flush).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SSE invalidation coalescing (audit W1)", () => {
  it("runs exactly one trailing invalidation for a burst of events", () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn();
      const coalescer = createTrailingCoalescer(run, 1_500);
      for (let i = 0; i < 50; i += 1) coalescer.schedule();
      expect(run).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_499);
      expect(run).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(run).toHaveBeenCalledTimes(1);
      coalescer.schedule();
      coalescer.cancel();
      vi.advanceTimersByTime(5_000);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies progress ticks apart from status transitions", () => {
    const tracker = new JobStatusTracker(2);
    expect(tracker.classify(change({ status: "queued" }))).toBe("status");
    expect(tracker.classify(change({ status: "running" }))).toBe("status");
    expect(tracker.classify(change({ progressCurrent: 6 }))).toBe("progress");
    expect(tracker.classify(change({ status: "succeeded" }))).toBe("status");
    // a job the cache already shows as running is a progress tick on first sight
    expect(tracker.classify(change({ jobId: "job-2" }), "running")).toBe("progress");
    // bounded memory: the oldest job is forgotten
    tracker.classify(change({ jobId: "job-3" }));
    expect(tracker.classify(change({ jobId: "job-1", status: "succeeded" }))).toBe("status");
  });

  it("parses job payloads defensively and recognises progress-only domain events", () => {
    expect(parseJobChange(JSON.stringify(change()))).toEqual(change());
    expect(parseJobChange("not json")).toBeNull();
    expect(parseJobChange(JSON.stringify({ jobId: 1 }))).toBeNull();
    expect(isProgressOnlyActivityEvent(JSON.stringify({ type: "download.progress" }))).toBe(true);
    expect(isProgressOnlyActivityEvent(JSON.stringify({ type: "download.completed" }))).toBe(false);
    expect(isProgressOnlyActivityEvent("garbage")).toBe(false);
  });

  it("patches progress into cached rows without a request", () => {
    const qc = new QueryClient();
    qc.setQueryData(["jobs-recent"], {
      jobs: [
        { id: "job-1", status: "running", phase: null, progressCurrent: 1, progressTotal: 10 },
      ],
    });
    qc.setQueryData(["activity", "active", ""], {
      items: [{ id: "a1", jobRef: "job-1", progress: { percent: 10, labels: [] } }],
      page: { cursor: null, hasMore: false, limit: 50 },
    });
    patchRecentJobProgress(qc, change());
    patchActivityJobProgress(qc, change());
    expect(
      qc.getQueryData<{ jobs: Array<{ progressCurrent: number }> }>(["jobs-recent"])!.jobs[0]!
        .progressCurrent
    ).toBe(5);
    expect(
      qc.getQueryData<{ items: Array<{ progress: { percent: number } }> }>([
        "activity",
        "active",
        "",
      ])!.items[0]!.progress.percent
    ).toBe(50);
    expect(qc.isFetching()).toBe(0);
  });
});

describe("openLiveEventStream (stream cap / server close recovery)", () => {
  it("reconnects with exponential backoff, resets on open, and stops after dispose", () => {
    vi.useFakeTimers();
    try {
      const sources: {
        listeners: string[];
        closed: boolean;
        onopen: (() => void) | null;
        onerror: (() => void) | null;
      }[] = [];
      const create = () => {
        const source = {
          listeners: [] as string[],
          closed: false,
          onopen: null as (() => void) | null,
          onerror: null as (() => void) | null,
          addEventListener(type: string) {
            source.listeners.push(type);
          },
          close() {
            source.closed = true;
          },
        };
        sources.push(source);
        return source as never;
      };
      const opened = vi.fn();
      const dispose = openLiveEventStream(
        "/api/v1/events/stream",
        { job: () => undefined, activity: () => undefined },
        opened,
        create
      );
      expect(sources).toHaveLength(1);
      expect(sources[0]!.listeners).toEqual(["job", "activity"]);
      // e.g. a 429 from the per-user stream cap: closed and retried after 1 s, then 2 s
      sources[0]!.onerror!();
      expect(sources[0]!.closed).toBe(true);
      vi.advanceTimersByTime(999);
      expect(sources).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sources).toHaveLength(2);
      sources[1]!.onerror!();
      vi.advanceTimersByTime(1_999);
      expect(sources).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(sources).toHaveLength(3);
      // a successful open resets the backoff and triggers the caller's catch-up refresh
      sources[2]!.onopen!();
      expect(opened).toHaveBeenCalledTimes(1);
      sources[2]!.onerror!();
      vi.advanceTimersByTime(1_000);
      expect(sources).toHaveLength(4);
      dispose();
      expect(sources[3]!.closed).toBe(true);
      sources[3]!.onerror!();
      vi.advanceTimersByTime(60_000);
      expect(sources).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports live and interrupted streams and reconnects at once on request (SN001)", () => {
    vi.useFakeTimers();
    try {
      const registry = new LiveConnectionRegistry();
      const sources: { onopen: (() => void) | null; onerror: (() => void) | null }[] = [];
      const create = () => {
        const source = { onopen: null, onerror: null, addEventListener() {}, close() {} };
        sources.push(source);
        return source as never;
      };
      const changes = vi.fn();
      registry.subscribe(changes);
      expect(registry.getSnapshot()).toBe("idle");
      const dispose = openLiveEventStream("/x", {}, () => undefined, create, registry);
      expect(registry.getSnapshot()).toBe("idle");
      sources[0]!.onopen!();
      expect(registry.getSnapshot()).toBe("live");
      sources[0]!.onerror!();
      expect(registry.getSnapshot()).toBe("interrupted");
      // the backoff would wait 1 s; reconnect opens a new stream right away
      registry.reconnect();
      expect(sources).toHaveLength(2);
      sources[1]!.onopen!();
      expect(registry.getSnapshot()).toBe("live");
      dispose();
      expect(registry.getSnapshot()).toBe("idle");
      expect(changes).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes for the back-forward cache and reopens on return (MA115)", () => {
    const registry = new LiveConnectionRegistry();
    const sources: { closed: boolean; onopen: (() => void) | null; onerror: (() => void) | null }[] = [];
    const create = () => {
      const source = { closed: false, onopen: null, onerror: null, addEventListener() {}, close() { source.closed = true; } };
      sources.push(source);
      return source as never;
    };
    const page = new EventTarget();
    const transition = (type: string, persisted: boolean) => page.dispatchEvent(Object.assign(new Event(type), { persisted }));
    const dispose = openLiveEventStream("/x", {}, () => undefined, create, registry, page);
    transition("pagehide", false);
    expect(sources[0]!.closed).toBe(false);
    transition("pagehide", true);
    expect(sources[0]!.closed).toBe(true);
    expect(sources).toHaveLength(1);
    transition("pageshow", true);
    expect(sources).toHaveLength(2);
    transition("pageshow", true);
    expect(sources).toHaveLength(2);
    dispose();
    transition("pagehide", true);
    transition("pageshow", true);
    expect(sources).toHaveLength(2);
  });
});

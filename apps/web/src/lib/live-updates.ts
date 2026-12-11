import type { QueryClient } from "@tanstack/react-query";
import type { ActivityListResponse, JobListResponse } from "@mediarr/contracts";
import { createLiveSource } from "./shared-event-source.js";

/**
 * SSE-driven cache maintenance (audit W1). Every job progress tick used to invalidate (refetch) the
 * activity and download queries, so a few busy jobs produced a request storm. Now:
 *  - a progress-only job change is patched into the cached rows with `setQueryData` (no request);
 *  - a status change (new job, queued→running, finished, failed) schedules ONE trailing
 *    invalidation per window, however many events arrive inside it;
 *  - progress-only domain events (`*.progress`) never invalidate; bounded polling covers them.
 */
export const LIVE_INVALIDATION_WINDOW_MS = 1_500;

export interface LiveJobChange {
  jobId: string;
  type: string;
  status: string;
  phase: string | null;
  progressCurrent: number | null;
  progressTotal: number | null;
}

const isNullableNumber = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isFinite(value));

/** Parse one `job` SSE payload; anything unexpected is ignored (treated as no event). */
export function parseJobChange(raw: unknown): LiveJobChange | null {
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof data !== "object" || data === null) return null;
  const value = data as Record<string, unknown>;
  if (typeof value.jobId !== "string" || typeof value.status !== "string") return null;
  if (typeof value.type !== "string") return null;
  const phase = value.phase ?? null;
  const progressCurrent = value.progressCurrent ?? null;
  const progressTotal = value.progressTotal ?? null;
  if (phase !== null && typeof phase !== "string") return null;
  if (!isNullableNumber(progressCurrent) || !isNullableNumber(progressTotal)) return null;
  return {
    jobId: value.jobId,
    type: value.type,
    status: value.status,
    phase,
    progressCurrent,
    progressTotal,
  };
}

/** A domain event that only reports progress (e.g. `download.progress`) never needs a refetch. */
export function isProgressOnlyActivityEvent(raw: unknown): boolean {
  try {
    const data = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
    const type = (data as { type?: unknown } | null)?.type;
    return typeof type === "string" && /\.progress$/.test(type);
  } catch {
    return false;
  }
}

interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** One trailing call per window: the first `schedule()` arms a timer, later ones join it. */
export function createTrailingCoalescer(
  run: () => void,
  windowMs = LIVE_INVALIDATION_WINDOW_MS,
  timers: Timers = defaultTimers
): { schedule: () => void; cancel: () => void } {
  let pending: unknown = null;
  return {
    schedule() {
      if (pending !== null) return;
      pending = timers.setTimeout(() => {
        pending = null;
        run();
      }, windowMs);
    },
    cancel() {
      if (pending !== null) timers.clearTimeout(pending);
      pending = null;
    },
  };
}

/** MA029: live events are applied to the page at most once per this window. */
export const LIVE_RENDER_BATCH_MS = 500;

/**
 * MA029: collects live events and hands them over in one batch per window, so a large import does
 * not re-render the page for every file. Keyed items keep only their latest value (a later progress
 * tick for the same job replaces the earlier one); `count` is how many events the batch absorbed.
 */
export function createLiveBatcher<T>(
  flush: (items: T[], count: number) => void,
  key: (item: T) => string,
  windowMs = LIVE_RENDER_BATCH_MS,
  timers: Timers = defaultTimers
): { push: (item: T) => void; cancel: () => void } {
  let pending: unknown = null;
  let items = new Map<string, T>();
  let count = 0;
  return {
    push(item) {
      const id = key(item);
      items.delete(id);
      items.set(id, item);
      count += 1;
      if (pending !== null) return;
      pending = timers.setTimeout(() => {
        pending = null;
        const batch = [...items.values()];
        const absorbed = count;
        items = new Map();
        count = 0;
        flush(batch, absorbed);
      }, windowMs);
    },
    cancel() {
      if (pending !== null) timers.clearTimeout(pending);
      pending = null;
      items = new Map();
      count = 0;
    },
  };
}

/**
 * Remembers the last status seen per job so a change can be classified as a status transition
 * (needs a refetch) or a progress tick (patch only). Bounded: the oldest entries are forgotten.
 */
export class JobStatusTracker {
  readonly #last = new Map<string, string>();
  constructor(private readonly limit = 500) {}

  /** `known` is the status the cache already shows for this job (if any). */
  classify(change: LiveJobChange, known?: string): "status" | "progress" {
    const previous = this.#last.get(change.jobId) ?? known;
    this.#last.delete(change.jobId);
    this.#last.set(change.jobId, change.status);
    while (this.#last.size > this.limit) {
      const oldest = this.#last.keys().next().value;
      if (oldest === undefined) break;
      this.#last.delete(oldest);
    }
    return previous === change.status ? "progress" : "status";
  }
}

/** Status the recent-jobs cache shows for a job, if it is there. */
export function cachedJobStatus(qc: QueryClient, jobId: string, queryKey: readonly unknown[] = ["jobs-recent"]): string | undefined {
  return qc.getQueryData<JobListResponse>(queryKey)?.jobs.find((job) => job.id === jobId)
    ?.status;
}

/** Patch a progress tick into the recent-jobs cache without a request. */
export function patchRecentJobProgress(qc: QueryClient, change: LiveJobChange, queryKey: readonly unknown[] = ["jobs-recent"]): void {
  qc.setQueryData<JobListResponse>(queryKey, (current) => {
    if (!current?.jobs.some((job) => job.id === change.jobId)) return current;
    return {
      ...current,
      jobs: current.jobs.map((job) =>
        job.id === change.jobId
          ? {
              ...job,
              phase: change.phase,
              progressCurrent: change.progressCurrent,
              progressTotal: change.progressTotal,
            }
          : job
      ),
    };
  });
}

/** Patch a job's progress percentage into every cached Activity Center list row it backs. */
export function patchActivityJobProgress(qc: QueryClient, change: LiveJobChange): void {
  const { progressCurrent: current, progressTotal: total } = change;
  if (current === null || total === null || total <= 0) return;
  const percent = Math.max(0, Math.min(100, (current / total) * 100));
  qc.setQueriesData<ActivityListResponse>({ queryKey: ["activity"] }, (data) => {
    if (!data || !Array.isArray(data.items)) return data;
    if (!data.items.some((item) => item.jobRef === change.jobId)) return data;
    return {
      ...data,
      items: data.items.map((item) =>
        item.jobRef === change.jobId ? { ...item, progress: { ...item.progress, percent } } : item
      ),
    };
  });
}

/**
 * VI085: every activity event an already open live stream receives, passed on to app-wide
 * listeners (the import toast) so they need no stream of their own. Two open streams deliver the
 * same event twice; listeners dedupe by the event id (`createSeenIds`).
 */
export const liveActivityBus = (() => {
  const listeners = new Set<(data: unknown) => void>();
  return {
    subscribe(listener: (data: unknown) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(data: unknown): void {
      for (const listener of listeners) {
        try {
          listener(data);
        } catch {
          /* one listener never breaks the stream */
        }
      }
    },
  };
})();

/** Bounded memory of event ids already handled; `first(id)` is true only the first time. */
export function createSeenIds(limit = 200): { first: (id: string) => boolean } {
  const seen = new Set<string>();
  return {
    first(id) {
      if (seen.has(id)) return false;
      seen.add(id);
      if (seen.size > limit) seen.delete(seen.values().next().value as string);
      return true;
    },
  };
}

/** Minimal EventSource surface, so the reconnect logic is testable without a browser. */
export interface LiveEventSource {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
}

/**
 * `/events/stream` with reconnect + exponential backoff (1 s → 30 s). The server closes a stream on
 * session re-validation, backpressure, or answers 429 above its per-user cap; a plain EventSource
 * would give up (or retry without backoff), so every live surface uses this. `onOpen` runs on each
 * (re)connect — a reconnect may have missed transitions, so callers refresh once there.
 */
export function openLiveEventStream(
  url: string,
  listeners: Record<string, (event: MessageEvent) => void>,
  onOpen: () => void,
  // MA036: one stream per browser, shared by every open tab (lib/shared-event-source.ts)
  create: (url: string) => LiveEventSource = createLiveSource,
  registry: LiveConnectionRegistry = liveConnection,
  page: Pick<EventTarget, "addEventListener" | "removeEventListener"> | undefined = typeof window === "undefined" ? undefined : window
): () => void {
  let source: LiveEventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let delay = 1_000;
  const connect = (): void => {
    if (disposed) return;
    source = create(url);
    for (const [type, listener] of Object.entries(listeners))
      source.addEventListener(
        type,
        type === "activity"
          ? (event) => {
              listener(event);
              liveActivityBus.emit(event.data);
            }
          : listener
      );
    source.onopen = () => {
      delay = 1_000;
      registry.set(handle, "live");
      onOpen();
    };
    source.onerror = () => {
      source?.close();
      if (disposed) return;
      registry.set(handle, "interrupted");
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    };
  };
  const handle = registry.add(() => {
    // "Reconnect now": skip the remaining backoff instead of waiting up to 30 s.
    if (disposed) return;
    if (retry) clearTimeout(retry);
    retry = null;
    delay = 1_000;
    source?.close();
    connect();
  });
  // MA115: an open stream keeps Back and Forward out of the browser's page cache. Leaving the page
  // closes it; coming back from the cache opens it again (onOpen then refreshes what was missed).
  let parked = false;
  const onPageHide = (event: Event): void => {
    if (!(event as PageTransitionEvent).persisted || disposed) return;
    parked = true;
    if (retry) clearTimeout(retry);
    retry = null;
    source?.close();
    source = null;
  };
  const onPageShow = (event: Event): void => {
    if (!(event as PageTransitionEvent).persisted || !parked || disposed) return;
    parked = false;
    delay = 1_000;
    connect();
  };
  page?.addEventListener("pagehide", onPageHide);
  page?.addEventListener("pageshow", onPageShow);
  connect();
  return () => {
    disposed = true;
    source?.close();
    if (retry) clearTimeout(retry);
    registry.remove(handle);
    page?.removeEventListener("pagehide", onPageHide);
    page?.removeEventListener("pageshow", onPageShow);
  };
}

/** What the open live streams report together; "idle" while none is open or none connected yet. */
export type LiveConnectionState = "idle" | "live" | "interrupted";

/**
 * SN001: one small store of every open live stream's state, so a page header can say whether the
 * numbers it shows are live or whether updates stopped (and offer to reconnect at once).
 */
export class LiveConnectionRegistry {
  #next = 0;
  readonly #streams = new Map<number, { state: "connecting" | "live" | "interrupted"; reconnect: () => void }>();
  readonly #listeners = new Set<() => void>();
  #snapshot: LiveConnectionState = "idle";

  add(reconnect: () => void): number {
    const id = ++this.#next;
    this.#streams.set(id, { state: "connecting", reconnect });
    return id;
  }
  set(id: number, state: "live" | "interrupted"): void {
    const stream = this.#streams.get(id);
    if (!stream) return;
    stream.state = state;
    this.#publish();
  }
  remove(id: number): void {
    this.#streams.delete(id);
    this.#publish();
  }
  /** Reconnects every interrupted stream now. */
  reconnect(): void {
    for (const stream of this.#streams.values())
      if (stream.state === "interrupted") stream.reconnect();
  }
  getSnapshot = (): LiveConnectionState => this.#snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  #publish(): void {
    const states = [...this.#streams.values()].map((stream) => stream.state);
    const next: LiveConnectionState = states.includes("live")
      ? "live"
      : states.includes("interrupted")
        ? "interrupted"
        : "idle";
    if (next === this.#snapshot) return;
    this.#snapshot = next;
    for (const listener of this.#listeners) listener();
  }
}

export const liveConnection = new LiveConnectionRegistry();

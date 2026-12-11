import { describe, expect, it } from "vitest";
import type { LiveEventSource } from "./live-updates.js";
import { SharedLiveSource, type SharedSourceDeps } from "./shared-event-source.js";

/** In-memory BroadcastChannel and Web Locks: one "browser" with several tabs. */
function browser() {
  const channels = new Map<string, Set<{ onmessage: ((event: { data: unknown }) => void) | null }>>();
  const queues = new Map<string, { grant: () => void; signal?: AbortSignal }[]>();
  const held = new Set<string>();
  const sources: FakeSource[] = [];

  class FakeSource implements LiveEventSource {
    onopen: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    closed = false;
    listeners = new Map<string, ((event: MessageEvent) => void)[]>();
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    close() {
      this.closed = true;
    }
    emit(type: string, data: string) {
      for (const listener of this.listeners.get(type) ?? []) listener(new MessageEvent(type, { data }));
    }
  }

  const grantNext = (name: string) => {
    const queue = queues.get(name) ?? [];
    while (queue.length) {
      const next = queue.shift()!;
      if (next.signal?.aborted) continue;
      next.grant();
      return;
    }
  };

  const deps: SharedSourceDeps = {
    create: () => {
      const source = new FakeSource();
      sources.push(source);
      return source;
    },
    channel: (name) => {
      const set = channels.get(name) ?? new Set();
      channels.set(name, set);
      const self = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage(message: unknown) {
          for (const other of set) if (other !== self) other.onmessage?.({ data: structuredClone(message) });
        },
        close() {
          set.delete(self);
        },
      };
      set.add(self);
      return self;
    },
    locks: {
      request(name, options, callback) {
        return new Promise((resolve, reject) => {
          const grant = () => {
            held.add(name);
            void callback().then(() => {
              held.delete(name);
              resolve(undefined);
              grantNext(name);
            });
          };
          options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          if (!held.has(name)) grant();
          else queues.set(name, [...(queues.get(name) ?? []), { grant, ...(options.signal ? { signal: options.signal } : {}) }]);
        });
      },
    },
  };
  return { deps, sources };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("one live stream shared by every tab (MA036)", () => {
  it("opens a single real stream and relays its events and state to other tabs", async () => {
    const { deps, sources } = browser();
    const first = new SharedLiveSource("/events", deps);
    const firstJobs: string[] = [];
    first.addEventListener("job", (event) => firstJobs.push(String(event.data)));
    await tick();
    const second = new SharedLiveSource("/events", deps);
    const secondJobs: string[] = [];
    let secondOpened = 0;
    second.onopen = () => (secondOpened += 1);
    second.addEventListener("job", (event) => secondJobs.push(String(event.data)));
    await tick();

    expect(sources).toHaveLength(1);
    expect(first.role).toBe("leader");
    expect(second.role).toBe("follower");

    sources[0]!.onopen!(new Event("open"));
    expect(secondOpened).toBe(1);
    sources[0]!.emit("job", "a");
    expect(firstJobs).toEqual(["a"]);
    expect(secondJobs).toEqual(["a"]);
  });

  it("tells a late tab that the shared stream is already open", async () => {
    const { deps, sources } = browser();
    const first = new SharedLiveSource("/events", deps);
    first.addEventListener("job", () => undefined);
    await tick();
    sources[0]!.onopen!(new Event("open"));
    const late = new SharedLiveSource("/events", deps);
    let opened = 0;
    late.onopen = () => (opened += 1);
    late.addEventListener("job", () => undefined);
    await tick();
    expect(opened).toBeGreaterThanOrEqual(1);
  });

  it("passes the stream to the next tab when the leader closes", async () => {
    const { deps, sources } = browser();
    const first = new SharedLiveSource("/events", deps);
    first.addEventListener("activity", () => undefined);
    await tick();
    const second = new SharedLiveSource("/events", deps);
    const seen: string[] = [];
    second.addEventListener("activity", (event) => seen.push(String(event.data)));
    await tick();
    first.close();
    await tick();
    expect(sources[0]!.closed).toBe(true);
    expect(second.role).toBe("leader");
    expect(sources).toHaveLength(2);
    sources[1]!.emit("activity", "b");
    expect(seen).toEqual(["b"]);
  });

  it("reports a dropped stream to followers so they retry", async () => {
    const { deps, sources } = browser();
    const first = new SharedLiveSource("/events", deps);
    await tick();
    const second = new SharedLiveSource("/events", deps);
    let errors = 0;
    second.onerror = () => (errors += 1);
    await tick();
    sources[0]!.onerror!(new Event("error"));
    expect(errors).toBe(1);
    first.close();
    second.close();
  });
});

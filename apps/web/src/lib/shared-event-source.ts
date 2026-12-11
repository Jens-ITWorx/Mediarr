import type { LiveEventSource } from "./live-updates.js";

/**
 * MA036: one live connection per browser instead of one per tab. The server caps live streams per
 * user (429 above it), so a second or third open tab used to lose its updates. Tabs elect a leader
 * with a Web Lock; only the leader holds the real EventSource and relays every event, open and error
 * over a BroadcastChannel. When the leader tab closes, its lock passes to the next tab, which opens
 * the stream itself. Without Web Locks or BroadcastChannel every tab keeps its own stream, as before.
 *
 * Each instance behaves like an EventSource for `openLiveEventStream`: `onopen` when the shared
 * stream is (re)connected, `onerror` when it drops, after which the caller closes it and retries
 * with its usual backoff (and one of the retrying tabs becomes the new leader).
 */
interface ChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

interface LocksLike {
  request(
    name: string,
    options: { signal?: AbortSignal },
    callback: () => Promise<void>
  ): Promise<unknown>;
}

export interface SharedSourceDeps {
  create: (url: string) => LiveEventSource;
  channel: (name: string) => ChannelLike;
  locks: LocksLike;
  messageEvent?: (type: string, init: { data: unknown; lastEventId: string }) => MessageEvent;
}

type Relay =
  | { kind: "hello"; types: string[] }
  | { kind: "state"; open: boolean }
  | { kind: "leader" }
  | { kind: "open" }
  | { kind: "error" }
  | { kind: "event"; type: string; data: unknown; lastEventId: string };

function isRelay(value: unknown): value is Relay {
  return typeof value === "object" && value !== null && typeof (value as { kind?: unknown }).kind === "string";
}

const defaultMessageEvent = (type: string, init: { data: unknown; lastEventId: string }) =>
  new MessageEvent(type, init);

export class SharedLiveSource implements LiveEventSource {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly #listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  readonly #relayed = new Set<string>();
  readonly #channel: ChannelLike;
  readonly #abort = new AbortController();
  readonly #deps: SharedSourceDeps;
  readonly #url: string;
  #role: "follower" | "leader" = "follower";
  #source: LiveEventSource | null = null;
  #leaderOpen = false;
  #release: (() => void) | null = null;
  #closed = false;

  constructor(url: string, deps: SharedSourceDeps) {
    this.#url = url;
    this.#deps = deps;
    this.#channel = deps.channel(`mediarr-live:${url}`);
    this.#channel.onmessage = (event) => this.#receive(event.data);
    deps.locks
      .request(`mediarr-live:${url}`, { signal: this.#abort.signal }, () => this.#lead())
      .catch(() => undefined); // aborted on close
    // Ask a leader that already runs whether it is connected, and which event types to relay.
    queueMicrotask(() => this.#post({ kind: "hello", types: [...this.#listeners.keys()] }));
  }

  get role(): "follower" | "leader" {
    return this.#role;
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
    if (this.#role === "leader") this.#relayType(type);
    else this.#post({ kind: "hello", types: [type] });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
    this.#source?.close();
    this.#source = null;
    this.#release?.();
    this.#release = null;
    this.#channel.onmessage = null;
    this.#channel.close();
  }

  #post(message: Relay): void {
    if (this.#closed) return;
    try {
      this.#channel.postMessage(message);
    } catch {
      /* a closed channel during teardown */
    }
  }

  #dispatch(type: string, event: MessageEvent): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }

  #receive(message: unknown): void {
    if (this.#closed || !isRelay(message)) return;
    if (this.#role === "leader") {
      if (message.kind === "hello") {
        for (const type of message.types) this.#relayType(type);
        this.#post({ kind: "state", open: this.#leaderOpen });
      }
      return;
    }
    switch (message.kind) {
      case "leader":
        this.#post({ kind: "hello", types: [...this.#listeners.keys()] });
        break;
      case "state":
        if (message.open) this.onopen?.(new Event("open"));
        break;
      case "open":
        this.onopen?.(new Event("open"));
        break;
      case "error":
        this.onerror?.(new Event("error"));
        break;
      case "event": {
        const make = this.#deps.messageEvent ?? defaultMessageEvent;
        this.#dispatch(message.type, make(message.type, { data: message.data, lastEventId: message.lastEventId }));
        break;
      }
    }
  }

  #relayType(type: string): void {
    if (!this.#source || this.#relayed.has(type)) return;
    this.#relayed.add(type);
    this.#source.addEventListener(type, (event) => {
      this.#dispatch(type, event);
      this.#post({ kind: "event", type, data: event.data, lastEventId: event.lastEventId ?? "" });
    });
  }

  async #lead(): Promise<void> {
    if (this.#closed) return;
    this.#role = "leader";
    const source = this.#deps.create(this.#url);
    this.#source = source;
    for (const type of this.#listeners.keys()) this.#relayType(type);
    source.onopen = (event) => {
      this.#leaderOpen = true;
      this.#post({ kind: "open" });
      this.onopen?.(event);
    };
    source.onerror = (event) => {
      this.#leaderOpen = false;
      this.#post({ kind: "error" });
      this.onerror?.(event);
    };
    // Followers that said hello before any tab led announce their event types again.
    this.#post({ kind: "leader" });
    await new Promise<void>((resolve) => {
      this.#release = resolve;
      if (this.#closed) resolve();
    });
  }
}

/** The live source for this browser: shared across tabs where the platform allows it. */
export function createLiveSource(url: string): LiveEventSource {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  const locks = (nav as { locks?: LocksLike } | undefined)?.locks;
  // Only in a browser page: other runtimes (tests, workers) keep a plain stream of their own.
  if (typeof window === "undefined" || !locks || typeof BroadcastChannel === "undefined") return new EventSource(url);
  return new SharedLiveSource(url, {
    create: (target) => new EventSource(target),
    channel: (name) => new BroadcastChannel(name) as unknown as ChannelLike,
    locks,
  });
}

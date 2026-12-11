/**
 * MA032: the last body of each recently read API address, with its ETag, kept in memory only (the
 * server sends `no-store`, so the browser's own cache never holds API bodies). A refresh sends the
 * tag; a 304 means the server would send exactly these bytes again, so they are reused without
 * transferring the list. Bounded by entries and by size; cleared on sign-out and privacy purges.
 */
const MAX_ENTRIES = 48;
const MAX_TOTAL_CHARS = 6_000_000;
const MAX_ENTRY_CHARS = 1_500_000;

interface Entry {
  etag: string;
  text: string;
}

export class EtagMemory {
  readonly #entries = new Map<string, Entry>();
  #chars = 0;

  constructor(
    private readonly maxEntries = MAX_ENTRIES,
    private readonly maxTotalChars = MAX_TOTAL_CHARS,
    private readonly maxEntryChars = MAX_ENTRY_CHARS
  ) {}

  /** The tag to send for this address, if a body for it is remembered. */
  tagFor(path: string): string | null {
    return this.#entries.get(path)?.etag ?? null;
  }

  /** The remembered body after a 304, refreshed as most recently used; null if it was evicted. */
  reuse(path: string, etag: string | null): string | null {
    const entry = this.#entries.get(path);
    if (!entry || (etag !== null && etag !== entry.etag)) return null;
    this.#entries.delete(path);
    this.#entries.set(path, entry);
    return entry.text;
  }

  remember(path: string, etag: string | null, text: string): void {
    this.forget(path);
    if (!etag || text.length > this.maxEntryChars) return;
    this.#entries.set(path, { etag, text });
    this.#chars += text.length;
    while (this.#entries.size > this.maxEntries || this.#chars > this.maxTotalChars) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
  }

  forget(path: string): void {
    const entry = this.#entries.get(path);
    if (!entry) return;
    this.#chars -= entry.text.length;
    this.#entries.delete(path);
  }

  clear(): void {
    this.#entries.clear();
    this.#chars = 0;
  }

  get size(): number {
    return this.#entries.size;
  }
}

export const apiEtags = new EtagMemory();

/** A plain GET the caller did not make conditional itself. */
export function usesEtagMemory(init: RequestInit | undefined, headers: Headers): boolean {
  const method = (init?.method ?? "GET").toUpperCase();
  return method === "GET" && !headers.has("if-none-match") && init?.cache !== "no-store";
}

/**
 * A16 — `download.progress` persistence throttle. The poller reports progress for every active
 * download on every poll (once a minute); persisting each one filled the event log with rows that
 * carry no evidence. Progress is always published live (SSE); it is persisted only on the first
 * observation of a grab, when it crosses into a new 10% step, or when 10 minutes have passed since
 * the last persisted observation of that grab.
 */
export class DownloadProgressThrottle {
  readonly #last = new Map<string, { bucket: number; at: number }>();

  constructor(
    private readonly intervalMs = 10 * 60_000,
    private readonly step = 0.1,
    private readonly maxTracked = 2_000
  ) {}

  /** True when this observation should be persisted; records it as the last persisted one. */
  shouldPersist(grabId: string, progress: number | undefined, now = Date.now()): boolean {
    const bucket =
      progress === undefined || !Number.isFinite(progress)
        ? -1
        : Math.floor(Math.min(1, Math.max(0, progress)) / this.step + 1e-9);
    const last = this.#last.get(grabId);
    if (last && bucket <= last.bucket && now - last.at < this.intervalMs) return false;
    if (!last && this.#last.size >= this.maxTracked) this.#prune(now);
    this.#last.set(grabId, { bucket, at: now });
    return true;
  }

  /** A terminal transition ends the grab's progress history. */
  forget(grabId: string): void {
    this.#last.delete(grabId);
  }

  get tracked(): number {
    return this.#last.size;
  }

  #prune(now: number): void {
    for (const [grabId, entry] of this.#last)
      if (now - entry.at >= this.intervalMs) this.#last.delete(grabId);
    // Still full (many genuinely active grabs): drop the oldest entries; worst case one extra row.
    for (const grabId of this.#last.keys()) {
      if (this.#last.size < this.maxTracked) break;
      this.#last.delete(grabId);
    }
  }
}

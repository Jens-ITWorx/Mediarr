/**
 * Stalled transfers (VI009). The transfer list polls; when a downloading row reports the same
 * progress for longer than STALL_AFTER_MS, it reads as stalled "since" the moment that value first
 * appeared. The memory is per tab: after a reload a stall shows again once the window has passed.
 */
export const STALL_AFTER_MS = 5 * 60_000;

export class StallTracker {
  readonly #seen = new Map<string, { progress: number; since: number }>();
  constructor(private readonly limit = 500) {}

  /** Returns the time the progress last moved when the row is stalled, else null. */
  observe(id: string, progress: number | null, active: boolean, now: number): number | null {
    if (!active || progress == null || progress >= 1) {
      this.#seen.delete(id);
      return null;
    }
    const previous = this.#seen.get(id);
    if (!previous || previous.progress !== progress) {
      this.#seen.delete(id);
      this.#seen.set(id, { progress, since: now });
      while (this.#seen.size > this.limit) {
        const oldest = this.#seen.keys().next().value;
        if (oldest === undefined) break;
        this.#seen.delete(oldest);
      }
      return null;
    }
    return now - previous.since >= STALL_AFTER_MS ? previous.since : null;
  }
}

/** One tracker for the tab, shared by the transfer surfaces. */
export const transferStalls = new StallTracker();

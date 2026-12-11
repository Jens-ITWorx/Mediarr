/**
 * Audit D2b — folds repeated effect denials into one recorded event per (key, mode) state.
 *
 * Under Observe/deny-all (or Paused etc.) every scheduler beat of a denied job used to append a
 * `job.admission_denied` event, and every deferred re-run a `job.suppressed` event — unbounded event
 * growth that also buried real history. A denial is now recorded when it is the FIRST for its key or
 * its signature (mode + reason) changed; identical repeats are only counted, and the count rides the
 * next recorded event as `repeatsSincePrevious`. A successful authorization clears the key, so the
 * next denial after a mode change is recorded again. The state is in-memory (one record per key per
 * process lifetime and mode state) and bounded to `maxKeys` entries.
 */
export class DenialAggregator {
  readonly #state = new Map<string, { signature: string; repeats: number }>();

  constructor(private readonly maxKeys = 2_000) {}

  /** `record` says whether to append the event; `repeatsSincePrevious` is the folded count. */
  observe(key: string, signature: string): { record: boolean; repeatsSincePrevious: number } {
    const current = this.#state.get(key);
    if (current && current.signature === signature) {
      current.repeats++;
      return { record: false, repeatsSincePrevious: current.repeats };
    }
    const repeatsSincePrevious = current?.repeats ?? 0;
    this.#state.delete(key);
    if (this.#state.size >= this.maxKeys) {
      const oldest = this.#state.keys().next().value;
      if (oldest !== undefined) this.#state.delete(oldest);
    }
    this.#state.set(key, { signature, repeats: 0 });
    return { record: true, repeatsSincePrevious };
  }

  /** An allowed authorization ends the denial state for this key. */
  clear(key: string): void {
    this.#state.delete(key);
  }
}

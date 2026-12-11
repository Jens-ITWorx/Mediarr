import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";

/**
 * Privacy classification of durable work (adult domain). A
 * classifier names the private scope of a job or event from its resource ref and type; the engine
 * and the event log then register the correlation in `privacy_correlations`, so sibling rows that
 * carry no resource ref of their own (child jobs, outbox rows, ref-less events) stay hidden too.
 */
export type PrivacyScopeName = "adult";
export type PrivacyClassifier = (
  resourceRef: string | null | undefined,
  type: string
) => PrivacyScopeName | null;
/** Notified after a registration was written (it may still roll back with its transaction). */
export type PrivacyRegistrationListener = (correlationId: string, scope: PrivacyScopeName) => void;

/** Idempotent registration; callers run it inside the owning transaction when there is one. */
export async function registerPrivacyCorrelation(
  db: Db,
  correlationId: string,
  scope: PrivacyScopeName
): Promise<void> {
  await db
    .insertInto("privacy_correlations")
    .values({ correlation_id: correlationId, scope, created_at: nowIso() })
    .onConflict((conflict) => conflict.column("correlation_id").doNothing())
    .execute();
}

/**
 * Cheap private-correlation check for live fan-out (SSE). Positive answers are permanent (a
 * correlation never becomes public again); negative answers are cached briefly so a registration
 * made outside this process is still observed within the TTL. Registrations made through the
 * engine/event-log classifier are remembered immediately, so live events are never late-hidden.
 */
export class PrivateCorrelationIndex {
  readonly #known = new Set<string>();
  readonly #negative = new Map<string, number>();
  readonly #negativeTtlMs: number;
  readonly #maxEntries: number;

  constructor(
    private readonly db: Db,
    options: { negativeTtlMs?: number; maxEntries?: number } = {}
  ) {
    this.#negativeTtlMs = options.negativeTtlMs ?? 5_000;
    this.#maxEntries = options.maxEntries ?? 50_000;
  }

  remember(correlationId: string): void {
    this.#negative.delete(correlationId);
    // Bounded: on overflow fall back to the database rather than grow without limit.
    if (this.#known.size >= this.#maxEntries) this.#known.clear();
    this.#known.add(correlationId);
  }

  async isPrivate(correlationId: string | null | undefined): Promise<boolean> {
    if (!correlationId) return false;
    if (this.#known.has(correlationId)) return true;
    const expires = this.#negative.get(correlationId);
    if (expires !== undefined && expires > Date.now()) return false;
    const row = await this.db
      .selectFrom("privacy_correlations")
      .select("correlation_id")
      .where("correlation_id", "=", correlationId)
      .executeTakeFirst();
    if (row) {
      this.remember(correlationId);
      return true;
    }
    if (this.#negative.size >= this.#maxEntries) this.#negative.clear();
    this.#negative.set(correlationId, Date.now() + this.#negativeTtlMs);
    return false;
  }
}

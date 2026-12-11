import { indexerRetryUntil } from "./rate-limit.js";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { randomUUID } from "node:crypto";

export const indexerBudgetTrackingKey = (indexerId: string, kind: "search" | "grab") =>
  `indexer.budget-tracking.${kind}.${indexerId}`;
export interface IndexerBudgetReservation extends AdmissionDecision {
  reservationId: string | null;
}

export interface AdmissionDecision {
  admitted: boolean;
  reason: string | null;
  /** earliest next-eligible time when denied for pacing reasons */
  retryAt: string | null;
  code?:
    | "request_delay"
    | "hourly_limit"
    | "daily_limit"
    | "budget_pacing"
    | "invalid_budget"
    | "unavailable"
    | "rate_limited";
}

/** Spread the remaining local admissions evenly until the first recorded replenishment. */
export function indexerBudgetPacing(
  used: number,
  limit: number | null,
  oldest: string | null,
  latest: string | null,
  now: number
): { active: boolean; nextEligibleAt: string | null } {
  if (
    limit === null ||
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    used < Math.ceil(limit * 0.8) ||
    used >= limit ||
    !oldest ||
    !latest
  )
    return { active: false, nextEligibleAt: null };
  const first = Date.parse(oldest),
    last = Date.parse(latest);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last > now)
    return { active: false, nextEligibleAt: null };
  const next = last + Math.ceil((first + 86_400_001 - last) / (limit - used + 1));
  return next > now
    ? { active: true, nextEligibleAt: new Date(next).toISOString() }
    : { active: false, nextEligibleAt: null };
}

/**
 * Per-indexer request admission: request-delay spacing plus hourly/daily query budgets and
 * daily grab budgets, computed from the durable indexer_events ledger (restart-safe — no
 * in-memory counters that reset and let a boot storm through).
 */
export class IndexerAdmission {
  constructor(private readonly db: Db) {}

  async #window(
    indexerId: string,
    kind: "search" | "grab",
    limit: number | null,
    span: number,
    now: number
  ): Promise<AdmissionDecision> {
    if (limit === null) return { admitted: true, reason: null, retryAt: null };
    if (!Number.isSafeInteger(limit) || limit <= 0)
      return {
        admitted: false,
        reason: "indexer budget requires review",
        retryAt: null,
        code: "invalid_budget",
      };
    const cutoff = new Date(now - span).toISOString();
    const base = this.db
      .selectFrom("indexer_events")
      .where("indexer_id", "=", indexerId)
      .where("kind", "in", [kind, `${kind}_reserved`])
      .where("occurred_at", ">=", cutoff);
    const facts = await base
      .select((eb) => [
        eb.fn.countAll<number>().as("n"),
        eb.fn.min("occurred_at").as("first"),
        eb.fn.max("occurred_at").as("last"),
      ])
      .executeTakeFirstOrThrow();
    const count = Number(facts.n);
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      (count > 0 &&
        (!facts.first ||
          !facts.last ||
          !Number.isFinite(Date.parse(facts.first)) ||
          !Number.isFinite(Date.parse(facts.last)) ||
          Date.parse(facts.last) > now))
    )
      return {
        admitted: false,
        reason: "indexer budget ledger requires review",
        retryAt: null,
        code: "invalid_budget",
      };
    if (count >= limit) {
      const release = await base
        .select("occurred_at")
        .orderBy("occurred_at")
        .orderBy("id")
        .offset(count - limit)
        .limit(1)
        .executeTakeFirst();
      const at = release ? Date.parse(release.occurred_at) + span + 1 : NaN;
      return {
        admitted: false,
        reason: `${span === 3_600_000 ? "hourly rate" : `daily ${kind === "search" ? "query" : "grab"}`} limit reached (${count}/${limit})`,
        retryAt: Number.isFinite(at) ? new Date(Math.max(now + 1, at)).toISOString() : null,
        code: span === 3_600_000 ? "hourly_limit" : "daily_limit",
      };
    }
    if (span === 86_400_000) {
      const pacing = indexerBudgetPacing(count, limit, facts.first, facts.last, now);
      if (pacing.active)
        return {
          admitted: false,
          reason: `indexer ${kind} budget pacing (${count}/${limit})`,
          retryAt: pacing.nextEligibleAt,
          code: "budget_pacing",
        };
    }
    return { admitted: true, reason: null, retryAt: null };
  }

  async admitSearch(indexer: {
    id: string;
    request_delay_ms: number | null;
    rate_limit_per_hour: number | null;
    query_limit_per_day: number | null;
  }): Promise<AdmissionDecision> {
    const now = Date.now();
    const retryAt = await indexerRetryUntil(this.db, indexer.id);
    if (retryAt)
      return { admitted: false, reason: "provider Retry-After", retryAt, code: "rate_limited" };

    if (indexer.request_delay_ms != null) {
      const last = await this.db
        .selectFrom("indexer_events")
        .select(["occurred_at"])
        .where("indexer_id", "=", indexer.id)
        .where("kind", "in", ["search", "search_reserved"])
        .orderBy("occurred_at", "desc")
        .limit(1)
        .executeTakeFirst();
      if (last) {
        const elapsed = now - new Date(last.occurred_at).getTime();
        if (elapsed < indexer.request_delay_ms) {
          return {
            admitted: false,
            reason: `request delay: ${indexer.request_delay_ms - elapsed}ms remaining`,
            retryAt: new Date(now + indexer.request_delay_ms - elapsed).toISOString(),
            code: "request_delay",
          };
        }
      }
    }

    const hourly = await this.#window(
      indexer.id,
      "search",
      indexer.rate_limit_per_hour,
      3_600_000,
      now
    );
    if (!hourly.admitted) return hourly;
    return this.#window(indexer.id, "search", indexer.query_limit_per_day, 86_400_000, now);
  }

  async admitGrab(indexer: {
    id: string;
    grab_limit_per_day: number | null;
  }): Promise<AdmissionDecision> {
    return this.#window(indexer.id, "grab", indexer.grab_limit_per_day, 86_400_000, Date.now());
  }

  /** Reserve before EACH outbound attempt. The indexer row serializes concurrent callers;
   * the transaction ends before any provider/client call. Unknown/crashed attempts retain quota. */
  async reserve(
    kind: "search" | "grab",
    indexerId: string,
    reservationId = randomUUID()
  ): Promise<IndexerBudgetReservation> {
    return this.db.transaction().execute(async (trx) => {
      if (!isPostgresDb(trx))
        await trx
          .updateTable("indexers")
          .set({ updated_at: sql<string>`updated_at` })
          .where("id", "=", indexerId)
          .execute();
      let query = trx.selectFrom("indexers").selectAll().where("id", "=", indexerId);
      if (isPostgresDb(trx)) query = query.forUpdate();
      const indexer = await query.executeTakeFirst();
      if (!indexer || indexer.enabled !== 1)
        return {
          admitted: false,
          reason: "indexer unavailable",
          retryAt: null,
          code: "unavailable" as const,
          reservationId: null,
        };
      const limits =
        kind === "search"
          ? [indexer.rate_limit_per_hour, indexer.query_limit_per_day]
          : [indexer.grab_limit_per_day];
      if (limits.some((limit) => limit !== null && (!Number.isSafeInteger(limit) || limit <= 0)))
        return {
          admitted: false,
          reason: "indexer budget requires review",
          retryAt: null,
          code: "invalid_budget" as const,
          reservationId: null,
        };
      const policy = new IndexerAdmission(trx);
      const admission =
        kind === "search" ? await policy.admitSearch(indexer) : await policy.admitGrab(indexer);
      if (!admission.admitted) return { ...admission, reservationId: null };
      const now = new Date().toISOString();
      await trx
        .insertInto("app_settings")
        .values({ key: indexerBudgetTrackingKey(indexerId, kind), value: now, updated_at: now })
        .onConflict((conflict) => conflict.column("key").doNothing())
        .execute();
      await trx
        .insertInto("indexer_events")
        .values({
          id: reservationId,
          indexer_id: indexerId,
          kind: `${kind}_reserved`,
          ok: 0,
          status_code: null,
          duration_ms: 0,
          result_count: null,
          error: null,
          occurred_at: now,
        })
        .execute();
      return { admitted: true, reason: null, retryAt: null, reservationId };
    });
  }
}

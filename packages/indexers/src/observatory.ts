import { indexerRetryUntil, indexerRetryUntilMap, recordIndexerRetryAfter } from "./rate-limit.js";
import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";

export const STATIC_INDEXER_CAPABILITIES = ["definition", "rss"] as const;

/**
 * Semantic indexer states (P0F). Every value is backed by durable evidence in `indexer_events`:
 *  - `untested`      no search or connection test was ever recorded — nothing is known, so nothing
 *                    is claimed. A freshly imported indexer starts here, never at "healthy";
 *  - `healthy`       the most recent evidence is a success and the last day is not failure-dominated;
 *  - `degraded`      recent failures outweigh successes, or the latest attempt failed but the
 *                    cool-off has not (yet) engaged;
 *  - `rate_limited`  the cool-off is active and the failure signature is a rate limit (HTTP 429 or
 *                    a "too many requests"/rate-limit message);
 *  - `failed`        the cool-off is active for any other failure streak (auth, DNS, 5xx, timeouts);
 *  - `disabled_temporarily` legacy alias kept for compatibility; no longer emitted.
 * The route layer adds `disabled` for indexers the operator switched off.
 */
export type IndexerState =
  "untested" | "healthy" | "degraded" | "rate_limited" | "failed" | "disabled_temporarily";

export interface IndexerHealth {
  indexerId: string;
  state: IndexerState;
  /** when the state was derived from ledger evidence: the latest event's timestamp */
  evidenceAt: string | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  searches24h: number;
  results24h: number;
  grabs24h: number;
  failures24h: number;
  authFailures24h: number;
  medianLatencyMs: number | null;
  p95LatencyMs: number | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  /** when temporarily disabled: the recovery time */
  disabledUntil: string | null;
  recentErrors: string[];
}

/**
 * Indexer Observatory: durable per-indexer telemetry + automatic temporary degradation. All
 * facts come from the indexer_events ledger; failure streaks disable an indexer with escalating
 * cool-offs (5m → 15m → 60m capped), and a single success fully recovers it.
 */
export class Observatory {
  constructor(private readonly db: Db) {}

  /** Finish the SAME reserved attempt; never insert a second quota event after the call. */
  async completeReservation(
    indexerId: string,
    reservationId: string,
    kind: "search" | "grab",
    result: {
      ok: boolean;
      durationMs: number;
      resultCount?: number;
      statusCode?: number;
      error?: string;
      cancelled?: boolean;
      retryAfterSeconds?: number;
    }
  ): Promise<void> {
    if (result.cancelled) {
      // The dispatched request consumed quota. Keep its reserved kind, outside provider-health
      // evidence, and annotate it without fabricating either success or failure.
      await this.db
        .updateTable("indexer_events")
        .set({ duration_ms: Math.round(result.durationMs), error: "request cancelled by caller" })
        .where("id", "=", reservationId)
        .where("indexer_id", "=", indexerId)
        .where("kind", "=", `${kind}_reserved`)
        .execute();
      return;
    }
    if (!result.ok && isRateLimit(result.statusCode ?? null, result.error ?? null))
      await recordIndexerRetryAfter(this.db, indexerId, result.retryAfterSeconds);
    await this.db
      .updateTable("indexer_events")
      .set({
        kind,
        ok: result.ok ? 1 : 0,
        duration_ms: Math.round(result.durationMs),
        result_count: result.resultCount ?? null,
        status_code: result.statusCode ?? null,
        error: result.error ?? null,
      })
      .where("id", "=", reservationId)
      .where("indexer_id", "=", indexerId)
      .where("kind", "=", `${kind}_reserved`)
      .execute();
  }

  async recordSearch(
    indexerId: string,
    result: {
      ok: boolean;
      durationMs: number;
      resultCount?: number;
      statusCode?: number;
      error?: string;
      retryAfterSeconds?: number;
    }
  ): Promise<void> {
    if (!result.ok && isRateLimit(result.statusCode ?? null, result.error ?? null))
      await recordIndexerRetryAfter(this.db, indexerId, result.retryAfterSeconds);
    await this.db
      .insertInto("indexer_events")
      .values({
        id: randomUUID(),
        indexer_id: indexerId,
        kind: "search",
        ok: result.ok ? 1 : 0,
        status_code: result.statusCode ?? null,
        duration_ms: Math.round(result.durationMs),
        result_count: result.resultCount ?? null,
        error: result.error ?? null,
        occurred_at: nowIso(),
      })
      .execute();
  }

  /** A connection/capabilities test is evidence too — recorded so "untested" can become truthful. */
  async recordTest(
    indexerId: string,
    result: { ok: boolean; durationMs: number; statusCode?: number; error?: string }
  ): Promise<void> {
    await this.db
      .insertInto("indexer_events")
      .values({
        id: randomUUID(),
        indexer_id: indexerId,
        kind: "test",
        ok: result.ok ? 1 : 0,
        status_code: result.statusCode ?? null,
        duration_ms: Math.round(result.durationMs),
        result_count: null,
        error: result.error ?? null,
        occurred_at: nowIso(),
      })
      .execute();
  }

  #providerEvidence(includeStaleTests = false) {
    // Older versions recorded local YAML and RSS capabilities as connection successes.
    return this.db.selectFrom("indexer_events")
      .leftJoin("indexers as configuration", "configuration.id", "indexer_events.indexer_id")
      .where(({ eb, or }) => or([
        eb("configuration.protocol", "is", null),
        eb.and([
          eb("configuration.protocol", "not in", STATIC_INDEXER_CAPABILITIES),
          ...(includeStaleTests ? [] : [
            eb("indexer_events.occurred_at", ">=", eb.ref("configuration.updated_at")),
          ]),
        ]),
        eb("indexer_events.kind", "!=", "test"),
        eb("indexer_events.ok", "=", 0),
      ]));
  }

  /**
   * Bounded state summary for a list of indexers in two queries (no per-row round trips): the latest
   * event per indexer decides "untested" vs evidence, the last 24h decide degraded, and the cool-off
   * gate decides rate_limited/failed. Onboarding requests historical tests so it can label them
   * stale against the current configuration without counting them as usable.
   */
  async summarize(
    indexerIds: string[],
    options: { includeStaleTests?: boolean } = {},
  ): Promise<Map<string, IndexerSummary>> {
    const out = new Map<string, IndexerSummary>();
    if (indexerIds.length === 0) return out;
    const since = new Date(Date.now() - 86_400_000).toISOString();
    const events = await this.#providerEvidence(options.includeStaleTests)
      .select(["indexer_id", "kind", "ok", "status_code", "error", "occurred_at", "configuration.protocol"])
      .where("indexer_id", "in", indexerIds)
      .where("kind", "in", ["search", "test"])
      .orderBy("occurred_at", "desc")
      .execute();
    const retryUntil = await indexerRetryUntilMap(this.db, indexerIds);
    const byIndexer = new Map<string, typeof events>();
    for (const e of events) {
      const list = byIndexer.get(e.indexer_id) ?? [];
      if (list.length < 40) list.push(e);
      byIndexer.set(e.indexer_id, list);
    }
    for (const id of indexerIds) {
      const list = byIndexer.get(id) ?? [];
      const latest = list[0];
      if (!latest) {
        out.set(id, {
          state: "untested",
          evidenceAt: null,
          lastSuccessAt: null,
          lastError: null,
          disabledUntil: null,
          searches24h: 0,
          failures24h: 0,
        });
        continue;
      }
      const recent = list.filter((e) => e.occurred_at >= since);
      const searches = recent.filter((e) => e.kind === "search");
      const failures24h = searches.filter((e) => e.ok === 0).length;
      const okCount = searches.length - failures24h;
      // streak over searches only — a passing connection test does not end a search-failure streak
      let streak = 0;
      for (const e of list.filter((e) => e.kind === "search")) {
        if (e.ok === 1) break;
        streak++;
      }
      const lastFailure = list.find((e) => e.ok === 0);
      const failureGate = coolOff(streak, lastFailure?.occurred_at ?? null);
      const retry = retryUntil.get(id) ?? null;
      const gate =
        failureGate && retry ? (failureGate > retry ? failureGate : retry) : (failureGate ?? retry);
      let state: IndexerState;
      if (gate)
        state =
          retry || isRateLimit(lastFailure?.status_code ?? null, lastFailure?.error ?? null)
            ? "rate_limited"
            : "failed";
      else if (searches.length > 0 && failures24h > okCount) state = "degraded";
      else if (latest.ok === 1) state = "healthy";
      else state = "degraded";
      const pause = indexerPause(list, Date.now());
      out.set(id, {
        state,
        evidenceAt: latest.occurred_at,
        lastSuccessAt: list.find((e) => e.ok === 1)?.occurred_at ?? null,
        lastError: lastFailure?.error ?? null,
        disabledUntil: gate,
        searches24h: searches.length,
        failures24h,
        pause: pause && STATIC_INDEXER_CAPABILITIES.some((protocol) => protocol === latest.protocol)
          ? { ...pause, retestDueAt: null } : pause,
      });
    }
    return out;
  }

  async recordGrab(indexerId: string, ok: boolean, error?: string): Promise<void> {
    await this.db
      .insertInto("indexer_events")
      .values({
        id: randomUUID(),
        indexer_id: indexerId,
        kind: "grab",
        ok: ok ? 1 : 0,
        status_code: null,
        duration_ms: 0,
        result_count: null,
        error: error ?? null,
        occurred_at: nowIso(),
      })
      .execute();
  }

  /** consecutive trailing search failures (streak broken by any success) */
  async #failureStreak(indexerId: string): Promise<number> {
    const recent = await this.db
      .selectFrom("indexer_events")
      .select(["ok"])
      .where("indexer_id", "=", indexerId)
      .where("kind", "=", "search")
      .orderBy("occurred_at", "desc")
      .limit(20)
      .execute();
    let streak = 0;
    for (const event of recent) {
      if (event.ok === 1) break;
      streak++;
    }
    return streak;
  }

  /**
   * Temporary-degradation gate for the planner: after 3 consecutive failures the indexer is
   * skipped until a cool-off elapses (5m at 3 fails, 15m at 5, 60m at 8+). The next attempt
   * after cool-off acts as the probe; success resets everything.
   */
  async isTemporarilyDisabled(
    indexerId: string
  ): Promise<{ disabled: boolean; until: string | null; reason: string | null }> {
    const failure = await this.#failureDisabled(indexerId);
    const retry = await indexerRetryUntil(this.db, indexerId);
    if (!retry) return failure;
    return {
      disabled: true,
      until: failure.until && failure.until > retry ? failure.until : retry,
      reason: "provider Retry-After",
    };
  }

  async #failureDisabled(
    indexerId: string
  ): Promise<{ disabled: boolean; until: string | null; reason: string | null }> {
    const streak = await this.#failureStreak(indexerId);
    if (streak < 3) return { disabled: false, until: null, reason: null };
    const coolOffMs = streak >= 8 ? 3_600_000 : streak >= 5 ? 900_000 : 300_000;
    const lastFailure = await this.db
      .selectFrom("indexer_events")
      .select(["occurred_at", "error"])
      .where("indexer_id", "=", indexerId)
      .where("kind", "=", "search")
      .where("ok", "=", 0)
      .orderBy("occurred_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!lastFailure) return { disabled: false, until: null, reason: null };
    const until = new Date(new Date(lastFailure.occurred_at).getTime() + coolOffMs);
    if (until.getTime() <= Date.now()) {
      return { disabled: false, until: null, reason: null }; // cool-off elapsed → probe allowed
    }
    return {
      disabled: true,
      until: until.toISOString(),
      reason: `${streak} consecutive failures (last: ${lastFailure.error ?? "unknown"})`,
    };
  }

  async health(indexerId: string): Promise<IndexerHealth> {
    const since = new Date(Date.now() - 86_400_000).toISOString();
    const events = await this.db
      .selectFrom("indexer_events")
      .selectAll()
      .where("indexer_id", "=", indexerId)
      .where("occurred_at", ">=", since)
      .orderBy("occurred_at", "desc")
      .execute();

    const searches = events.filter((e) => e.kind === "search");
    const okSearches = searches.filter((e) => e.ok === 1);
    const failures = searches.filter((e) => e.ok === 0);
    const latencies = okSearches.map((e) => e.duration_ms).sort((a, b) => a - b);
    const pct = (p: number): number | null =>
      latencies.length > 0
        ? latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]!
        : null;

    const disabledState = await this.isTemporarilyDisabled(indexerId);
    const latestEver = await this.#providerEvidence()
      .select(["kind", "ok", "occurred_at", "status_code", "error"])
      .where("indexer_id", "=", indexerId)
      .where("kind", "in", ["search", "test"])
      .orderBy("occurred_at", "desc")
      .limit(1)
      .executeTakeFirst();
    const lastTest = await this.#providerEvidence()
      .select(["ok", "occurred_at"])
      .where("indexer_id", "=", indexerId)
      .where("kind", "=", "test")
      .orderBy("occurred_at", "desc")
      .limit(1)
      .executeTakeFirst();
    const lastFailureEver = await this.db
      .selectFrom("indexer_events")
      .select(["status_code", "error"])
      .where("indexer_id", "=", indexerId)
      .where("kind", "in", ["search", "test"])
      .where("ok", "=", 0)
      .orderBy("occurred_at", "desc")
      .limit(1)
      .executeTakeFirst();
    let state: IndexerState;
    if (!latestEver) state = "untested";
    else if (disabledState.disabled)
      state =
        disabledState.reason === "provider Retry-After" ||
        isRateLimit(lastFailureEver?.status_code ?? null, lastFailureEver?.error ?? null)
          ? "rate_limited"
          : "failed";
    else if (searches.length > 0 && failures.length > okSearches.length) state = "degraded";
    else if (latestEver.ok === 1) state = "healthy";
    else state = "degraded";
    return {
      indexerId,
      state,
      evidenceAt: latestEver?.occurred_at ?? null,
      lastTestAt: lastTest?.occurred_at ?? null,
      lastTestOk: lastTest ? lastTest.ok === 1 : null,
      searches24h: searches.length,
      results24h: okSearches.reduce((sum, e) => sum + (e.result_count ?? 0), 0),
      grabs24h: events.filter((e) => e.kind === "grab" && e.ok === 1).length,
      failures24h: failures.length,
      authFailures24h: failures.filter((e) => e.status_code === 401 || e.status_code === 403)
        .length,
      medianLatencyMs: pct(50),
      p95LatencyMs: pct(95),
      lastSuccessAt: okSearches[0]?.occurred_at ?? null,
      lastFailureAt: failures[0]?.occurred_at ?? null,
      lastError: failures[0]?.error ?? null,
      disabledUntil: disabledState.until,
      recentErrors: failures.slice(0, 5).map((e) => e.error ?? "unknown"),
    };
  }
}

export interface IndexerSummary {
  state: IndexerState;
  evidenceAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  disabledUntil: string | null;
  searches24h: number;
  failures24h: number;
  /** FE071: present while a failure streak keeps the indexer paused or awaiting its retest */
  pause?: IndexerPause | null;
}

/**
 * FE071: the visible side of the cool-off. After 3+ consecutive search failures the planner skips
 * the indexer (5m, 15m, 60m); when the window ends the scheduled indexers.retest job runs a
 * connection test (retests that fail back off 15m, then 60m). A passing retest does not end the
 * streak by itself: the next real search is the proof, exactly as before.
 */
export interface IndexerPause {
  streak: number;
  /** the planner skips the indexer until this time; null once the window has elapsed */
  pausedUntil: string | null;
  lastFailureAt: string;
  lastRetestAt: string | null;
  lastRetestOk: boolean | null;
  /** when the next automatic retest is due; null after a passing retest (the next search decides) */
  retestDueAt: string | null;
}

const RETEST_BACKOFF_MS = [900_000, 3_600_000] as const;

/** Pure: the pause state from an indexer's newest-first search/test events. */
export function indexerPause(
  events: readonly { kind: string; ok: number; occurred_at: string }[],
  now: number
): IndexerPause | null {
  let streak = 0;
  for (const event of events) {
    if (event.kind !== "search") continue;
    if (event.ok === 1) break;
    streak++;
  }
  if (streak < 3) return null;
  const lastFailure = events.find((event) => event.kind === "search" && event.ok === 0);
  if (!lastFailure) return null;
  const failedAt = Date.parse(lastFailure.occurred_at);
  const coolOffMs = streak >= 8 ? 3_600_000 : streak >= 5 ? 900_000 : 300_000;
  const until = failedAt + coolOffMs;
  const retests = events.filter(
    (event) => event.kind === "test" && event.occurred_at > lastFailure.occurred_at
  );
  const lastRetest = retests[0] ?? null;
  const failedRetests = retests.filter((event) => event.ok === 0).length;
  let retestDueAt: number | null;
  if (lastRetest?.ok === 1) retestDueAt = null;
  else if (lastRetest)
    retestDueAt =
      Date.parse(lastRetest.occurred_at) + RETEST_BACKOFF_MS[Math.min(failedRetests, 2) - 1]!;
  else retestDueAt = until;
  return {
    streak,
    pausedUntil: until > now ? new Date(until).toISOString() : null,
    lastFailureAt: lastFailure.occurred_at,
    lastRetestAt: lastRetest?.occurred_at ?? null,
    lastRetestOk: lastRetest ? lastRetest.ok === 1 : null,
    retestDueAt: retestDueAt === null ? null : new Date(retestDueAt).toISOString(),
  };
}

/** Cool-off window for a failure streak (5m at 3, 15m at 5, 60m at 8+), or null when not gated. */
function coolOff(streak: number, lastFailureAt: string | null): string | null {
  if (streak < 3 || !lastFailureAt) return null;
  const coolOffMs = streak >= 8 ? 3_600_000 : streak >= 5 ? 900_000 : 300_000;
  const until = new Date(lastFailureAt).getTime() + coolOffMs;
  return until > Date.now() ? new Date(until).toISOString() : null;
}

/** HTTP 429 or a message that names a rate limit is a rate limit, not a broken indexer. */
export function isRateLimit(statusCode: number | null, error: string | null): boolean {
  if (statusCode === 429) return true;
  return (
    !!error && /rate.?limit|too many requests|429|throttl|request limit|query limit/i.test(error)
  );
}

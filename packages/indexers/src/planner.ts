import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Db, IndexersTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { ReleaseDeduper, type ReleaseGroup } from "./dedupe.js";
import { IndexerAdmission, type AdmissionDecision } from "./policies.js";
import { Observatory } from "./observatory.js";
import { configuredIndexerRequestTimeout } from "./request-timeout.js";
import { indexerServesDomain } from "./domains.js";
import { indexerRetryUntil, recordIndexerRetryAfter } from "./rate-limit.js";
import {
  IndexerRequestError,
  type IndexerCapabilities,
  type IndexerClient,
  type IndexerQuery,
  type RawRelease,
} from "./types.js";

const CAPABILITY_PLANNING_TIMEOUT_MS = 8_000;

export interface SearchIntent {
  domain:
    "movie" | "series" | "anime" | "music" | "book" | "audiobook" | "comic" | "adult" | "other";
  granularity: "item" | "season" | "episode";
  title: string;
  aliases?: string[];
  /** Explicit bounded video search-title review; other callers retain the historical two aliases. */
  aliasQueryLimit?: number;
  year?: number;
  season?: number;
  episode?: number;
  /** Explicit provider-bound absolute order; never represented as an invented season. */
  absoluteEpisode?: number;
  ids?: { imdb?: string; tmdb?: string; tvdb?: string };
  categories?: number[];
  /** Comic issue identifier: handed to issue-aware sources only, never folded into the text. */
  issue?: string;
}

export interface PlannedQuery {
  indexerId: string;
  indexerName: string;
  /** primary query + generated fallbacks, strongest first; empty when skipped */
  queries: { query: IndexerQuery; strategy: "id" | "title" | "alias" }[];
  skipped: { reason: string; retryAt: string | null; code?: AdmissionDecision["code"] } | null;
}

export type SearchEvent =
  | { type: "planned"; plan: PlannedQuery[] }
  | { type: "results"; indexerId: string; newGroups: ReleaseGroup[]; updatedGroups: ReleaseGroup[] }
  | {
      type: "indexer-done";
      indexerId: string;
      resultCount: number;
      durationMs: number;
      strategy: string;
    }
  | { type: "indexer-failed"; indexerId: string; error: string; durationMs: number }
  | { type: "done"; groups: ReleaseGroup[]; attemptId: string; fromCache: boolean };

export interface FederatedSearchOptions {
  perIndexerDeadlineMs?: number;
  limitPerIndexer?: number;
  trigger?: "interactive" | "campaign" | "rss" | "auto";
  resourceRef?: string;
  /** Canonical representation slot for a scoped search attempt; omitted means item-wide/legacy. */
  representationSlot?: string | null;
  correlationId?: string;
  signal?: AbortSignal;
  onEvent?: (event: SearchEvent) => void;
  /** bypass the result cache (interactive re-search) */
  fresh?: boolean;
  /** Keep a searchable receipt even when other indexers were rate-limited. */
  retainForReview?: boolean;
}

export interface FederatedSearchResult {
  /** Positive proof of a fully successful physical federation; absent legacy adapter evidence is unknown. */
  searchComplete?: boolean;
  attemptId: string;
  groups: ReleaseGroup[];
  plan: PlannedQuery[];
  outcome: "completed" | "cancelled";
  fromCache: boolean;
  /** Successful provider data remains usable if local telemetry completion needs repair. */
  telemetryFailures?: number;
  /** At least one indexer could not run because of a current local quota/pacing gate. */
  budgetRetryAt?: string;
  budgetBlocked?: true;
}

/**
 * The indexed-release source contract (master TODO 199): what acquisition needs from release search
 * — a federated search for an intent across indexers, and a prepared client per indexer (RSS sync,
 * health). SearchPlanner is the built-in implementation; acquisition depends on this contract only.
 */
export interface IndexedReleaseSource {
  search(
    intent: SearchIntent,
    indexers: IndexersTable[],
    options?: FederatedSearchOptions
  ): Promise<FederatedSearchResult>;
  clientFor(indexer: IndexersTable): IndexerClient;
}

interface CacheEntry {
  searchComplete: boolean;
  groups: ReleaseGroup[];
  plan: PlannedQuery[];
  attemptId: string;
  expiresAt: number;
  budgetRetryAt?: string;
  budgetBlocked?: true;
}

/**
 * Federated Search Query Planner + executor. Capability-aware ID-first planning, per-indexer
 * fallback chains, budget/health admission with recorded skip reasons, bounded per-indexer
 * deadlines, streaming partial results via onEvent, canonical dedupe with provenance, versioned
 * result cache, and a durable attempt ledger. One slow indexer never blocks the others' results
 * — proven by test.
 */
export class SearchPlanner implements IndexedReleaseSource {
  readonly #admission: IndexerAdmission;
  readonly #observatory: Observatory;
  readonly #capsCache = new Map<string, { caps: IndexerCapabilities; expiresAt: number }>();
  readonly #resultCache = new Map<string, CacheEntry>();

  constructor(
    private readonly db: Db,
    private readonly clientFactory: (indexer: IndexersTable) => IndexerClient,
    private readonly options: {
      capsTtlMs?: number;
      cacheTtlMs?: number;
      /** Bound untrusted interactive search dimensions (title/representation) in process memory. */
      maxResultCacheEntries?: number;
    } = {}
  ) {
    this.#admission = new IndexerAdmission(this.db);
    this.#observatory = new Observatory(this.db);
  }

  /** Resolves the prepared client for an indexer (RSS sync and health checks reuse it). */
  clientFor(indexer: IndexersTable): IndexerClient {
    return this.clientFactory(indexer);
  }

  get observatory(): Observatory {
    return this.#observatory;
  }

  async #caps(indexer: IndexersTable, client: IndexerClient, signal: AbortSignal): Promise<IndexerCapabilities> {
    const key = `${indexer.id}:${indexer.url}`;
    const cached = this.#capsCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.caps;
    const caps = await client.fetchCapabilities(signal);
    signal.throwIfAborted();
    this.#capsCache.set(key, {
      caps,
      expiresAt: Date.now() + (this.options.capsTtlMs ?? 3_600_000),
    });
    return caps;
  }

  /** Builds the per-indexer query plan: strongest supported query first, generated fallbacks after. */
  buildQueries(intent: SearchIntent, caps: IndexerCapabilities): PlannedQuery["queries"] {
    const queries: PlannedQuery["queries"] = [];
    if (intent.absoluteEpisode !== undefined) {
      if (intent.domain !== "series" && intent.domain !== "anime") return queries;
      if (!Number.isSafeInteger(intent.absoluteEpisode) || intent.absoluteEpisode <= 0 || intent.absoluteEpisode > 99999 || intent.season !== undefined || intent.episode !== undefined) return queries;
    }
    const categories = intent.categories;
    const withCats = (q: IndexerQuery): IndexerQuery =>
      categories?.length ? { ...q, categories } : q;

    const tv = intent.domain === "series" || intent.domain === "anime";
    const movie = intent.domain === "movie";

    // 1. exact external-ID query on the strongest capability-supported ID
    if (movie && caps.movieSearch.available && intent.ids) {
      if (intent.ids.imdb && caps.movieSearch.params.includes("imdbid")) {
        queries.push({
          query: withCats({ mode: "movie", imdbid: intent.ids.imdb }),
          strategy: "id",
        });
      } else if (intent.ids.tmdb && caps.movieSearch.params.includes("tmdbid")) {
        queries.push({
          query: withCats({ mode: "movie", tmdbid: intent.ids.tmdb }),
          strategy: "id",
        });
      }
    }
    if (tv && caps.tvSearch.available && intent.ids && intent.absoluteEpisode === undefined) {
      const seasonEp: Partial<IndexerQuery> = {};
      if (intent.season != null && caps.tvSearch.params.includes("season"))
        seasonEp.season = intent.season;
      if (intent.episode != null && caps.tvSearch.params.includes("ep"))
        seasonEp.ep = intent.episode;
      if (intent.ids.tvdb && caps.tvSearch.params.includes("tvdbid")) {
        queries.push({
          query: withCats({ mode: "tvsearch", tvdbid: intent.ids.tvdb, ...seasonEp }),
          strategy: "id",
        });
      } else if (intent.ids.imdb && caps.tvSearch.params.includes("imdbid")) {
        queries.push({
          query: withCats({ mode: "tvsearch", imdbid: intent.ids.imdb, ...seasonEp }),
          strategy: "id",
        });
      }
    }

    // A provider can offer a dedicated mode without accepting free text in it.
    // Keep ID-only lookups above, but never invent generic search support.
    const supportsText = (mode: IndexerCapabilities["search"]) =>
      mode.available && mode.params.includes("q");
    const titleMode =
      movie && supportsText(caps.movieSearch) ? "movie" :
      tv && supportsText(caps.tvSearch) ? "tvsearch" :
      intent.domain === "music" && supportsText(caps.musicSearch) ? "music" :
      (intent.domain === "book" || intent.domain === "audiobook") && supportsText(caps.bookSearch) ? "book" :
      supportsText(caps.search) ? "search" : null;

    // 2. canonical title query in the best available mode
    const titleQuery = (title: string): IndexerQuery => {
      if (titleMode === "music" || titleMode === "book") return withCats({ mode: titleMode, q: title });
      if (tv && intent.absoluteEpisode !== undefined) {
        const q = `${title} ${String(intent.absoluteEpisode).padStart(3, "0")}`;
        return withCats({ mode: titleMode === "tvsearch" ? "tvsearch" : "search", q });
      }
      if (titleMode === "movie") {
        return withCats({ mode: "movie", q: intent.year ? `${title} ${intent.year}` : title });
      }
      if (titleMode === "tvsearch") {
        const q: IndexerQuery = { mode: "tvsearch", q: title };
        // Keep both coordinates together. A season-only search can bury the requested
        // episode outside the first page, and an episode alone can hit every season.
        if (intent.season != null && (!caps.tvSearch.params.includes("season") ||
            (intent.episode != null && !caps.tvSearch.params.includes("ep")))) {
          q.q = `${title} ${sxxExx(intent.season, intent.episode)}`;
        } else {
          if (intent.season != null) q.season = intent.season;
          if (intent.episode != null && caps.tvSearch.params.includes("ep")) q.ep = intent.episode;
        }
        return withCats(q);
      }
      // generic search fallback
      let q = title;
      if (movie && intent.year) q = `${title} ${intent.year}`;
      if (tv && intent.season != null) q = `${title} ${sxxExx(intent.season, intent.episode)}`;
      const issue = intent.domain === "comic" ? intent.issue?.trim() : undefined;
      return withCats({ mode: "search", q, ...(issue ? { issue } : {}) });
    };

    if (titleMode) {
      queries.push({ query: titleQuery(intent.title), strategy: "title" });
      const aliasLimit =
        intent.aliasQueryLimit === undefined || !Number.isFinite(intent.aliasQueryLimit)
          ? 2
          : Math.max(0, Math.min(20, Math.floor(intent.aliasQueryLimit)));
      const normalizeAlias = (value: string) => value.normalize("NFC").trim().replace(/\s+/gu, " ");
      const aliasSeen = new Set([normalizeAlias(intent.title).toLowerCase()]);
      for (const rawAlias of (intent.aliases ?? []).slice(0, aliasLimit)) {
        if (typeof rawAlias !== "string") continue;
        const alias = normalizeAlias(rawAlias),
          folded = alias.toLowerCase();
        if (!alias || alias.length > 200 || aliasSeen.has(folded)) continue;
        aliasSeen.add(folded);
        queries.push({ query: titleQuery(alias), strategy: "alias" });
      }
    }

    // deduplicate identical generated queries (an ID-less indexer may collapse to one)
    const seen = new Set<string>();
    return queries.filter(({ query }) => {
      const key = JSON.stringify(query);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async plan(intent: SearchIntent, indexers: IndexersTable[], signal?: AbortSignal): Promise<PlannedQuery[]> {
    const deadline = AbortSignal.timeout(CAPABILITY_PLANNING_TIMEOUT_MS);
    const capsSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    return Promise.all(indexers.map(async (indexer): Promise<PlannedQuery> => {
      const source = { indexerId: indexer.id, indexerName: indexer.name };
      const skip = (skipped: NonNullable<PlannedQuery["skipped"]>): PlannedQuery => ({ ...source, queries: [], skipped });
      if (indexer.enabled !== 1) return skip({ reason: "disabled", retryAt: null });
      if (signal?.aborted) return skip({ reason: "search cancelled", retryAt: null });
      const health = await this.#observatory.isTemporarilyDisabled(indexer.id);
      if (health.disabled) {
        return skip({
          reason: `temporarily disabled: ${health.reason}`,
          retryAt: health.until,
          ...(health.reason === "provider Retry-After" ? { code: "rate_limited" } : {}),
        });
      }
      const admission = await this.#admission.admitSearch(indexer);
      if (!admission.admitted) {
        return skip({
          reason: admission.reason ?? "budget",
          retryAt: admission.retryAt,
          ...(admission.code ? { code: admission.code } : {}),
        });
      }

      let caps: IndexerCapabilities;
      try {
        capsSignal.throwIfAborted();
        caps = await this.#caps(indexer, this.clientFactory(indexer), capsSignal);
      } catch (err) {
        if (signal?.aborted) return skip({ reason: "search cancelled", retryAt: null });
        if (err instanceof IndexerRequestError && err.detail.kind === "rate_limited") {
          await recordIndexerRetryAfter(this.db, indexer.id, err.detail.retryAfterSeconds);
          return skip({
            reason: "capabilities rate-limited by provider",
            retryAt: await indexerRetryUntil(this.db, indexer.id),
            code: "rate_limited",
          });
        }
        return skip({ reason: `capabilities unavailable: ${(err as Error).message}`, retryAt: null });
      }
      const queries = this.buildQueries(intent, caps);
      return {
        ...source,
        queries,
        skipped:
          queries.length === 0
            ? { reason: "no supported query for this intent", retryAt: null }
            : null,
      };
    }));
  }

  async search(
    intent: SearchIntent,
    indexers: IndexersTable[],
    options: FederatedSearchOptions = {}
  ): Promise<FederatedSearchResult> {
    const startedAt = Date.now();
    // ST045: an indexer switched off for this domain is never asked, whichever caller built the list.
    indexers = indexers.filter((indexer) => indexerServesDomain(indexer, intent.domain));
    // A cached interactive result is also an audit decision: a result for the HD persona must
    // never stand in for an otherwise identical UHD request (or vice versa).
    const reviewResource = options.retainForReview ? options.resourceRef : undefined;
    const cacheKey = this.#cacheKey(intent, indexers, options.representationSlot, reviewResource);
    if (options.fresh && reviewResource) this.#resultCache.delete(cacheKey);
    if (!options.fresh) {
      const cached = this.#resultCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        options.onEvent?.({
          type: "done",
          groups: cached.groups,
          attemptId: cached.attemptId,
          fromCache: true,
        });
        return {
          attemptId: cached.attemptId,
          groups: cached.groups,
          plan: cached.plan,
          outcome: "completed",
          fromCache: true,
          searchComplete: cached.searchComplete,
          ...(cached.budgetRetryAt ? { budgetRetryAt: cached.budgetRetryAt } : {}),
          ...(cached.budgetBlocked ? { budgetBlocked: true } : {}),
        };
      }
      if (cached) this.#resultCache.delete(cacheKey);
    }

    const plan = options.signal?.aborted ? [] : await this.plan(intent, indexers, options.signal);
    const budgetRetries = plan.flatMap((item) =>
      item.skipped?.code && item.skipped.retryAt ? [item.skipped.retryAt] : []
    );
    let budgetBlocked = plan.some((item) => Boolean(item.skipped?.code));
    options.onEvent?.({ type: "planned", plan });

    const deduper = new ReleaseDeduper();
    let totalResults = 0;
    let cancelled = false;
    let telemetryFailures = 0;
    let requestFailed = false;
    const dispatchedIndexers = new Set<string>();

    const tasks = plan
      .filter((p) => !p.skipped)
      .map(async (planned) => {
        if (options.signal?.aborted) {
          cancelled = true;
          return;
        }
        const indexer = indexers.find((i) => i.id === planned.indexerId)!;
        const client = this.clientFactory(indexer);
        const deadline =
          options.perIndexerDeadlineMs ??
          configuredIndexerRequestTimeout(indexer.settings) ??
          20_000;
        const controller = new AbortController();
        const timer = setTimeout(
          () => controller.abort(new Error("indexer deadline exceeded")),
          deadline
        );
        const onOuterAbort = (): void => {
          cancelled = true;
          controller.abort(new Error("search cancelled"));
        };
        options.signal?.addEventListener("abort", onOuterAbort, { once: true });
        const t0 = Date.now();

        try {
          let results: RawRelease[] = [];
          let usedStrategy = "none";
          for (const { query, strategy } of planned.queries) {
            if (controller.signal.aborted || options.signal?.aborted)
              throw new Error("search cancelled");
            let reservation = await this.#admission.reserve("search", indexer.id);
            while (
              !reservation.admitted &&
              reservation.reason?.startsWith("request delay:") &&
              reservation.retryAt
            ) {
              const waitMs = Math.max(1, Date.parse(reservation.retryAt) - Date.now());
              if (!Number.isFinite(waitMs) || waitMs >= deadline - (Date.now() - t0)) break;
              await pause(waitMs, undefined, { signal: controller.signal });
              reservation = await this.#admission.reserve("search", indexer.id);
            }
            if (!reservation.admitted || !reservation.reservationId) {
              budgetBlocked = true;
              if (reservation.retryAt) budgetRetries.push(reservation.retryAt);
              break; // quota/pacing is a deferred request, never a failed provider call
            }
            const callStarted = Date.now();
            let attempt: RawRelease[];
            try {
              dispatchedIndexers.add(indexer.id);
              attempt = await client.search(
                options.limitPerIndexer ? { ...query, limit: options.limitPerIndexer } : query,
                controller.signal
              );
            } catch (error) {
              const detail = error instanceof IndexerRequestError ? error.detail : null;
              await this.#observatory
                .completeReservation(indexer.id, reservation.reservationId, "search", {
                  ok: false,
                  durationMs: Date.now() - callStarted,
                  ...(options.signal?.aborted ? { cancelled: true } : {}),
                  ...(detail?.retryAfterSeconds !== undefined
                    ? { retryAfterSeconds: detail.retryAfterSeconds }
                    : {}),
                  ...(detail?.statusCode !== undefined ? { statusCode: detail.statusCode } : {}),
                  error: error instanceof Error ? error.message : "indexer request failed",
                })
                .catch(() => {
                  telemetryFailures++;
                });
              throw error;
            }
            // The durable reservation still consumes quota if telemetry completion fails. Do not
            // discard valid releases or relabel a successful provider call as a provider failure.
            await this.#observatory
              .completeReservation(indexer.id, reservation.reservationId, "search", {
                ok: true,
                durationMs: Date.now() - callStarted,
                resultCount: attempt.length,
              })
              .catch(() => {
                telemetryFailures++;
              });
            usedStrategy = strategy;
            if (attempt.length > 0) {
              results = attempt;
              break; // strongest query that yields results wins; fallbacks only on empty
            }
          }
          const durationMs = Date.now() - t0;

          const newGroups: ReleaseGroup[] = [];
          const updatedGroups: ReleaseGroup[] = [];
          for (const release of results) {
            // The configured API family is authoritative even for custom client adapters.
            // RSS/definition releases retain only their explicit declaration (or unknown).
            const normalized =
              indexer.protocol === "torznab"
                ? { ...release, protocol: "torrent" as const }
                : indexer.protocol === "newznab"
                  ? { ...release, protocol: "usenet" as const }
                  : indexer.protocol === "getcomics"
                    ? { ...release, protocol: "direct" as const }
                    : release;
            const { group, isNewGroup } = deduper.add(normalized);
            (isNewGroup ? newGroups : updatedGroups).push(group);
          }
          totalResults += results.length;
          options.onEvent?.({
            type: "results",
            indexerId: planned.indexerId,
            newGroups,
            updatedGroups,
          });
          options.onEvent?.({
            type: "indexer-done",
            indexerId: planned.indexerId,
            resultCount: results.length,
            durationMs,
            strategy: usedStrategy,
          });
        } catch (err) {
          if (options.signal?.aborted) {
            cancelled = true;
            return;
          }
          requestFailed = true;
          const durationMs = Date.now() - t0;
          options.onEvent?.({
            type: "indexer-failed",
            indexerId: planned.indexerId,
            error: (err as Error).message,
            durationMs,
          });
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onOuterAbort);
        }
      });

    await Promise.allSettled(tasks);

    const groups = deduper.groups();
    const attemptId = randomUUID();
    const outcome: "completed" | "cancelled" =
      cancelled || options.signal?.aborted ? "cancelled" : "completed";
    await this.db
      .insertInto("search_attempts")
      .values({
        id: attemptId,
        intent: JSON.stringify(intent),
        intent_hash: this.#intentHash(intent),
        trigger: options.trigger ?? "interactive",
        resource_ref: options.resourceRef ?? null,
        representation_slot: options.representationSlot ?? null,
        plan: JSON.stringify(plan),
        dispatched_count: dispatchedIndexers.size,
        skipped_count: plan.length - dispatchedIndexers.size,
        result_count: totalResults,
        group_count: groups.length,
        duration_ms: Date.now() - startedAt,
        outcome,
        started_at: nowIso(),
        correlation_id: options.correlationId ?? randomUUID(),
      })
      .execute();

    const searchComplete =
      outcome === "completed" &&
      !requestFailed &&
      !budgetBlocked &&
      dispatchedIndexers.size > 0 &&
      dispatchedIndexers.size === plan.length &&
      plan.every((item) => !item.skipped);
    const earliest = budgetRetries.filter((at) => Number.isFinite(Date.parse(at))).sort()[0];
    const budgetRetryAt = earliest
      ? new Date(Math.max(Date.now() + 1, Date.parse(earliest))).toISOString()
      : undefined;
    if (outcome === "completed" && (!budgetBlocked || (reviewResource && groups.length > 0))) {
      this.#cacheResult(cacheKey, {
        groups,
        plan,
        attemptId,
        searchComplete,
        expiresAt: Date.now() + (this.options.cacheTtlMs ?? 600_000),
        ...(budgetRetryAt ? { budgetRetryAt } : {}),
        ...(budgetBlocked ? { budgetBlocked: true } : {}),
      });
    }
    options.onEvent?.({ type: "done", groups, attemptId, fromCache: false });
    return {
      attemptId,
      groups,
      plan,
      outcome,
      fromCache: false,
      searchComplete,
      ...(telemetryFailures ? { telemetryFailures } : {}),
      ...(budgetRetryAt ? { budgetRetryAt } : {}),
      ...(budgetBlocked ? { budgetBlocked: true } : {}),
    };
  }

  reviewedAttempt(
    intent: SearchIntent,
    indexers: IndexersTable[],
    resourceRef: string,
    representationSlot: string | null,
    expectedAttemptId: string
  ): Pick<FederatedSearchResult, "groups" | "attemptId"> | null {
    const applicable = indexers.filter((indexer) => indexerServesDomain(indexer, intent.domain));
    const key = this.#cacheKey(intent, applicable, representationSlot, resourceRef);
    const entry = this.#resultCache.get(key);
    if (!entry || entry.expiresAt <= Date.now() || entry.attemptId !== expectedAttemptId) return null;
    return { groups: entry.groups, attemptId: entry.attemptId };
  }

  #intentHash(intent: SearchIntent): string {
    return createHash("sha256").update(JSON.stringify(intent)).digest("hex").slice(0, 16);
  }

  /** cache key = intent + representation scope + configuration version of every indexer involved */
  #cacheKey(
    intent: SearchIntent,
    indexers: IndexersTable[],
    representationSlot: string | null | undefined,
    reviewResource?: string
  ): string {
    const configVersion = indexers
      .map((i) => `${i.id}:${i.updated_at}`)
      .sort()
      .join("|");
    return createHash("sha256")
      .update(JSON.stringify(intent))
      .update("\u0000")
      .update(representationSlot ?? "")
      .update("\u0000")
      .update(configVersion)
      .update("\u0000")
      .update(reviewResource ?? "")
      .digest("hex");
  }

  #cacheResult(cacheKey: string, entry: CacheEntry): void {
    const now = Date.now();
    for (const [key, cached] of this.#resultCache) {
      if (cached.expiresAt <= now) this.#resultCache.delete(key);
    }
    const limit = Math.max(1, Math.floor(this.options.maxResultCacheEntries ?? 256));
    if (!this.#resultCache.has(cacheKey)) {
      while (this.#resultCache.size >= limit) {
        const oldest = this.#resultCache.keys().next().value;
        if (oldest === undefined) break;
        this.#resultCache.delete(oldest);
      }
    }
    // A fresh result for an existing key becomes the most-recent cache entry.
    this.#resultCache.delete(cacheKey);
    this.#resultCache.set(cacheKey, entry);
  }
}

function sxxExx(season: number, episode?: number | undefined): string {
  const s = `S${String(season).padStart(2, "0")}`;
  return episode != null ? `${s}E${String(episode).padStart(2, "0")}` : s;
}

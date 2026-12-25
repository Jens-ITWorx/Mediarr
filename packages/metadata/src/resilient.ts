import { createHash } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso, recordConnectionCheck } from "@mediarr/database";
import { CircuitOpenError as HttpCircuitOpenError, sanitizeForEgress } from "@mediarr/networking";
import type { MetadataProvider, ProviderFieldValues, RequestPriority } from "./orchestrator.js";
import {
  CredentialMissingError,
  CredentialRejectedError,
  MetadataNoMatchError,
  ProviderQueueFullError,
  type ProviderGovernor,
} from "./governance.js";

/**
 * Resilient metadata provider execution (M24 — the canonical contract). Wraps ANY
 * MetadataProvider with: per-attempt timeout, bounded retry with backoff, a per-provider circuit
 * breaker, durable response caching, and health telemetry. The invariant the owner requires:
 * a provider outage NEVER corrupts a Mediarr identity — on failure the wrapper serves the last
 * cached response when available, else reports the failure (the orchestrator then leaves
 * existing fields untouched). Every future adapter (TMDB, MusicBrainz, ComicVine, ...) inherits
 * resilience by being wrapped here rather than reimplementing it.
 */

export interface ResilienceOptions {
  timeoutMs?: number;
  retries?: number;
  breakerThreshold?: number;
  breakerCooldownMs?: number;
  /**
   * How long a refused key keeps the circuit open. A refused key does not recover on its own, so
   * retrying it every minute only fills the health history; saving new credentials closes it early.
   */
  credentialRejectedCooldownMs?: number;
  /** cache TTL for successful responses */
  cacheTtlMs?: number;
  /** serve cached data past its TTL when the provider is failing (stale-if-error) */
  staleWhileError?: boolean;
  /** stale-while-revalidate window past TTL: serve stale immediately + refresh in background */
  staleWhileRevalidateMs?: number;
  /** governor for rate/priority control; when set, live fetches are scheduled through it */
  governor?: ProviderGovernor;
}

const DEFAULTS = {
  timeoutMs: 15_000,
  retries: 2,
  breakerThreshold: 5,
  breakerCooldownMs: 60_000,
  credentialRejectedCooldownMs: 6 * 60 * 60 * 1000,
  cacheTtlMs: 24 * 60 * 60 * 1000,
  staleWhileError: true,
  staleWhileRevalidateMs: 6 * 60 * 60 * 1000,
};

/** Matches the message of CredentialRejectedError as stored in metadata_provider_health.last_error. */
export const CREDENTIAL_REJECTED_RE = /rejected the configured credential/;

export class ProviderHealthStore {
  constructor(private readonly db: Db) {}

  async list(): Promise<
    {
      provider: string;
      okCount: number;
      failCount: number;
      consecutiveFailures: number;
      lastOkAt: string | null;
      lastFailAt: string | null;
      lastError: string | null;
      lastLatencyMs: number | null;
      breakerOpen: boolean;
    }[]
  > {
    const rows = await this.db
      .selectFrom("metadata_provider_health")
      .selectAll()
      .orderBy("provider")
      .execute();
    const now = Date.now();
    return rows.map((r) => ({
      provider: r.provider,
      okCount: r.ok_count,
      failCount: r.fail_count,
      consecutiveFailures: r.consecutive_failures,
      lastOkAt: r.last_ok_at,
      lastFailAt: r.last_fail_at,
      // Historical rows may predate write-time sanitization. Keep the store boundary safe so every
      // caller (including the direct health endpoint) receives redacted error telemetry.
      lastError: sanitizeForEgress(r.last_error).value,
      lastLatencyMs: r.last_latency_ms,
      breakerOpen: r.breaker_open_until != null && new Date(r.breaker_open_until).getTime() > now,
    }));
  }

  async breakerOpenUntil(provider: string): Promise<number | null> {
    return (await this.breakerState(provider)).openUntil;
  }

  /** The open circuit and whether its recorded cause is a refused credential (survives restarts). */
  async breakerState(provider: string): Promise<{ openUntil: number | null; credentialRejected: boolean }> {
    const row = await this.db
      .selectFrom("metadata_provider_health")
      .select(["breaker_open_until", "last_error"])
      .where("provider", "=", provider)
      .executeTakeFirst();
    return {
      openUntil: row?.breaker_open_until ? new Date(row.breaker_open_until).getTime() : null,
      credentialRejected: CREDENTIAL_REJECTED_RE.test(row?.last_error ?? ""),
    };
  }

  /** New credentials were saved or removed: let the next request try them at once. */
  async resetBreaker(provider: string): Promise<void> {
    await this.db
      .updateTable("metadata_provider_health")
      .set({ breaker_open_until: null, updated_at: nowIso() })
      .where("provider", "=", provider)
      .execute();
  }

  async recordSuccess(provider: string, latencyMs: number): Promise<void> {
    const now = nowIso();
    await recordConnectionCheck(this.db, "metadata", provider, true);
    const existing = await this.db
      .selectFrom("metadata_provider_health")
      .selectAll()
      .where("provider", "=", provider)
      .executeTakeFirst();
    if (existing) {
      await this.db
        .updateTable("metadata_provider_health")
        .set({
          ok_count: existing.ok_count + 1,
          consecutive_failures: 0,
          last_ok_at: now,
          last_latency_ms: latencyMs,
          breaker_open_until: null,
          updated_at: now,
        })
        .where("provider", "=", provider)
        .execute();
    } else {
      await this.db
        .insertInto("metadata_provider_health")
        .values({
          provider,
          ok_count: 1,
          fail_count: 0,
          consecutive_failures: 0,
          last_ok_at: now,
          last_fail_at: null,
          last_error: null,
          last_latency_ms: latencyMs,
          breaker_open_until: null,
          updated_at: now,
        })
        .execute();
    }
  }

  async recordFailure(
    provider: string,
    error: string,
    breakerThreshold: number,
    cooldownMs: number
  ): Promise<void> {
    const now = nowIso();
    await recordConnectionCheck(this.db, "metadata", provider, false);
    // Provider errors are untrusted egress. Sanitize before persistence so health history, support
    // surfaces and later browser reads never rely on every downstream consumer remembering to
    // redact credentials independently.
    const safeError = sanitizeForEgress(error).value.slice(0, 500);
    const existing = await this.db
      .selectFrom("metadata_provider_health")
      .selectAll()
      .where("provider", "=", provider)
      .executeTakeFirst();
    const consecutive = (existing?.consecutive_failures ?? 0) + 1;
    const breakerOpenUntil =
      consecutive >= breakerThreshold
        ? new Date(Date.now() + cooldownMs).toISOString()
        : (existing?.breaker_open_until ?? null);
    if (existing) {
      await this.db
        .updateTable("metadata_provider_health")
        .set({
          fail_count: existing.fail_count + 1,
          consecutive_failures: consecutive,
          last_fail_at: now,
          last_error: safeError,
          breaker_open_until: breakerOpenUntil,
          updated_at: now,
        })
        .where("provider", "=", provider)
        .execute();
    } else {
      await this.db
        .insertInto("metadata_provider_health")
        .values({
          provider,
          ok_count: 0,
          fail_count: 1,
          consecutive_failures: consecutive,
          last_ok_at: null,
          last_fail_at: now,
          last_error: safeError,
          last_latency_ms: null,
          breaker_open_until: breakerOpenUntil,
          updated_at: now,
        })
        .execute();
    }
  }
}

export class MetadataCache {
  constructor(private readonly db: Db) {}

  static key(
    provider: string,
    domain: string,
    lookup: { aliasValue?: string; tvdbId?: string; title?: string; year?: number }
  ): string {
    const basis = `${provider}|${domain}|${lookup.aliasValue ?? ""}|${(lookup.title ?? "").toLowerCase()}|${lookup.year ?? ""}${lookup.tvdbId ? `|tvdb:${lookup.tvdbId}` : ""}`;
    return createHash("sha256").update(basis).digest("hex");
  }

  async get(
    key: string
  ): Promise<{ payload: ProviderFieldValues; fresh: boolean; expiresAt: number } | null> {
    const row = await this.db
      .selectFrom("metadata_cache")
      .selectAll()
      .where("cache_key", "=", key)
      .executeTakeFirst();
    if (!row) return null;
    const expiresAt = new Date(row.expires_at).getTime();
    return {
      payload: JSON.parse(row.payload) as ProviderFieldValues,
      fresh: expiresAt > Date.now(),
      expiresAt,
    };
  }

  async put(
    key: string,
    provider: string,
    domain: string,
    payload: ProviderFieldValues,
    ttlMs: number
  ): Promise<void> {
    const now = Date.now();
    const values = {
      cache_key: key,
      provider,
      domain,
      payload: JSON.stringify(payload),
      fetched_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttlMs).toISOString(),
    };
    await this.db
      .insertInto("metadata_cache")
      .values(values)
      .onConflict((oc) =>
        oc.column("cache_key").doUpdateSet({
          payload: values.payload,
          fetched_at: values.fetched_at,
          expires_at: values.expires_at,
        })
      )
      .execute();
  }
}

export class CircuitOpenError extends Error {
  constructor(provider: string) {
    super(`metadata provider "${provider}" circuit open`);
    this.name = "CircuitOpenError";
  }
}

/** Wraps a provider with timeout + retry + breaker + durable cache + health telemetry. */
export function makeResilient(
  provider: MetadataProvider,
  db: Db,
  options: ResilienceOptions = {}
): MetadataProvider {
  const opts = { ...DEFAULTS, ...options };
  const health = new ProviderHealthStore(db);
  const cache = new MetadataCache(db);

  const withTimeout = async <T>(
    run: (signal: AbortSignal) => Promise<T>,
    ms: number,
    callerSignal?: AbortSignal
  ): Promise<T> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<T>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`timeout after ${ms}ms`);
        controller.abort(error);
        reject(error);
      }, ms);
    });
    try {
      const signal = callerSignal
        ? AbortSignal.any([controller.signal, callerSignal])
        : controller.signal;
      if (signal.aborted) throw signal.reason ?? new Error("metadata request cancelled");
      // Race the signal as well as passing it downstream: a non-compliant provider that ignores
      // AbortSignal must not keep the governed operation or health accounting alive.
      return await raceCaller(Promise.race([run(signal), timeout]), signal);
    } finally {
      clearTimeout(timer!);
    }
  };

  interface InFlightEntry {
    promise: Promise<ProviderFieldValues>;
    controller: AbortController;
    subscribers: number;
  }
  const inFlight = new Map<string, InFlightEntry>();
  // The provider's last answer was "this key is refused". The refusals open both circuits (this
  // breaker and the HTTP client's own), so while one cools down the cause is still the key, not an
  // outage. Any other answer from the provider clears it.
  let credentialRejected = false;

  // one live attempt sequence (retry loop), optionally scheduled through the governor at the
  // caller's priority so interactive lookups preempt background enrichment.
  const runLive = async (
    lookup: Parameters<MetadataProvider["fetch"]>[0],
    priority: RequestPriority,
    signal?: AbortSignal
  ): Promise<ProviderFieldValues> => {
    const exec = async (): Promise<ProviderFieldValues> => {
      const started = Date.now();
      const result = await withTimeout(
        (signal) => provider.fetch(lookup, { priority, signal }),
        opts.timeoutMs,
        signal
      ).catch((err: unknown) => {
        // Cache negative catalog lookups through the same bounded TTL as other valid responses.
        // They never retry, open the circuit, or erase existing identity fields.
        if (err instanceof MetadataNoMatchError) return { fields: {}, noMatch: true };
        throw err;
      });
      credentialRejected = false;
      await health.recordSuccess(provider.key, Date.now() - started);
      return result;
    };
    let lastError: unknown;
    for (let attempt = 0; attempt <= opts.retries; attempt++) {
      try {
        return opts.governor
          ? await opts.governor.schedule(provider.key, priority, exec, signal)
          : await exec();
      } catch (err) {
        lastError = err;
        if (err instanceof ProviderQueueFullError || signal?.aborted) throw err;
        // The HTTP client's own per-origin circuit is open: retrying inside its cooldown cannot help.
        if (err instanceof HttpCircuitOpenError) break;
        // A refused key stays refused: report it once instead of hammering the login endpoint.
        if (err instanceof CredentialRejectedError) break;
        if (attempt < opts.retries)
          await abortableDelay(200 * 2 ** attempt + Math.random() * 100, signal);
      }
    }
    if (lastError instanceof HttpCircuitOpenError && credentialRejected)
      throw new CredentialRejectedError(provider.key);
    const finalError = lastError instanceof Error ? lastError : new Error(String(lastError));
    if (finalError instanceof CredentialRejectedError) credentialRejected = true;
    else if (
      !(finalError instanceof HttpCircuitOpenError) &&
      !(finalError instanceof ProviderQueueFullError) &&
      !signal?.aborted
    )
      credentialRejected = false;
    if (
      !(finalError instanceof CredentialMissingError) &&
      !(finalError instanceof ProviderQueueFullError) &&
      // An open transport circuit only repeats earlier failures. Recording it would replace the
      // real cause (an invalid key, HTTP 429) with "Circuit open" and inflate the failure count.
      !(finalError instanceof HttpCircuitOpenError) &&
      !signal?.aborted
    ) {
      const rejected = finalError instanceof CredentialRejectedError;
      await health.recordFailure(
        provider.key,
        finalError.message,
        rejected ? 1 : opts.breakerThreshold,
        rejected ? opts.credentialRejectedCooldownMs : opts.breakerCooldownMs
      );
    }
    throw finalError;
  };

  const singleFlight = (
    cacheKey: string,
    lookup: Parameters<MetadataProvider["fetch"]>[0],
    priority: RequestPriority,
    subscriberSignal?: AbortSignal
  ): Promise<ProviderFieldValues> => {
    let entry = inFlight.get(cacheKey);
    if (!entry) {
      const controller = new AbortController();
      entry = {
        controller,
        subscribers: 0,
        promise: runLive(lookup, priority, controller.signal).finally(() =>
          inFlight.delete(cacheKey)
        ),
      };
      inFlight.set(cacheKey, entry);
    }
    entry.subscribers++;
    const subscribed = entry;
    return raceCaller(entry.promise, subscriberSignal).finally(() => {
      subscribed.subscribers--;
      if (subscribed.subscribers === 0 && inFlight.get(cacheKey) === subscribed) {
        subscribed.controller.abort(new Error("metadata request has no active subscribers"));
      }
    });
  };

  return {
    key: provider.key,
    domains: provider.domains,
    async fetch(lookup, callOpts) {
      const priority: RequestPriority = callOpts?.priority ?? "background";
      if (callOpts?.signal?.aborted) {
        throw callOpts.signal.reason ?? new Error("metadata request cancelled");
      }
      const cacheKey = MetadataCache.key(provider.key, lookup.domain, lookup);

      // circuit open → don't hammer a failing provider; serve cache if we have it
      const breaker = await health.breakerState(provider.key);
      const openUntil = breaker.openUntil;
      if (openUntil && openUntil > Date.now()) {
        const unavailable = () =>
          credentialRejected || breaker.credentialRejected
            ? new CredentialRejectedError(provider.key)
            : new CircuitOpenError(provider.key);
        if (callOpts?.fresh) throw unavailable();
        const cached = await cache.get(cacheKey);
        if (cached) return cached.payload;
        throw unavailable();
      }

      // Reviewed fetches never hydrate or return old cache evidence, including outage fallbacks.
      const cached = callOpts?.fresh ? null : await cache.get(cacheKey);
      // fresh cache hit → skip the network entirely
      if (cached?.fresh) return cached.payload;

      // stale-while-revalidate: within the SWR window, serve stale NOW and refresh in the
      // background (never blocks the caller; interactive requests stay fast).
      if (cached && Date.now() < cached.expiresAt + opts.staleWhileRevalidateMs) {
        void singleFlight(cacheKey, lookup, "background")
          .then((fresh) => cache.put(cacheKey, provider.key, lookup.domain, fresh, opts.cacheTtlMs))
          .catch(() => undefined);
        return cached.payload;
      }

      // no usable cache → fetch live
      try {
        const result = await singleFlight(cacheKey, lookup, priority, callOpts?.signal);
        await cache.put(cacheKey, provider.key, lookup.domain, result, opts.cacheTtlMs);
        return result;
      } catch (err) {
        // Local admission/cancellation and missing configuration are not provider outages. Failure
        // accounting happens once inside the shared live operation, never once per subscriber.
        if (
          err instanceof CredentialMissingError ||
          err instanceof ProviderQueueFullError ||
          callOpts?.signal?.aborted
        )
          throw err;
        // RESILIENCE: serve stale cache if allowed so a provider outage never blocks or corrupts
        // the identity's existing metadata.
        if (opts.staleWhileError && cached) return cached.payload;
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
  };
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return raceCaller(new Promise((resolve) => setTimeout(resolve, ms)), signal);
}

function raceCaller<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted)
    return Promise.reject(signal.reason ?? new Error("metadata request cancelled"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("metadata request cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

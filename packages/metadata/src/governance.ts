/**
 * Provider Runtime Governance (M24.gov). A layer ABOVE the per-call resilient wrapper
 * (resilient.ts: timeout/retry/breaker/cache) that governs the RATE and PRIORITY of provider
 * requests across the whole app:
 *  - per-provider request budgets with FOREGROUND (interactive) vs BACKGROUND (enrichment) lanes;
 *  - interactive operations PREEMPT background enrichment — a user lookup never waits behind a
 *    scheduled backfill;
 *  - provider-native rate-limit handling (min-interval spacing + Retry-After backoff);
 *  - a descriptor per provider carrying credential requirements, attribution, licensing and the
 *    rate policy — so ComicVine/MusicBrainz/OpenLibrary/TVDB/AniList each honor their own rules.
 * Adapters do the fetching; the governor decides WHEN they may run.
 */

import type { RequestPriority } from "./orchestrator.js";

export interface RatePolicy {
  /** minimum spacing between requests to this provider (ms). MusicBrainz = 1000 (1 req/s). */
  minIntervalMs: number;
  /** rolling-60s budget for interactive lookups (reserved capacity, always honored first) */
  foregroundPerMinute: number;
  /** rolling-60s budget for background enrichment (yields to foreground) */
  backgroundPerMinute: number;
  /** shrink the background budget after rate-limit responses (ComicVine conservative adaptive) */
  adaptive?: boolean;
}

/**
 * Machine-readable provider USAGE policy (API/data terms of use). Deliberately SEPARATE from the
 * source-code license and from commercial-use rights — these are three different dimensions and
 * must not be conflated. Every field states a fact about the provider's published terms; Mediarr
 * surfaces them in the Integration Center so an owner understands what enabling a provider means.
 * Mediarr does not draw legal conclusions beyond what the provider states.
 */
export type CredentialAccess = "keyless-public" | "requires-own-credential";
export type CommercialUse =
  | "permitted"
  | "non-commercial-only"
  | "separate-license-required"
  | "project-tier-dependent"
  | "unknown";
export type VelocitySensitivity = "low" | "moderate" | "high";

export interface ProviderUsagePolicy {
  /** how a caller gains access: no key vs. the owner's own credential */
  access: CredentialAccess;
  /** the provider's terms require visible attribution wherever its data is shown */
  attributionRequired: boolean;
  /** commercial-use posture of the API/data terms (NOT the source-code license) */
  commercialUse: CommercialUse;
  /** provider recommends/needs client-side caching (drives long cache TTL) */
  cachingRecommended: boolean;
  /** how sensitive the provider is to request velocity (drives conservative/adaptive budgeting) */
  velocitySensitivity: VelocitySensitivity;
  /** reference to the provider's terms of use */
  termsUrl?: string;
  /** short, factual notice for the Integration Center — states terms, no legal conclusions */
  usageNotice: string;
}

export interface ProviderDescriptor {
  key: string;
  displayName: string;
  domains: string[];
  homepage: string;
  /** attribution text that MUST be shown where this provider's data is displayed */
  attribution: string;
  /** credential env/config keys required to enable this provider ([] = keyless/public). These are
   *  the ENV-fallback names; production credentials are resolved from the credential store first. */
  credentialKeys: string[];
  /** Accepted credential fields that are not required for every account tier. */
  optionalCredentialKeys?: string[];
  /** false when the provider is optional and must be explicitly enabled (e.g. TVDB licensing) */
  enabledByDefault: boolean;
  /** machine-readable API/data usage policy (credential/attribution/commercial/caching/velocity) */
  usage: ProviderUsagePolicy;
  ratePolicy: RatePolicy;
}

/**
 * Origin of a rate-limit signal. `http-transport` = an HTTP status (429/420/503...) from the
 * transport layer; `provider-payload` = an in-body application code returned with HTTP 200 (e.g.
 * ComicVine's `status_code: 107`). These must NOT be conflated in telemetry or backoff logic — a
 * payload code is not an HTTP status, and treating it as one misreports the transport health.
 */
export type RateLimitSource = "http-transport" | "provider-payload";

/** Thrown by an adapter (or detected by the governor) to signal provider-native rate limiting. */
export class RateLimitError extends Error {
  constructor(
    readonly provider: string,
    readonly retryAfterMs: number,
    readonly source: RateLimitSource = "http-transport",
    /** the raw status that triggered it (HTTP status or provider payload code) for telemetry */
    readonly statusCode?: number
  ) {
    super(
      `provider "${provider}" rate-limited (${source}${statusCode != null ? ` ${statusCode}` : ""}); retry after ${retryAfterMs}ms`
    );
    this.name = "RateLimitError";
  }
}

export class ProviderQueueFullError extends Error {
  constructor(readonly provider: string) {
    super(`metadata provider "${provider}" queue is full`);
    this.name = "ProviderQueueFullError";
  }
}

/**
 * Thrown by a keyed adapter when no credential is configured (neither the credential store nor an
 * env fallback has one). This is NOT a provider outage: the resilient wrapper does not record a
 * health failure or open the breaker for it, and the orchestrator treats the provider as skipped
 * (not failed) — an unconfigured optional provider must be a clean no-op, never a corruption.
 */
export class CredentialMissingError extends Error {
  constructor(readonly provider: string) {
    super(`metadata provider "${provider}" is not configured (no credential)`);
    this.name = "CredentialMissingError";
  }
}

/**
 * The provider answered, but refused the configured credential (HTTP 401/403 at login). Retrying
 * cannot help until the operator replaces the key, so the resilient wrapper records it once (health
 * shows the real cause) without retrying, and the orchestrator reports the provider as skipped.
 */
export class CredentialRejectedError extends Error {
  constructor(readonly provider: string) {
    super(`metadata provider "${provider}" rejected the configured credential (check the API key / PIN)`);
    this.name = "CredentialRejectedError";
  }
}

/**
 * Two catalogs disagree about which series this is (TMDB's entry names another TheTVDB id, or the
 * TheTVDB id maps to several TMDB entries). An answer for the operator to review, not an outage.
 */
export class ProviderIdentityConflictError extends Error {
  constructor(readonly provider: string, detail: string) {
    super(`${provider}: ${detail}`);
    this.name = "ProviderIdentityConflictError";
  }
}

/** A successful catalog lookup with no result, not provider downtime. */
export class MetadataNoMatchError extends Error {
  constructor(readonly provider: string) {
    super(`metadata provider "${provider}" found no matching catalog entry`);
    this.name = "MetadataNoMatchError";
  }
}

interface Waiter<T> {
  priority: RequestPriority;
  run: () => Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
  enqueuedAt: number;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface ProviderRuntime {
  policy: RatePolicy;
  queue: Waiter<unknown>[];
  draining: boolean;
  lastRequestAt: number;
  backoffUntil: number;
  fgTimestamps: number[]; // rolling window
  bgTimestamps: number[];
  /** adaptive: current background budget (shrinks on rate-limit, recovers on success) */
  bgBudget: number;
  budgetWake: AbortController | null;
}

/**
 * Per-provider priority-aware scheduler. One serial queue per provider (correct for rate-limited
 * APIs): foreground requests jump ahead of background ones; min-interval spacing + Retry-After
 * backoff are enforced; background yields when its budget is spent while foreground keeps its
 * reserved capacity.
 */
export class ProviderGovernor {
  readonly #runtimes = new Map<string, ProviderRuntime>();
  readonly #policies = new Map<string, RatePolicy>();

  constructor(
    private readonly options: { maxQueuedPerProvider?: number; maxBackoffMs?: number } = {}
  ) {}

  /** Registers (or replaces) a provider's rate policy. */
  setPolicy(key: string, policy: RatePolicy): void {
    this.#policies.set(key, policy);
    const rt = this.#runtimes.get(key);
    if (rt) rt.policy = policy;
  }

  #runtime(key: string): ProviderRuntime {
    let rt = this.#runtimes.get(key);
    if (!rt) {
      const policy = this.#policies.get(key) ?? {
        minIntervalMs: 0,
        foregroundPerMinute: 60,
        backgroundPerMinute: 30,
      };
      rt = {
        policy,
        queue: [],
        draining: false,
        lastRequestAt: 0,
        backoffUntil: 0,
        fgTimestamps: [],
        bgTimestamps: [],
        bgBudget: policy.backgroundPerMinute,
        budgetWake: null,
      };
      this.#runtimes.set(key, rt);
    }
    return rt;
  }

  /** Schedules a governed request. Foreground preempts background; provider rate policy honored. */
  schedule<T>(
    key: string,
    priority: RequestPriority,
    run: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const rt = this.#runtime(key);
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("metadata request cancelled"));
        return;
      }
      const maxQueued = Math.max(1, this.options.maxQueuedPerProvider ?? 256);
      if (rt.queue.length >= maxQueued) {
        if (priority === "foreground") {
          const lastBackground = rt.queue.findLastIndex((w) => w.priority === "background");
          if (lastBackground >= 0) {
            const [evicted] = rt.queue.splice(lastBackground, 1);
            evicted?.reject(new ProviderQueueFullError(key));
          } else {
            reject(new ProviderQueueFullError(key));
            return;
          }
        } else {
          reject(new ProviderQueueFullError(key));
          return;
        }
      }
      const waiter: Waiter<T> = {
        priority,
        run,
        resolve,
        reject,
        enqueuedAt: Date.now(),
        ...(signal ? { signal } : {}),
      };
      waiter.onAbort = () => {
        const index = rt.queue.indexOf(waiter as Waiter<unknown>);
        if (index >= 0) {
          rt.queue.splice(index, 1);
          rt.budgetWake?.abort();
          reject(signal?.reason ?? new Error("metadata request cancelled"));
        }
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      // foreground inserts ahead of all background waiters (preemption); FIFO within a lane
      if (priority === "foreground") {
        const firstBg = rt.queue.findIndex((w) => w.priority === "background");
        if (firstBg === -1) rt.queue.push(waiter as Waiter<unknown>);
        else rt.queue.splice(firstBg, 0, waiter as Waiter<unknown>);
      } else {
        rt.queue.push(waiter as Waiter<unknown>);
      }
      // A new foreground request (or any newly runnable work) must not wait behind a stale
      // minute-budget timer chosen for the previous queue shape.
      rt.budgetWake?.abort();
      void this.#drain(key);
    });
  }

  async #drain(key: string): Promise<void> {
    const rt = this.#runtime(key);
    if (rt.draining) return;
    rt.draining = true;
    try {
      while (rt.queue.length > 0) {
        // Spacing/backoff is provider-global. Keep every waiter in the queue while it elapses so a
        // newly arriving foreground request can still preempt background work.
        const now = Date.now();
        const readyAt = Math.max(rt.lastRequestAt + rt.policy.minIntervalMs, rt.backoffUntil);
        if (readyAt > now) {
          const wake = new AbortController();
          rt.budgetWake = wake;
          try {
            await sleep(readyAt - now, wake.signal);
          } catch {
            // Queue admission/cancellation changed priority; recompute the global wait and lane.
          } finally {
            if (rt.budgetWake === wake) rt.budgetWake = null;
          }
          continue;
        }
        const waiter = this.#pickNext(rt);
        if (!waiter) {
          // only background waiters remain but the background budget is spent — wait out the window
          const wake = new AbortController();
          rt.budgetWake = wake;
          try {
            await sleep(this.#budgetWaitMs(rt), wake.signal);
          } catch {
            // Queue admission/cancellation changed the runnable lane; re-evaluate immediately.
          } finally {
            if (rt.budgetWake === wake) rt.budgetWake = null;
          }
          continue;
        }
        rt.queue.splice(rt.queue.indexOf(waiter), 1);
        waiter.signal?.removeEventListener("abort", waiter.onAbort!);

        rt.lastRequestAt = Date.now();
        this.#record(rt, waiter.priority);
        try {
          const result = await waiter.run();
          // adaptive recovery: a clean call nudges the background budget back toward the policy max
          if (rt.policy.adaptive && rt.bgBudget < rt.policy.backgroundPerMinute) rt.bgBudget += 1;
          waiter.resolve(result);
        } catch (err) {
          if (err instanceof RateLimitError) {
            const maxBackoff = Math.max(0, this.options.maxBackoffMs ?? 5 * 60_000);
            const boundedBackoff = Math.min(maxBackoff, Math.max(0, err.retryAfterMs));
            rt.backoffUntil = Date.now() + boundedBackoff;
            if (rt.policy.adaptive) rt.bgBudget = Math.max(1, Math.floor(rt.bgBudget / 2));
          }
          waiter.reject(err);
        }
      }
    } finally {
      rt.draining = false;
    }
  }

  /**
   * The runnable waiter given current budgets, or null when the head must wait for its window.
   * Foreground preempts: while a foreground waiter exists it is the only candidate (a background
   * request never runs ahead of a waiting interactive lookup), throttled only by its large
   * reserved budget. Background runs only when no foreground waits and its budget has room.
   */
  #pickNext(rt: ProviderRuntime): Waiter<unknown> | null {
    this.#trim(rt);
    const fg = rt.queue.find((w) => w.priority === "foreground");
    if (fg) return rt.fgTimestamps.length < rt.policy.foregroundPerMinute ? fg : null;
    const bg = rt.queue.find((w) => w.priority === "background");
    if (bg) return rt.bgTimestamps.length < rt.bgBudget ? bg : null;
    return null;
  }

  #record(rt: ProviderRuntime, priority: RequestPriority): void {
    const now = Date.now();
    if (priority === "foreground") rt.fgTimestamps.push(now);
    else rt.bgTimestamps.push(now);
  }

  #trim(rt: ProviderRuntime): void {
    const cutoff = Date.now() - 60_000;
    rt.fgTimestamps = rt.fgTimestamps.filter((t) => t > cutoff);
    rt.bgTimestamps = rt.bgTimestamps.filter((t) => t > cutoff);
  }

  /** Time until the head-of-queue lane frees a budget slot (its oldest timestamp ages out). */
  #budgetWaitMs(rt: ProviderRuntime): number {
    this.#trim(rt);
    const head = rt.queue[0];
    const lane = head?.priority === "foreground" ? rt.fgTimestamps : rt.bgTimestamps;
    const oldest = lane[0];
    if (oldest == null) return 50;
    return Math.max(50, oldest + 60_000 - Date.now());
  }

  /** Snapshot for health/telemetry: recent request counts + backoff/budget state per provider. */
  stats(key: string): {
    foregroundLastMinute: number;
    backgroundLastMinute: number;
    backgroundBudget: number;
    backoffMs: number;
    queued: number;
  } {
    const rt = this.#runtime(key);
    this.#trim(rt);
    return {
      foregroundLastMinute: rt.fgTimestamps.length,
      backgroundLastMinute: rt.bgTimestamps.length,
      backgroundBudget: rt.bgBudget,
      backoffMs: Math.max(0, rt.backoffUntil - Date.now()),
      queued: rt.queue.length,
    };
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("metadata request cancelled"));
    const timer = setTimeout(resolve, Math.max(0, ms));
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("metadata request cancelled"));
      },
      { once: true }
    );
  });
}

// ---------------------------------------------------------------------------
// Built-in provider descriptors — each provider's real-world governance policy.
// ---------------------------------------------------------------------------

export const PROVIDER_DESCRIPTORS: Record<string, ProviderDescriptor> = {
  tmdb: {
    key: "tmdb",
    displayName: "TMDB",
    domains: ["movie", "series", "anime", "season", "episode", "person", "collection"],
    homepage: "https://www.themoviedb.org",
    // TMDB's required attribution wording.
    attribution: "This product uses the TMDB API but is not endorsed or certified by TMDB.",
    credentialKeys: ["TMDB_API_KEY"],
    enabledByDefault: false, // needs the owner's own key — no bundled project key
    // TMDB no longer enforces a hard rate limit but asks for reasonable use; be polite.
    ratePolicy: { minIntervalMs: 25, foregroundPerMinute: 240, backgroundPerMinute: 120 },
    usage: {
      access: "requires-own-credential",
      attributionRequired: true,
      commercialUse: "separate-license-required",
      cachingRecommended: true,
      velocitySensitivity: "moderate",
      termsUrl: "https://www.themoviedb.org/api-terms-of-use",
      usageNotice:
        "TMDB requires your own API key and visible attribution. Commercial use is governed by separate TMDB terms. Mediarr ships no bundled key.",
    },
  },
  anilist: {
    key: "anilist",
    displayName: "AniList",
    domains: ["anime", "manga"],
    homepage: "https://anilist.co",
    attribution: "Anime & manga metadata by AniList (anilist.co)",
    credentialKeys: [], // public GraphQL API, no key required for reads
    enabledByDefault: true,
    ratePolicy: { minIntervalMs: 700, foregroundPerMinute: 85, backgroundPerMinute: 40 },
    usage: {
      access: "keyless-public",
      attributionRequired: true,
      commercialUse: "unknown",
      cachingRecommended: true,
      velocitySensitivity: "moderate",
      termsUrl: "https://anilist.co/terms",
      usageNotice:
        "AniList public GraphQL API (~90 requests/minute); no key needed. Attribution appreciated.",
    },
  },
  musicbrainz: {
    key: "musicbrainz",
    displayName: "MusicBrainz",
    domains: ["music"],
    homepage: "https://musicbrainz.org",
    attribution: "Music metadata by MusicBrainz (musicbrainz.org)",
    credentialKeys: [], // no key, but REQUIRES an identifiable User-Agent
    enabledByDefault: true,
    // MusicBrainz policy: at most 1 request/second from an identified client.
    ratePolicy: { minIntervalMs: 1000, foregroundPerMinute: 55, backgroundPerMinute: 20 },
    usage: {
      access: "keyless-public",
      attributionRequired: true,
      commercialUse: "permitted", // core identifiers are CC0
      cachingRecommended: true,
      velocitySensitivity: "high", // strict 1 req/s
      termsUrl: "https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting",
      usageNotice:
        "MusicBrainz requires an identified User-Agent (app + contact) and enforces 1 request/second. Mediarr sends a compliant User-Agent and spaces requests >= 1s. Core identifiers are CC0.",
    },
  },
  comicvine: {
    key: "comicvine",
    displayName: "ComicVine",
    domains: ["comic"],
    homepage: "https://comicvine.gamespot.com",
    attribution: "Comic metadata by ComicVine (comicvine.gamespot.com)",
    credentialKeys: ["COMICVINE_API_KEY"],
    enabledByDefault: false, // needs a user key
    // ComicVine rate limits aggressively; use a conservative adaptive background budget.
    ratePolicy: {
      minIntervalMs: 1000,
      foregroundPerMinute: 20,
      backgroundPerMinute: 10,
      adaptive: true,
    },
    usage: {
      access: "requires-own-credential",
      attributionRequired: true,
      commercialUse: "non-commercial-only",
      cachingRecommended: true,
      velocitySensitivity: "high",
      termsUrl: "https://comicvine.gamespot.com/api/",
      usageNotice:
        "ComicVine's API is oriented to non-commercial use, requires attribution, imposes request limits, and recommends caching. Mediarr uses conservative adaptive budgeting and aggressive caching.",
    },
  },
  openlibrary: {
    key: "openlibrary",
    displayName: "Open Library",
    domains: ["book", "audiobook"],
    homepage: "https://openlibrary.org",
    attribution: "Book metadata by Open Library (openlibrary.org), an Internet Archive project",
    credentialKeys: [],
    enabledByDefault: true,
    // Open Library is a LOW-VOLUME API: heavy caching + long TTL + small background budget; do
    // NOT use it as a general bulk backend.
    ratePolicy: { minIntervalMs: 1500, foregroundPerMinute: 20, backgroundPerMinute: 5 },
    usage: {
      access: "keyless-public",
      attributionRequired: true,
      commercialUse: "permitted",
      cachingRecommended: true,
      velocitySensitivity: "high", // low-volume API
      termsUrl: "https://openlibrary.org/developers/api",
      usageNotice:
        "Open Library is a low-volume API. Cache aggressively (long TTL) and keep a small background budget; it is not a bulk backend.",
    },
  },
  metron: {
    key: "metron",
    displayName: "Metron",
    domains: ["comic"],
    homepage: "https://metron.cloud",
    attribution: "Comic metadata from Metron (metron.cloud)",
    credentialKeys: ["METRON_USERNAME", "METRON_PASSWORD"],
    enabledByDefault: false, // the owner's own free Metron account
    ratePolicy: { minIntervalMs: 2000, foregroundPerMinute: 20, backgroundPerMinute: 10 },
    usage: {
      access: "requires-own-credential",
      attributionRequired: true,
      commercialUse: "permitted",
      cachingRecommended: true,
      velocitySensitivity: "high",
      termsUrl: "https://metron.cloud/",
      usageNotice:
        "Metron is a community comic database with modest rate limits (about 20 requests per minute). It is a fallback below ComicVine.",
    },
  },
  letterboxd: {
    key: "letterboxd",
    displayName: "Letterboxd public watchlists",
    domains: ["movie"],
    homepage: "https://letterboxd.com",
    attribution: "Watchlist data from Letterboxd (letterboxd.com)",
    credentialKeys: ["LETTERBOXD_CLIENT_ID", "LETTERBOXD_CLIENT_SECRET"],
    enabledByDefault: false,
    ratePolicy: { minIntervalMs: 1000, foregroundPerMinute: 20, backgroundPerMinute: 10 },
    usage: {
      access: "requires-own-credential",
      attributionRequired: false,
      commercialUse: "unknown",
      cachingRecommended: false,
      velocitySensitivity: "moderate",
      termsUrl: "https://letterboxd.com/api-beta/access/",
      usageNotice: "Credentials for the public-watchlist list adapter only; this does not enable a metadata search provider. Letterboxd API application access must be approved separately. Only public client-credentials access is used, never private member authorization. Application terms are determined by Letterboxd's approval.",
    },
  },
  trakt: {
    key: "trakt",
    displayName: "Trakt",
    domains: ["movie", "series"],
    homepage: "https://trakt.tv",
    attribution: "Lists from Trakt (trakt.tv)",
    credentialKeys: ["TRAKT_CLIENT_ID"],
    // FE092/FE094: the client secret is needed only to link an account (device code sign-in)
    optionalCredentialKeys: ["TRAKT_CLIENT_SECRET"],
    // opt-in: list URLs reach Trakt only after the owner configures their own API app
    enabledByDefault: false,
    ratePolicy: { minIntervalMs: 1000, foregroundPerMinute: 30, backgroundPerMinute: 10 },
    usage: {
      access: "requires-own-credential",
      attributionRequired: true,
      commercialUse: "non-commercial-only",
      cachingRecommended: true,
      velocitySensitivity: "moderate",
      termsUrl: "https://trakt.tv/terms",
      usageNotice:
        "Trakt needs your own API application (client id, and its secret to link an account). Mediarr reads public lists you add, and, once you link your account, your watch history; it reports your collection only when you switch that on.",
    },
  },
  acoustid: {
    key: "acoustid",
    displayName: "AcoustID",
    domains: ["music"],
    homepage: "https://acoustid.org",
    attribution: "Audio fingerprint lookups by AcoustID (acoustid.org)",
    credentialKeys: ["ACOUSTID_API_KEY"],
    // opt-in: a fingerprint leaves the server only after the owner configures their own key
    enabledByDefault: false,
    ratePolicy: { minIntervalMs: 340, foregroundPerMinute: 60, backgroundPerMinute: 20 },
    usage: {
      access: "requires-own-credential",
      attributionRequired: true,
      commercialUse: "non-commercial-only",
      cachingRecommended: true,
      velocitySensitivity: "moderate",
      termsUrl: "https://acoustid.org/webservice",
      usageNotice:
        "AcoustID needs your own application key and allows about three requests per second. Mediarr only uses it to verify a track on request; it never re-tags or replaces files.",
    },
  },
  googlebooks: {
    key: "googlebooks",
    displayName: "Google Books",
    domains: ["book", "audiobook"],
    homepage: "https://books.google.com",
    attribution: "Book metadata from Google Books",
    credentialKeys: ["GOOGLE_BOOKS_API_KEY"],
    // opt-in: book titles reach Google only after the owner configures their own key
    enabledByDefault: false,
    ratePolicy: { minIntervalMs: 500, foregroundPerMinute: 60, backgroundPerMinute: 20 },
    usage: {
      access: "requires-own-credential",
      attributionRequired: true,
      commercialUse: "permitted",
      cachingRecommended: true,
      velocitySensitivity: "moderate",
      termsUrl: "https://developers.google.com/books/terms",
      usageNotice:
        "Google Books needs your own API key (free quota). It is a fallback below Open Library: it fills missing descriptions, page counts and publishers.",
    },
  },
  tvdb: {
    key: "tvdb",
    displayName: "TheTVDB",
    domains: ["series", "anime"],
    homepage: "https://thetvdb.com",
    attribution: "Series metadata by TheTVDB (thetvdb.com). Metadata provided by TheTVDB.com.",
    credentialKeys: ["TVDB_API_KEY"],
    optionalCredentialKeys: ["TVDB_PIN"],
    enabledByDefault: false, // optional/configurable — NOT a bundled project key
    ratePolicy: { minIntervalMs: 250, foregroundPerMinute: 90, backgroundPerMinute: 40 },
    usage: {
      access: "requires-own-credential",
      attributionRequired: true,
      commercialUse: "project-tier-dependent",
      cachingRecommended: true,
      velocitySensitivity: "moderate",
      termsUrl: "https://thetvdb.com/api-information",
      usageNotice:
        "TheTVDB requires your own API key; attribution and licensing depend on your TheTVDB subscription/project tier. Mediarr ships no bundled key and is disabled until a key is configured.",
    },
  },
};

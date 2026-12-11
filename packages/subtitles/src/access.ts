import {
  detectChallenge,
  HttpRequestError,
  type ChallengeKind,
  type HttpRequester,
  type SafeRequestOptions,
  type SafeResponse,
} from "@mediarr/networking";

/**
 * Per-provider access (master TODO 186, owner decision 2026-10-28): an optional owner-supplied
 * cookie and browser-check recognition. Mediarr never solves a CAPTCHA or challenge — an anti-
 * captcha service is deliberately not integrated. A challenge becomes a clear operator message and
 * a provider cooldown instead.
 */

export const PROVIDER_CHALLENGE_GUIDANCE =
  "The provider asks for a browser check; refresh the cookie from your own signed-in browser session. Mediarr does not solve CAPTCHAs or browser checks.";

export class ProviderChallengeError extends Error {
  constructor(
    readonly provider: string,
    readonly challenge: ChallengeKind,
    readonly httpStatus: number
  ) {
    super(
      `${provider}: ${PROVIDER_CHALLENGE_GUIDANCE} (${challenge} challenge, HTTP ${httpStatus})`
    );
    this.name = "ProviderChallengeError";
  }
}

const MAX_COOKIE_LENGTH = 8192;

/**
 * Validates an operator-supplied cookie header value. Accepts the raw `name=value; name2=value2`
 * form (a leading `Cookie:` copied from browser tools is stripped). Refuses control characters, so
 * the value can never smuggle another header line.
 */
export function normalizeProviderCookie(raw: string): string {
  let value = raw.trim();
  if (/^cookie\s*:/i.test(value)) value = value.replace(/^cookie\s*:/i, "").trim();
  if (!value) throw new Error("Cookie is empty");
  if (value.length > MAX_COOKIE_LENGTH)
    throw new Error(`Cookie is longer than ${MAX_COOKIE_LENGTH} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value))
    throw new Error("Cookie must be a single line without control characters");
  if (!/^[^=;\s][^=;]*=/.test(value))
    throw new Error("Cookie must look like name=value; name2=value2");
  return value;
}

function originOf(raw: string | URL): string | null {
  try {
    return new URL(String(raw)).origin.toLowerCase();
  } catch {
    return null;
  }
}

function contentType(headers: SafeResponse["headers"]): string {
  const value = headers["content-type"];
  return (Array.isArray(value) ? value.join(",") : (value ?? "")).toLowerCase();
}

/**
 * Wraps the requester a provider adapter uses:
 *
 * - The cookie is added ONLY to requests whose origin equals the provider's configured base-URL
 *   origin. Any caller-supplied cookie header is dropped for every other origin, so a provider-
 *   supplied link (e.g. a temporary download URL on another host) never receives it. The wrapped
 *   SafeHttpClient additionally strips credential headers on a redirect that leaves that origin.
 * - A response recognised as a browser check (HTTP error or a 2xx HTML interstitial on these JSON/
 *   file endpoints) becomes a ProviderChallengeError; it is never retried here.
 */
export class ProviderAccessHttp implements HttpRequester {
  readonly #origin: string | null;

  constructor(
    private readonly inner: HttpRequester,
    private readonly options: { provider: string; baseUrl: string; cookie?: string | null }
  ) {
    this.#origin = originOf(options.baseUrl);
  }

  /** True when a request to this URL would carry the configured cookie. */
  sendsCookieTo(url: string | URL): boolean {
    return Boolean(this.options.cookie) && this.#origin !== null && originOf(url) === this.#origin;
  }

  async request(rawUrl: string | URL, options: SafeRequestOptions = {}): Promise<SafeResponse> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (name.toLowerCase() !== "cookie") headers[name] = value;
    }
    if (this.sendsCookieTo(rawUrl)) headers.cookie = this.options.cookie!;
    let res: SafeResponse;
    try {
      res = await this.inner.request(rawUrl, { ...options, headers });
    } catch (err) {
      if (err instanceof HttpRequestError && err.statusCode !== undefined) {
        const kind = detectChallenge({
          status: err.statusCode,
          headers: err.headers,
          body: err.bodyExcerpt,
        });
        if (kind) throw new ProviderChallengeError(this.options.provider, kind, err.statusCode);
      }
      throw err;
    }
    if (contentType(res.headers).includes("html") || res.body.subarray(0, 1).toString() === "<") {
      const kind = detectChallenge({
        status: res.statusCode,
        headers: res.headers,
        body: res.body,
      });
      if (kind) throw new ProviderChallengeError(this.options.provider, kind, res.statusCode);
    }
    return res;
  }
}

export type ProviderOutcome = "ok" | "error" | "challenge";

export interface ProviderHealth {
  consecutiveFailures: number;
  /** epoch ms until which the engine skips this provider */
  throttledUntil: number;
  lastOutcome: ProviderOutcome | null;
  lastError: string | null;
  lastCheckedAt: string | null;
  challenge: { kind: ChallengeKind; detectedAt: string } | null;
}

/** Longest cooldown; a challenge goes straight to it because it will not clear on its own. */
export const PROVIDER_MAX_COOLDOWN_MS = 1_800_000;

/**
 * Process-lifetime provider health shared by every SubtitleEngine the runtime builds, so the
 * adaptive cooldown survives across manual searches, tests and sweeps instead of resetting with
 * each engine instance.
 */
export class ProviderHealthRegistry {
  readonly #entries = new Map<string, ProviderHealth>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  get(key: string): ProviderHealth {
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = {
        consecutiveFailures: 0,
        throttledUntil: 0,
        lastOutcome: null,
        lastError: null,
        lastCheckedAt: null,
        challenge: null,
      };
      this.#entries.set(key, entry);
    }
    return entry;
  }

  isCoolingDown(key: string): boolean {
    return this.get(key).throttledUntil > this.now();
  }

  recordSuccess(key: string): void {
    const entry = this.get(key);
    entry.consecutiveFailures = 0;
    entry.throttledUntil = 0;
    entry.lastOutcome = "ok";
    entry.lastError = null;
    entry.challenge = null;
    entry.lastCheckedAt = new Date(this.now()).toISOString();
  }

  /** Adaptive backoff 1m, 4m, 9m … capped at 30m; a challenge goes straight to the cap. */
  recordFailure(key: string, err: unknown): ProviderHealth {
    const entry = this.get(key);
    entry.consecutiveFailures++;
    const now = this.now();
    entry.lastCheckedAt = new Date(now).toISOString();
    if (err instanceof ProviderChallengeError) {
      entry.lastOutcome = "challenge";
      entry.challenge = { kind: err.challenge, detectedAt: entry.lastCheckedAt };
      entry.throttledUntil = now + PROVIDER_MAX_COOLDOWN_MS;
    } else {
      entry.lastOutcome = "error";
      entry.challenge = null;
      entry.throttledUntil =
        now + Math.min(entry.consecutiveFailures ** 2 * 60_000, PROVIDER_MAX_COOLDOWN_MS);
    }
    entry.lastError = err instanceof Error ? err.message : String(err);
    return entry;
  }

  /** Operator changed the provider's access (cookie/proxy): let the next request try again. */
  reset(key: string): void {
    this.#entries.delete(key);
  }

  snapshot(key: string): {
    state: "ok" | "cooling_down" | "challenge" | "error" | "unknown";
    lastOutcome: ProviderOutcome | null;
    lastError: string | null;
    lastCheckedAt: string | null;
    cooldownUntil: string | null;
    challenge: { kind: ChallengeKind; detectedAt: string; guidance: string } | null;
  } {
    const entry = this.#entries.get(key);
    if (!entry)
      return {
        state: "unknown",
        lastOutcome: null,
        lastError: null,
        lastCheckedAt: null,
        cooldownUntil: null,
        challenge: null,
      };
    const cooling = entry.throttledUntil > this.now();
    return {
      state: entry.challenge
        ? "challenge"
        : cooling
          ? "cooling_down"
          : entry.lastOutcome === "error"
            ? "error"
            : entry.lastOutcome === "ok"
              ? "ok"
              : "unknown",
      lastOutcome: entry.lastOutcome,
      lastError: entry.lastError,
      lastCheckedAt: entry.lastCheckedAt,
      cooldownUntil: cooling ? new Date(entry.throttledUntil).toISOString() : null,
      challenge: entry.challenge
        ? { ...entry.challenge, guidance: PROVIDER_CHALLENGE_GUIDANCE }
        : null,
    };
  }
}

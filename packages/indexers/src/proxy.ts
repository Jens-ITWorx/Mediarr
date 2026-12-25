import { isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  assertSafeUrl,
  HttpRequestError,
  isHostAllowlisted,
  isPrivateAddress,
  redactUrl,
  type HttpRequester,
  type SafeRequestOptions,
  type SafeResponse,
  type TargetPolicy,
} from "@mediarr/networking";

/** Per-indexer proxy config stored in indexers.proxy (JSON). */
export interface IndexerProxyConfig {
  kind: "none" | "flaresolverr";
  url?: string;
  /**
   * Explicit operator acknowledgement (owner decision 2026-10-28) that Chromium inside
   * FlareSolverr can still reach loopback/LAN addresses through page scripts. Without it a
   * flaresolverr config stays fail-closed for GET.
   */
  acknowledgeRisk?: boolean;
}

export const FLARESOLVERR_RISK_REQUIRED_MESSAGE =
  "FlareSolverr can only be enabled with acknowledgeRisk: true. Chromium inside FlareSolverr can still reach LAN/localhost addresses through page scripts; enable it only for indexers that need Cloudflare solving.";

/** True for an absolute http(s) URL without embedded credentials. */
export function isHttpSolverUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function parseProxyConfig(raw: string | null): IndexerProxyConfig {
  if (!raw) return { kind: "none" };
  try {
    const parsed = JSON.parse(raw) as IndexerProxyConfig;
    if (parsed.kind === "flaresolverr" && typeof parsed.url === "string" && isHttpSolverUrl(parsed.url)) {
      return { kind: "flaresolverr", url: parsed.url, ...(parsed.acknowledgeRisk === true ? { acknowledgeRisk: true } : {}) };
    }
    return { kind: "none" };
  } catch {
    return { kind: "none" };
  }
}

export interface FlareSolverrOptions {
  /** Operator acknowledgement of the residual Chromium risk; false keeps GET fail-closed. */
  acknowledgeRisk?: boolean;
  /** FlareSolverr `maxTimeout` for the browser solve. */
  maxTimeoutMs?: number;
  /** Mediarr's outbound policy, applied to the delegated target URL before the solver sees it. */
  targetPolicy?: TargetPolicy;
  /** Test hook: resolve the target host (defaults to dns.lookup with all addresses). */
  lookup?: (hostname: string) => Promise<{ address: string }[]>;
  /** Client for the calls to FlareSolverr itself (defaults to the wrapped client). */
  solver?: HttpRequester;
}

/** Same default body cap as SafeHttpClient. */
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** JSON escaping can roughly double a page; the envelope also carries headers and cookies. */
const ENVELOPE_OVERHEAD_BYTES = 256 * 1024;
const SOLVER_TIMEOUT_HEADROOM_MS = 15_000;

interface FlareSolverrEnvelope {
  status?: unknown;
  message?: unknown;
  solution?: {
    url?: unknown;
    status?: unknown;
    headers?: unknown;
    response?: unknown;
  };
}

function normalizedHost(url: URL): string {
  return url.host.toLowerCase().replace(/\.(?=:|$)/, "");
}

/**
 * Opt-in FlareSolverr delegation for one indexer (owner decision 2026-10-28, master TODO #176).
 *
 * FlareSolverr drives a Chromium process that applies an implicit proxy bypass for loopback and
 * link-local destinations, and its request API cannot force `--proxy-bypass-list=<-loopback>`.
 * Page scripts, redirects and subresources inside that browser can therefore reach LAN/localhost
 * addresses that Mediarr's SafeHttpClient would refuse. Mediarr cannot close that gap, so:
 *
 * - Without `acknowledgeRisk` every GET fails closed before the solver is contacted.
 * - With it, only GETs whose host equals the indexer's own configured host (`allowedHost`) are
 *   delegated, as FlareSolverr v1 `request.get`, POSTed to `{solverUrl}/v1` through the wrapped
 *   SafeHttpClient. The solver host is therefore subject to the normal outbound policy: a LAN
 *   solver must be listed in MEDIARR_ALLOW_PRIVATE_HOSTS like any other LAN integration.
 * - The target must also pass `assertSafeUrl` with the indexer's policy (scheme, no userinfo, no
 *   unlisted private IP literal or localhost name).
 * - A solution is refused unless FlareSolverr reports `status: "ok"`, its final `solution.url` is
 *   http(s) on that same host, and the page fits the caller's `maxResponseBytes`. Solved HTTP
 *   errors (>= 400) raise HttpRequestError like SafeHttpClient does.
 * - Request headers (cookies, API keys in headers) are not forwarded to the solver.
 *
 * Non-GET requests (definition logins, form posts) always stay on the wrapped SafeHttpClient.
 */
export class FlareSolverrHttp implements HttpRequester {
  readonly #endpoint: string;
  readonly #allowedHost: string;
  readonly #acknowledged: boolean;
  readonly #maxTimeoutMs: number;
  readonly #policy: TargetPolicy;
  readonly #lookup: (hostname: string) => Promise<{ address: string }[]>;
  readonly #solver: HttpRequester;

  constructor(
    private readonly inner: HttpRequester,
    solverUrl: string,
    allowedHost: string,
    options: FlareSolverrOptions = {}
  ) {
    const trimmed = solverUrl.replace(/\/+$/, "");
    this.#endpoint = /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
    this.#allowedHost = allowedHost.toLowerCase().replace(/\.(?=:|$)/, "");
    this.#acknowledged = options.acknowledgeRisk === true && isHttpSolverUrl(solverUrl) && allowedHost.length > 0;
    this.#maxTimeoutMs = options.maxTimeoutMs ?? 60_000;
    this.#policy = options.targetPolicy ?? { allowPrivateHosts: [] };
    this.#lookup = options.lookup ?? ((hostname) => dnsLookup(hostname, { all: true }));
    this.#solver = options.solver ?? inner;
  }

  async request(rawUrl: string | URL, options: SafeRequestOptions = {}): Promise<SafeResponse> {
    const method = options.method ?? "GET";
    if (method !== "GET") return this.inner.request(rawUrl, options);
    const target = String(rawUrl);
    const safeTarget = redactUrl(target);
    if (!this.#acknowledged) {
      throw new HttpRequestError(
        "FlareSolverr requests are disabled: upstream Chromium can bypass configured proxies for localhost and link-local targets, so delegated browser navigation cannot currently satisfy Mediarr's SSRF policy. Enable it per indexer only with an explicit risk acknowledgement.",
        safeTarget
      );
    }

    const targetUrl = new URL(target);
    assertSafeUrl(targetUrl, this.#policy);
    const bareHost = targetUrl.hostname.replace(/\.$/, "").toLowerCase();
    if ((bareHost === "localhost" || bareHost.endsWith(".localhost")) && !isHostAllowlisted(bareHost, this.#policy)) {
      throw new HttpRequestError("FlareSolverr refuses localhost targets", safeTarget);
    }
    if (normalizedHost(targetUrl) !== this.#allowedHost) {
      throw new HttpRequestError(
        `FlareSolverr only delegates requests to the indexer's own host; ${targetUrl.host} is not ${this.#allowedHost}`,
        safeTarget
      );
    }

    // Chromium resolves the host itself, so SafeHttpClient's dial-time check never runs for the
    // delegated navigation. Refuse a name that resolves to ANY private address unless the operator
    // allowlisted it, so the primary target obeys the same outbound policy as a direct request.
    if (!isIP(bareHost) && !isHostAllowlisted(bareHost, this.#policy)) {
      const addresses = await this.#lookup(bareHost).catch(() => {
        throw new HttpRequestError(`FlareSolverr target ${bareHost} could not be resolved`, safeTarget);
      });
      if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address)))
        throw new HttpRequestError(
          `FlareSolverr refuses ${bareHost}: it resolves to a private address`,
          safeTarget
        );
    }

    const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const solverTimeout = Math.max(options.timeoutMs ?? 0, this.#maxTimeoutMs + SOLVER_TIMEOUT_HEADROOM_MS);
    const res = await this.#solver.request(this.#endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ cmd: "request.get", url: target, maxTimeout: this.#maxTimeoutMs }),
      timeoutMs: solverTimeout,
      maxResponseBytes: maxBytes * 2 + ENVELOPE_OVERHEAD_BYTES,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    let envelope: FlareSolverrEnvelope;
    try {
      envelope = res.json() as FlareSolverrEnvelope;
    } catch {
      throw new HttpRequestError("FlareSolverr returned a non-JSON response", safeTarget);
    }
    if (!envelope || typeof envelope !== "object" || envelope.status !== "ok") {
      const detail = typeof envelope?.message === "string" ? `: ${envelope.message.slice(0, 200)}` : "";
      throw new HttpRequestError(`FlareSolverr could not solve the request${detail}`, safeTarget);
    }
    const solution = envelope.solution;
    if (
      !solution ||
      typeof solution !== "object" ||
      typeof solution.status !== "number" ||
      typeof solution.response !== "string" ||
      typeof solution.url !== "string"
    ) {
      throw new HttpRequestError("FlareSolverr returned no usable solution", safeTarget);
    }

    let finalUrl: URL;
    try {
      finalUrl = new URL(solution.url);
    } catch {
      throw new HttpRequestError("FlareSolverr returned an invalid final URL", safeTarget);
    }
    if (finalUrl.protocol !== "http:" && finalUrl.protocol !== "https:") {
      throw new HttpRequestError(`FlareSolverr solution ended on a disallowed scheme ${finalUrl.protocol}`, safeTarget);
    }
    if (normalizedHost(finalUrl) !== this.#allowedHost) {
      throw new HttpRequestError(
        `FlareSolverr solution left the indexer host (${finalUrl.host}); refusing the result`,
        safeTarget
      );
    }

    const body = Buffer.from(solution.response, "utf8");
    if (body.length > maxBytes) {
      throw new HttpRequestError(`Response from ${finalUrl.host} via FlareSolverr exceeded ${maxBytes} bytes`, safeTarget, solution.status);
    }
    const headers: SafeResponse["headers"] = {};
    if (solution.headers && typeof solution.headers === "object" && !Array.isArray(solution.headers)) {
      for (const [name, value] of Object.entries(solution.headers as Record<string, unknown>)) {
        if (typeof value === "string") headers[name.toLowerCase()] = value;
      }
    }
    if (solution.status >= 400) {
      const error = new HttpRequestError(`HTTP ${solution.status} from ${finalUrl.host} via FlareSolverr`, safeTarget, solution.status);
      error.headers = headers;
      const retryAfter = headers["retry-after"];
      if (typeof retryAfter === "string") (error as HttpRequestError & { retryAfter?: string }).retryAfter = retryAfter;
      throw error;
    }
    return {
      statusCode: solution.status,
      headers,
      body,
      url: finalUrl.toString(),
      text: () => body.toString("utf8"),
      json: () => JSON.parse(body.toString("utf8")) as unknown,
    };
  }
}

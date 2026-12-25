import dns from "node:dns";
import { X509Certificate } from "node:crypto";
import { open, rm, type FileHandle } from "node:fs/promises";
import net from "node:net";
import { checkServerIdentity } from "node:tls";
import {
  Agent,
  buildConnector,
  ProxyAgent,
  Socks5ProxyAgent,
  request as undiciRequest,
  type Dispatcher,
} from "undici";
import { assertSafeUrl, BlockedTargetError, isHostAllowlisted, isPrivateAddress, type TargetPolicy } from "./ssrf.js";
import { redactUrl } from "./redact.js";
import { CHALLENGE_SCAN_BYTES, detectChallenge } from "./challenge.js";
import { parseOutboundProxy, type OutboundProxy } from "./proxy.js";

export interface SafeHttpClientOptions extends TargetPolicy {
  userAgent?: string;
  /** test hook: controlled resolver for DNS-rebinding validation (defaults to dns.lookup) */
  lookup?: typeof dns.lookup;
  /** total per-attempt deadline (connect + headers + body) */
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  /** extra attempts for idempotent requests on 429/5xx/network errors */
  retries?: number;
  maxConcurrencyPerHost?: number;
  breakerThreshold?: number;
  breakerCooldownMs?: number;
  /**
   * HTTP statuses that are a definite answer about one resource rather than a sign the origin is
   * unhealthy, so they neither count toward nor keep the per-origin circuit breaker open (they
   * still reject the request). Opt-in per client: e.g. the Web Push client lists 404/410, the push
   * service's "this subscription expired" answer, so a batch of stale devices on one push service
   * never blocks delivery to the live devices behind it. Default: every 4xx/5xx counts.
   */
  breakerNeutralStatuses?: readonly number[];
  /** Private service certificate pinned to one HTTPS origin. The normal host policy still applies. */
  pinnedTls?: { origin: string; pem: string };
  /**
   * Route every request through this HTTP(S)/SOCKS5 proxy (master TODO 186). The destination keeps
   * this client's own policy: because the proxy resolves the destination itself, each hop's host is
   * resolved and refused here first when it maps to a private address (as FlareSolverr delegation
   * does). The proxy host is checked against `proxyPolicy` at dial time, so a LAN proxy must be
   * listed there explicitly (MEDIARR_ALLOW_PRIVATE_HOSTS).
   */
  proxy?: {
    url: string;
    username?: string;
    password?: string;
    proxyPolicy: TargetPolicy;
  };
}

export interface SafeRequestOptions {
  /** Follow bounded HTTP redirects by default. Capture mode stops at a terminal magnet location. */
  redirect?: "follow" | "manual" | "capture-magnet";
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
}

export interface SafeDownloadOptions extends SafeRequestOptions {
  /**
   * Resume an interrupted body with `Range` + `If-Range` (master TODO 296) up to this many times.
   * Only a server that names the same strong ETag or Last-Modified gets its bytes appended; a 200
   * answer restarts the file, so a changed upload is never spliced onto an older one.
   */
  resumeAttempts?: number;
}

export interface SafeResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  url: string;
  /** True only after following one or more redirects, all of them 301/308. */
  permanentRedirect?: boolean;
  text(): string;
  json(): unknown;
}

/** The request surface consumers depend on — lets decorators (e.g. FlareSolverr proxying)
 * wrap a SafeHttpClient without inheriting its internals. */
export interface HttpRequester {
  request(rawUrl: string | URL, options?: SafeRequestOptions): Promise<SafeResponse>;
  downloadToFile?(rawUrl: string | URL, destination: string, options?: SafeDownloadOptions): Promise<SafeDownloadResponse>;
}

export interface SafeDownloadResponse {
  statusCode: number;
  headers: SafeResponse["headers"];
  url: string;
  bytesWritten: number;
  /** body interruptions recovered with a ranged request */
  resumed?: number;
}

type DispatchOptions = SafeRequestOptions & {
  destination?: string;
  /** keep the partial file when the body fails mid-transfer (not on abort or size limit) */
  keepPartial?: boolean;
  /** append from this offset when the server answers 206 for exactly this range */
  resumeFrom?: number;
  /** the ETag/Last-Modified the 206 must still carry (servers may ignore If-Range) */
  resumeValidator?: string;
};

/** Idle gap between body chunks after which a streaming download is treated as stalled. */
const DOWNLOAD_IDLE_MS = 120_000;
type DispatchResponse = SafeResponse & { bytesWritten: number };

export class HttpRequestError extends Error {
  /** response headers when the error came from an HTTP status (e.g. auth handshakes need them) */
  headers?: Record<string, string | string[] | undefined> | undefined;
  /** bytes already on disk when a download body failed mid-transfer (resumable) */
  partialBytes?: number | undefined;
  /**
   * First bytes of an HTTP error body, for classification (e.g. a browser-check page). Non-
   * enumerable so error serializers and logs never carry upstream page content.
   */
  declare readonly bodyExcerpt?: string;

  constructor(
    message: string,
    readonly url: string,
    readonly statusCode?: number,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "HttpRequestError";
  }
}

/** Attach a bounded, non-enumerable body excerpt to an HTTP error for later classification. */
function attachBodyExcerpt(error: HttpRequestError, body: Buffer): void {
  if (body.length === 0) return;
  Object.defineProperty(error, "bodyExcerpt", {
    value: body.subarray(0, CHALLENGE_SCAN_BYTES).toString("utf8"),
    enumerable: false,
  });
}

type LookupCallback = (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void;

/** connect-time lookup that drops private addresses unless the hostname is allowlisted */
function policyLookup(policy: TargetPolicy, resolve: typeof dns.lookup) {
  return (hostname: string, opts: dns.LookupOptions, callback: LookupCallback) => {
    const lookup = (retryTransientFailure: boolean) => {
      resolve(hostname, { ...opts, all: true }, (err, addresses) => {
        // A temporary lookup failure occurs before a socket can send the HTTP request.
        // Retrying here leaves the HTTP retry policy for mutations unchanged.
        if (err?.code === "EAI_AGAIN" && retryTransientFailure) {
          setTimeout(() => lookup(false), 250);
          return;
        }
        if (err) return callback(err, []);
        const all = Array.isArray(addresses) ? addresses : [addresses as unknown as dns.LookupAddress];
        const usable = isHostAllowlisted(hostname, policy)
          ? all
          : all.filter((a) => !isPrivateAddress(a.address));
        if (usable.length === 0) {
          return callback(new BlockedTargetError(hostname, "resolves only to private addresses"), []);
        }
        callback(null, usable);
      });
    };
    lookup(true);
  };
}

export class CircuitOpenError extends Error {
  constructor(readonly origin: string) {
    super(`Circuit open for ${origin}; skipping request`);
    this.name = "CircuitOpenError";
  }
}

interface BreakerState {
  consecutiveFailures: number;
  openedAt: number | null;
  halfOpenProbe: boolean;
}

/**
 * Headers that carry credentials and therefore must never follow a redirect off the origin the
 * caller addressed. A compromised (or plain malicious) indexer/metadata/webhook host could
 * otherwise exfiltrate its configured secret by answering with a 3xx to an attacker host.
 *
 * The exact-name set covers what Mediarr callers actually send today:
 * - authorization        — Bearer/Basic: TVDB, TMDB, Audiobookshelf, webhook/ntfy notifiers,
 *                          Transmission, NZBGet, OIDC token exchange
 * - proxy-authorization  — same class; defensively included (curl/fetch strip it too)
 * - cookie               — qBittorrent/Deluge sessions, Cardigann-style indexer logins
 * - x-gotify-key         — Gotify app token (notify integration)
 * - x-transmission-session-id — Transmission session handshake token
 */
const CREDENTIAL_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-gotify-key",
  "x-transmission-session-id",
]);

/**
 * Catch-all for API-key/token-shaped header names so new integrations are covered by default:
 * x-api-key (Seerr, *arr migration, slskd), api-key (OpenSubtitles), X-Plex-Token / X-Emby-Token
 * (media servers), and any future "*apikey*"/"*token*" variants. Matched against the lowercased
 * name; broad on purpose — losing a benign header on a cross-origin hop is harmless, leaking a
 * secret is not.
 */
const CREDENTIAL_HEADER_PATTERN = /^x-api-key$|apikey|api-key|token/;

function isCredentialHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return CREDENTIAL_HEADER_NAMES.has(lower) || CREDENTIAL_HEADER_PATTERN.test(lower);
}

function stripCredentialHeaders(headers: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!isCredentialHeader(name)) safe[name] = value;
  }
  return safe;
}

/**
 * The shared hardened outbound HTTP primitive. Every Mediarr integration (indexers, metadata,
 * webhooks, download clients, artwork) goes through this client — never bare fetch.
 *
 * Protections: scheme/userinfo checks, private-address blocking with explicit allowlist,
 * connect-time DNS validation (rebinding-safe: addresses are filtered inside the connector's
 * lookup, so the validated address is the one actually dialed), per-attempt deadlines, bounded
 * response size, manual redirect validation, bounded retries with Retry-After support for
 * idempotent methods, per-host concurrency limits and a per-origin circuit breaker.
 */
export class SafeHttpClient {
  readonly #policy: TargetPolicy;
  readonly #agent: Dispatcher;
  readonly #proxy: (OutboundProxy & { policy: TargetPolicy }) | null;
  readonly #resolve: typeof dns.lookup;
  readonly #pinnedOrigin: string | null;
  readonly #defaults: Required<
    Omit<SafeHttpClientOptions, "allowPrivateHosts" | "userAgent" | "lookup" | "proxy" | "breakerNeutralStatuses" | "pinnedTls">
  >;
  readonly #breakerNeutral: ReadonlySet<number>;
  readonly #userAgent: string;
  readonly #breakers = new Map<string, BreakerState>();
  readonly #hostQueues = new Map<string, { active: number; waiters: (() => void)[] }>();

  constructor(options: SafeHttpClientOptions) {
    this.#policy = { allowPrivateHosts: options.allowPrivateHosts };
    this.#userAgent = options.userAgent ?? "Mediarr/0.1";
    this.#breakerNeutral = new Set(options.breakerNeutralStatuses ?? []);
    this.#defaults = {
      timeoutMs: options.timeoutMs ?? 30_000,
      maxResponseBytes: options.maxResponseBytes ?? 32 * 1024 * 1024,
      maxRedirects: options.maxRedirects ?? 3,
      retries: options.retries ?? 2,
      maxConcurrencyPerHost: options.maxConcurrencyPerHost ?? 8,
      breakerThreshold: options.breakerThreshold ?? 5,
      breakerCooldownMs: options.breakerCooldownMs ?? 30_000,
    };

    const resolve = options.lookup ?? dns.lookup;
    this.#resolve = resolve;
    const pinned = options.pinnedTls;
    const pin = pinned ? new URL(pinned.origin) : null;
    if (pin && (pin.protocol !== "https:" || pin.origin !== pinned?.origin || options.proxy))
      throw new Error("Pinned TLS requires a direct HTTPS origin");
    this.#pinnedOrigin = pin?.origin ?? null;
    if (options.proxy) {
      const parsed = parseOutboundProxy(options.proxy.url);
      const username = options.proxy.username ?? parsed.username;
      const password = options.proxy.password ?? parsed.password;
      this.#proxy = { ...parsed, policy: options.proxy.proxyPolicy };
      // The proxy connection itself is dialed with the PROXY policy's filtered lookup.
      const proxyLookup = policyLookup(options.proxy.proxyPolicy, resolve);
      if (parsed.scheme === "socks5") {
        this.#agent = new Socks5ProxyAgent(parsed.url, {
          ...(username ? { username } : {}),
          ...(password ? { password } : {}),
          connect: buildConnector({ lookup: proxyLookup, timeout: 10_000 } as buildConnector.BuildOptions),
        });
      } else {
        this.#agent = new ProxyAgent({
          uri: parsed.url,
          // CONNECT for every target, so request headers only ever travel inside the tunnel
          proxyTunnel: true,
          ...(username
            ? { token: `Basic ${Buffer.from(`${username}:${password ?? ""}`).toString("base64")}` }
            : {}),
          proxyTls: { lookup: proxyLookup } as buildConnector.BuildOptions,
        });
      }
    } else {
      this.#proxy = null;
      const fingerprint = pinned ? new X509Certificate(pinned.pem).fingerprint256 : null;
      this.#agent = new Agent({
        connect: {
          lookup: policyLookup(this.#policy, resolve),
          ...(pinned ? {
            ca: pinned.pem,
            checkServerIdentity: (hostname, cert) => checkServerIdentity(hostname, cert) ??
              (cert.fingerprint256 === fingerprint ? undefined : new Error("The TLS certificate does not match the pinned service")),
          } : {}),
        },
      });
    }
  }

  withPinnedTls(origin: string, pem: string): SafeHttpClient {
    return new SafeHttpClient({
      ...this.#defaults, allowPrivateHosts: this.#policy.allowPrivateHosts, userAgent: this.#userAgent,
      lookup: this.#resolve, breakerNeutralStatuses: [...this.#breakerNeutral], pinnedTls: { origin, pem },
    });
  }

  /** The proxy this client routes through, without credentials (for status/redacted views). */
  get proxyUrl(): string | null {
    return this.#proxy?.url ?? null;
  }

  /**
   * A proxy resolves the destination itself, so the dial-time filter never sees its addresses.
   * Refuse a proxy that is a private literal outside its policy, and a destination name that
   * resolves to ANY private address unless this client's policy allowlists it.
   */
  async #assertProxiedTarget(url: URL): Promise<void> {
    const proxy = this.#proxy;
    if (!proxy) return;
    if (net.isIP(proxy.hostname) && isPrivateAddress(proxy.hostname) && !isHostAllowlisted(proxy.hostname, proxy.policy))
      throw new BlockedTargetError(proxy.hostname, "proxy is a private address that is not allowlisted");
    const bare = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (net.isIP(bare) || isHostAllowlisted(bare, this.#policy)) return; // literals: assertSafeUrl
    if (bare === "localhost" || bare.endsWith(".localhost"))
      throw new BlockedTargetError(bare, "localhost is not reachable through a proxy");
    const addresses = await new Promise<dns.LookupAddress[]>((resolve, reject) => {
      this.#resolve(bare, { all: true }, (err, result) => {
        if (err) reject(err);
        else resolve(Array.isArray(result) ? result : [result as unknown as dns.LookupAddress]);
      });
    }).catch((err: unknown) => {
      throw new HttpRequestError(`Proxy target ${bare} could not be resolved`, redactUrl(url), undefined, { cause: err });
    });
    if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address)))
      throw new BlockedTargetError(bare, "resolves to a private address; refusing to reach it through a proxy");
  }

  async request(rawUrl: string | URL, options: SafeRequestOptions = {}): Promise<SafeResponse> {
    return this.#request(rawUrl, options);
  }

  /** Streams into a new scratch file; never overwrites an existing destination. */
  async downloadToFile(rawUrl: string | URL, destination: string, options: SafeDownloadOptions = {}): Promise<SafeDownloadResponse> {
    const { resumeAttempts = 0, ...request } = options;
    let resumed = 0;
    let resumeFrom: number | undefined;
    let validator: string | undefined;
    for (;;) {
      try {
        const res = await this.#request(rawUrl, {
          ...request,
          destination,
          keepPartial: resumed < resumeAttempts,
          ...(resumeFrom !== undefined && validator
            ? {
                resumeFrom,
                resumeValidator: validator,
                headers: { ...request.headers, range: `bytes=${resumeFrom}-`, "if-range": validator },
              }
            : {}),
        });
        if (res.statusCode < 200 || res.statusCode >= 300) {
          if (resumeFrom !== undefined) await rm(destination, { force: true });
          throw new HttpRequestError(`Download returned HTTP ${res.statusCode}`, redactUrl(res.url), res.statusCode);
        }
        return {
          statusCode: res.statusCode === 206 ? 200 : res.statusCode,
          headers: res.headers,
          url: res.url,
          bytesWritten: res.bytesWritten,
          ...(resumed ? { resumed } : {}),
        };
      } catch (err) {
        const partial = err instanceof HttpRequestError ? err.partialBytes : undefined;
        if (partial === undefined || resumed >= resumeAttempts || options.signal?.aborted) {
          if (partial !== undefined || resumeFrom !== undefined) await rm(destination, { force: true });
          throw err;
        }
        // Only a strong validator proves the next range belongs to the same upload.
        const etag = (err as HttpRequestError).headers?.["etag"];
        const modified = (err as HttpRequestError).headers?.["last-modified"];
        validator =
          typeof etag === "string" && !etag.startsWith("W/")
            ? etag
            : typeof modified === "string"
              ? modified
              : undefined;
        // A dropped response can leave a zero-byte file. Retry it as a new download.
        resumeFrom = validator && partial > 0 ? partial : undefined;
        if (resumeFrom === undefined) await rm(destination, { force: true });
        resumed++;
        await sleep(this.#retryDelayMs(resumed - 1, err));
      }
    }
  }

  async #request(rawUrl: string | URL, options: DispatchOptions): Promise<DispatchResponse> {
    const method = options.method ?? "GET";
    const retries = method === "GET" || method === "HEAD" ? this.#defaults.retries : 0;

    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      options.signal?.throwIfAborted();
      try {
        return await this.#attemptWithRedirects(String(rawUrl), method, options);
      } catch (err) {
        options.signal?.throwIfAborted();
        lastError = err;
        if (err instanceof BlockedTargetError || err instanceof CircuitOpenError) throw err;
        const status = err instanceof HttpRequestError ? err.statusCode : undefined;
        // A browser-check page is never retried: the answer will not change until the operator acts.
        const challenge =
          err instanceof HttpRequestError &&
          status !== undefined &&
          detectChallenge({ status, headers: err.headers, body: err.bodyExcerpt }) !== null;
        const retryable =
          !challenge && (status === undefined || status === 429 || (status >= 502 && status <= 504));
        if (!retryable || attempt === retries) throw err;
        await sleep(this.#retryDelayMs(attempt, err));
      }
    }
    throw lastError;
  }

  #retryDelayMs(attempt: number, err: unknown): number {
    if (err instanceof HttpRequestError && err.statusCode === 429) {
      const after = Number((err as HttpRequestError & { retryAfter?: string }).retryAfter);
      if (Number.isFinite(after) && after > 0) return Math.min(after * 1000, 30_000);
    }
    return 250 * 2 ** attempt + Math.random() * 100;
  }

  async #attemptWithRedirects(
    startUrl: string,
    method: string,
    options: DispatchOptions
  ): Promise<DispatchResponse> {
    const originalOrigin = new URL(startUrl).origin;
    let url = new URL(startUrl);
    let hopOptions = options;
    let permanent = true;
    for (let hop = 0; ; hop++) {
      if (this.#pinnedOrigin && url.origin !== this.#pinnedOrigin)
        throw new BlockedTargetError(url.hostname, "outside the pinned TLS origin");
      assertSafeUrl(url, this.#policy);
      await this.#assertProxiedTarget(url);
      const res = await this.#dispatch(url, method, hopOptions);
      if (options.redirect === "manual") return res;
      if (res.statusCode >= 300 && res.statusCode < 400) {
        const location = res.headers["location"];
        // A 3xx without a Location header is not a redirect we can follow — return it as-is
        // and let the caller interpret the status.
        // An empty Location resolves to the same URL and would loop until "too many redirects".
        if (typeof location !== "string" || location.trim() === "")
          return { ...res, permanentRedirect: res.statusCode === 304 && hop > 0 && permanent };
        if (hop >= this.#defaults.maxRedirects) {
          throw new HttpRequestError(`Too many redirects for ${redactUrl(startUrl)}`, redactUrl(startUrl));
        }
        permanent &&= res.statusCode === 301 || res.statusCode === 308;
        url = new URL(location, url);
        if (
          options.redirect === "capture-magnet" &&
          method === "GET" &&
          !options.destination &&
          url.protocol === "magnet:" &&
          [301, 302, 303, 307, 308].includes(res.statusCode)
        )
          return res;
        // Credential firewall (matches curl/fetch): the moment the chain leaves the origin the
        // caller addressed, drop credential-class headers for that hop AND every hop after it —
        // even one that bounces back to the original origin, since an attacker-controlled hop
        // already sat in the middle. Same-origin chains keep all headers. Method/body semantics
        // are deliberately untouched here (303 POST→GET conversion is out of scope).
        if (url.origin !== originalOrigin && hopOptions.headers) {
          hopOptions = { ...hopOptions, headers: stripCredentialHeaders(hopOptions.headers) };
        }
        continue;
      }
      return { ...res, permanentRedirect: hop > 0 && permanent };
    }
  }

  async #dispatch(url: URL, method: string, options: DispatchOptions): Promise<DispatchResponse> {
    const origin = url.origin;
    this.#checkBreaker(origin);
    await this.#acquireHost(url.host);
    try {
      const timeoutMs = options.timeoutMs ?? this.#defaults.timeoutMs;
      const maxBytes = options.maxResponseBytes ?? this.#defaults.maxResponseBytes;
      const signal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);

      let res;
      try {
        res = await undiciRequest(url, {
          method: method as "GET",
          headers: { "user-agent": this.#userAgent, ...options.headers },
          body: options.body ?? null,
          dispatcher: this.#agent,
          signal,
          headersTimeout: timeoutMs,
          // A streaming download stalls on idle time, not on the total deadline, so a silent
          // connection becomes a resumable body failure instead of waiting out the whole budget.
          bodyTimeout: options.destination ? Math.min(timeoutMs, DOWNLOAD_IDLE_MS) : timeoutMs,
        });
      } catch (err) {
        // The caller giving up says nothing about the origin: five cancelled requests to a healthy
        // host used to open its circuit for half a minute.
        if (options.signal?.aborted) this.#releaseProbe(origin);
        else this.#recordFailure(origin);
        const cause = unwrapCause(err);
        if (cause instanceof BlockedTargetError) throw cause;
        throw new HttpRequestError(
          `Request to ${redactUrl(url)} failed: ${(err as Error).message}`,
          redactUrl(url),
          undefined,
          { cause: err }
        );
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let output: FileHandle | undefined;
      const streamToFile = options.destination !== undefined && res.statusCode >= 200 && res.statusCode < 300;
      // 206 continues the partial file only for exactly the range asked; anything else restarts it.
      let offset0 = 0;
      if (streamToFile && res.statusCode === 206) {
        const range = res.headers["content-range"];
        if (
          options.resumeFrom === undefined ||
          typeof range !== "string" ||
          !range.startsWith(`bytes ${options.resumeFrom}-`)
        ) {
          res.body.destroy();
          this.#recordFailure(origin);
          throw new HttpRequestError(`Unexpected partial content from ${redactUrl(url)}`, redactUrl(url), 206);
        }
        // A server or proxy that ignores If-Range still answers 206; the validator must match.
        const etag = res.headers["etag"];
        const modified = res.headers["last-modified"];
        if (options.resumeValidator !== etag && options.resumeValidator !== modified) {
          res.body.destroy();
          this.#recordFailure(origin);
          throw new HttpRequestError(`Resumed content of ${redactUrl(url)} changed upstream`, redactUrl(url), 206);
        }
        offset0 = options.resumeFrom;
      }
      const bodyLimit = streamToFile || !options.destination ? maxBytes : Math.min(maxBytes, this.#defaults.maxResponseBytes);
      let tooLarge = false;
      let writeFailed = false;
      // Bytes actually on disk: a failed write must never advance the resume offset.
      let written = 0;
      try {
        if (streamToFile)
          output = await open(options.destination!, options.resumeFrom === undefined ? "wx" : offset0 ? "a" : "w");
        total = offset0;
        written = offset0;
        for await (const chunk of res.body) {
          total += (chunk as Buffer).length;
          if (total > bodyLimit) {
            tooLarge = true;
            res.body.destroy();
            this.#recordFailure(origin);
            throw new HttpRequestError(
              `Response from ${redactUrl(url)} exceeded ${bodyLimit} bytes`,
              redactUrl(url),
              res.statusCode
            );
          }
          if (output) {
            const buffer = chunk as Buffer;
            let offset = 0;
            try {
              while (offset < buffer.length) {
                const { bytesWritten } = await output.write(buffer, offset, buffer.length - offset);
                if (bytesWritten === 0) throw new Error("Download file write made no progress");
                offset += bytesWritten;
                written += bytesWritten;
              }
            } catch (writeError) {
              writeFailed = true;
              throw writeError;
            }
          } else chunks.push(chunk as Buffer);
        }
      } catch (err) {
        res.body.destroy();
        // A mid-body network failure (including a stall) keeps the bytes for a ranged resume; a
        // caller abort, a size-limit breach or a local write failure never does.
        const keep =
          Boolean(output) &&
          options.keepPartial === true &&
          !tooLarge &&
          !writeFailed &&
          !options.signal?.aborted;
        if (output) {
          await output.close();
          output = undefined;
          if (!keep) await rm(options.destination!, { force: true });
        }
        if (err instanceof HttpRequestError) throw err;
        this.#recordFailure(origin);
        const failure = new HttpRequestError(
          `Reading body from ${redactUrl(url)} failed: ${(err as Error).message}`,
          redactUrl(url),
          res.statusCode,
          { cause: err }
        );
        if (keep) {
          failure.partialBytes = written;
          failure.headers = res.headers as HttpRequestError["headers"];
        }
        throw failure;
      } finally {
        await output?.close();
      }

      const body = Buffer.concat(chunks);
      if (res.statusCode >= 400) {
        // A neutral status proves the origin answered; it closes a half-open probe like a success.
        if (this.#breakerNeutral.has(res.statusCode)) this.#recordSuccess(origin);
        else this.#recordFailure(origin);
        const error = new HttpRequestError(
          `HTTP ${res.statusCode} from ${redactUrl(url)}`,
          redactUrl(url),
          res.statusCode
        ) as HttpRequestError & { retryAfter?: string };
        error.headers = res.headers as HttpRequestError["headers"];
        attachBodyExcerpt(error, body);
        const retryAfter = res.headers["retry-after"];
        if (typeof retryAfter === "string") error.retryAfter = retryAfter;
        throw error;
      }

      this.#recordSuccess(origin);
      return {
        statusCode: res.statusCode,
        headers: res.headers as SafeResponse["headers"],
        body,
        bytesWritten: total,
        url: url.toString(),
        text: () => body.toString("utf8"),
        json: () => JSON.parse(body.toString("utf8")) as unknown,
      };
    } finally {
      this.#releaseHost(url.host);
    }
  }

  #checkBreaker(origin: string): void {
    const b = this.#breakers.get(origin);
    if (!b || b.openedAt === null) return;
    const elapsed = Date.now() - b.openedAt;
    if (elapsed < this.#defaults.breakerCooldownMs) throw new CircuitOpenError(origin);
    if (b.halfOpenProbe) throw new CircuitOpenError(origin);
    b.halfOpenProbe = true; // this request becomes the probe
  }

  /** Ends a half-open probe without counting it either way. */
  #releaseProbe(origin: string): void {
    const b = this.#breakers.get(origin);
    if (b) b.halfOpenProbe = false;
  }

  #recordFailure(origin: string): void {
    const b = this.#breakers.get(origin) ?? { consecutiveFailures: 0, openedAt: null, halfOpenProbe: false };
    b.consecutiveFailures++;
    b.halfOpenProbe = false;
    if (b.consecutiveFailures >= this.#defaults.breakerThreshold) b.openedAt = Date.now();
    this.#breakers.set(origin, b);
  }

  #recordSuccess(origin: string): void {
    this.#breakers.delete(origin);
  }

  async #acquireHost(host: string): Promise<void> {
    const q = this.#hostQueues.get(host) ?? { active: 0, waiters: [] };
    this.#hostQueues.set(host, q);
    if (q.active < this.#defaults.maxConcurrencyPerHost) {
      q.active++;
      return;
    }
    await new Promise<void>((resolve) => q.waiters.push(resolve));
    q.active++;
  }

  #releaseHost(host: string): void {
    const q = this.#hostQueues.get(host);
    if (!q) return;
    q.active--;
    const next = q.waiters.shift();
    if (next) next();
    if (q.active === 0 && q.waiters.length === 0) this.#hostQueues.delete(host);
  }

  async close(): Promise<void> {
    await this.#agent.close();
  }
}

function unwrapCause(err: unknown): unknown {
  let current = err;
  for (let i = 0; i < 5 && current instanceof Error && current.cause; i++) current = current.cause;
  return current;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

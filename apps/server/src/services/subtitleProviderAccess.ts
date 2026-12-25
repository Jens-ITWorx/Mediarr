import { createHash } from "node:crypto";
import type { SecretBox } from "@mediarr/config";
import type { Db } from "@mediarr/database";
import {
  BlockedTargetError,
  HttpRequestError,
  SafeHttpClient,
  type HttpRequester,
  type SafeHttpClientOptions,
  type TargetPolicy,
} from "@mediarr/networking";
import type {
  ProviderHealthRegistry,
  SubtitleProviderAdapter,
  SubtitleProviderDescriptor,
} from "@mediarr/subtitles";
import { openSettings } from "./secret-fields.js";

/**
 * Per-subtitle-provider access (master TODO 186, owner decision 2026-10-28): an optional HTTP(S)/
 * SOCKS5 proxy and an optional owner-supplied cookie, both stored inside the provider's sealed
 * settings blob. No anti-captcha service is integrated — deliberately.
 *
 * Stored keys (secret-looking names are sealed by `sealSettings`, see SECRET_KEY_RE):
 * - `proxyUrl`        credential-free `scheme://host:port` (the redacted view shown to admins)
 * - `proxySecret`     JSON `{ username, password }` — sealed
 * - `cookie`          the cookie header value — sealed
 * - `cookieUpdatedAt` ISO timestamp of the last cookie change — sealed with it (key contains "cookie")
 * - `accountSecret`   JSON `{ username, password }` of a provider account (OpenSubtitles login) —
 *                     sealed and never returned, not even the username
 */
export interface SubtitleProviderSettings {
  apiKey?: string;
  baseUrl?: string;
  proxyUrl?: string;
  proxySecret?: string;
  accountSecret?: string;
  cookie?: string;
  cookieUpdatedAt?: string;
  /**
   * ST075: when the pasted cookie expires. Deliberately NOT named after the cookie so it stays a
   * readable (unsealed) date: the expiry is not a secret and the health sweep reads it without the
   * secrets key.
   */
  accessExpiresAt?: string;
  /** ST075: "operator" (typed by the admin) or "token" (read from a signed token inside the cookie) */
  accessExpirySource?: string;
  [key: string]: unknown;
}

export interface ProxyCredentials {
  username?: string;
  password?: string;
}

export function readProxySecret(settings: SubtitleProviderSettings): ProxyCredentials {
  if (typeof settings.proxySecret !== "string" || !settings.proxySecret) return {};
  try {
    const parsed = JSON.parse(settings.proxySecret) as ProxyCredentials;
    return {
      ...(typeof parsed.username === "string" && parsed.username
        ? { username: parsed.username }
        : {}),
      ...(typeof parsed.password === "string" && parsed.password
        ? { password: parsed.password }
        : {}),
    };
  } catch {
    return {};
  }
}

/** The provider account (both fields, or none); a value that cannot be read counts as none. */
export function readAccountSecret(
  settings: SubtitleProviderSettings
): { username: string; password: string } | null {
  if (typeof settings.accountSecret !== "string" || !settings.accountSecret) return null;
  try {
    const parsed = JSON.parse(settings.accountSecret) as { username?: unknown; password?: unknown };
    return typeof parsed.username === "string" && parsed.username &&
      typeof parsed.password === "string" && parsed.password
      ? { username: parsed.username, password: parsed.password }
      : null;
  } catch {
    return null;
  }
}

/** A sealed envelope (or anything that is not plain text) is never a displayable value. */
const SEALED_PREFIX = "enc:v1:";
const plainValue = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && !value.startsWith(SEALED_PREFIX) ? value : null;

/**
 * The admin view: never the cookie, never proxy credentials — only that they exist. Settings the
 * key could not open still report presence, but a sealed value is never shown (null instead).
 */
export function providerAccessView(settings: SubtitleProviderSettings) {
  const credentials = readProxySecret(settings);
  const proxyUrl = plainValue(settings.proxyUrl);
  return {
    proxy:
      typeof settings.proxyUrl === "string" && settings.proxyUrl
        ? {
            url: proxyUrl,
            authConfigured: Boolean(credentials.username || credentials.password),
          }
        : null,
    // only whether an account is stored: neither the username nor the password is ever returned
    account: {
      configured: typeof settings.accountSecret === "string" && settings.accountSecret.length > 0,
    },
    cookie: {
      configured: typeof settings.cookie === "string" && settings.cookie.length > 0,
      updatedAt: plainValue(settings.cookieUpdatedAt),
      expiresAt: validDate(settings.accessExpiresAt),
      expirySource:
        validDate(settings.accessExpiresAt) &&
        (settings.accessExpirySource === "operator" || settings.accessExpirySource === "token")
          ? settings.accessExpirySource
          : null,
    },
  };
}

const validDate = (value: unknown): string | null =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;

/**
 * ST075: a Cookie header carries no expiry of its own. Many sites put a signed token (JWT) in a
 * cookie value; its `exp` claim is the moment the session ends. Returns the earliest such moment,
 * or null when no value is a readable token — then only the date an admin types is known.
 */
export function cookieTokenExpiry(cookieHeader: string): string | null {
  let earliest: number | null = null;
  for (const part of cookieHeader.split(";")) {
    const value = part.slice(part.indexOf("=") + 1).trim();
    const pieces = value.split(".");
    if (pieces.length !== 3 || pieces.some((piece) => !/^[A-Za-z0-9_-]+$/.test(piece))) continue;
    try {
      const header = JSON.parse(Buffer.from(pieces[0]!, "base64url").toString("utf8")) as {
        alg?: unknown;
      };
      if (typeof header?.alg !== "string") continue;
      const payload = JSON.parse(Buffer.from(pieces[1]!, "base64url").toString("utf8")) as {
        exp?: unknown;
      };
      if (typeof payload?.exp !== "number" || !Number.isFinite(payload.exp)) continue;
      const at = payload.exp * 1000;
      if (at > 0 && at < 8.64e15 && (earliest === null || at < earliest)) earliest = at;
    } catch {
      continue;
    }
  }
  return earliest === null ? null : new Date(earliest).toISOString();
}

/** ST075: warn this long before a pasted cookie expires ("a day ahead"). */
export const COOKIE_EXPIRY_WARNING_MS = 24 * 60 * 60 * 1000;

export type CookieExpiryState = "unknown" | "ok" | "soon" | "expired";

export function cookieExpiryState(expiresAt: string | null | undefined, now: Date): CookieExpiryState {
  const at = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (!Number.isFinite(at)) return "unknown";
  const left = at - now.getTime();
  return left <= 0 ? "expired" : left <= COOKIE_EXPIRY_WARNING_MS ? "soon" : "ok";
}

type ProviderStatusSnapshot = ReturnType<ProviderHealthRegistry["snapshot"]>;

/** Generic, host-free wording for a provider failure shown to a non-admin. */
export const PROVIDER_STATUS_MESSAGES = {
  challenge: "The provider asked for a browser check; an administrator needs to refresh its access.",
  throttled: "The provider is cooling down after failed requests and will be retried automatically.",
  error: "The last request to the provider failed.",
} as const;

/**
 * The health status shown on the provider list. The raw last error (an upstream or proxy message
 * that can name the proxy host or address) is for admins only; everyone else gets a generic message
 * for its kind.
 */
export function providerStatusView(status: ProviderStatusSnapshot, admin: boolean): ProviderStatusSnapshot {
  if (admin || status.lastError === null) return status;
  const kind =
    status.state === "challenge" || status.challenge
      ? "challenge"
      : status.state === "cooling_down"
        ? "throttled"
        : "error";
  return { ...status, lastError: PROVIDER_STATUS_MESSAGES[kind] };
}

/** A cached proxied client and the proxy settings it was built from. */
interface ProxiedClientCacheEntry {
  fingerprint: string;
  client: SafeHttpClient;
}

/**
 * One SafeHttpClient per proxied provider, rebuilt only when that provider's proxy changes, so a
 * search does not open a fresh proxy agent every time and stale agents are closed.
 */
export class SubtitleProviderHttp {
  readonly #cache = new Map<string, ProxiedClientCacheEntry>();

  constructor(
    private readonly publicHttp: HttpRequester,
    /** deployment allowlist (MEDIARR_ALLOW_PRIVATE_HOSTS): applies to the PROXY host only */
    private readonly proxyPolicy: TargetPolicy,
    /** test hook (e.g. a deterministic resolver); production passes nothing */
    private readonly clientOptions: Pick<
      SafeHttpClientOptions,
      "lookup" | "retries" | "timeoutMs"
    > = {}
  ) {}

  forProvider(key: string, settings: SubtitleProviderSettings): HttpRequester {
    const proxyUrl = typeof settings.proxyUrl === "string" ? settings.proxyUrl : "";
    if (!proxyUrl) {
      this.#drop(key);
      return this.publicHttp;
    }
    const credentials = readProxySecret(settings);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([proxyUrl, credentials.username ?? "", credentials.password ?? ""]))
      .digest("hex");
    const cached = this.#cache.get(key);
    if (cached?.fingerprint === fingerprint) return cached.client;
    this.#drop(key);
    const client = new SafeHttpClient({
      ...this.clientOptions,
      // the destination stays public-only, exactly like the unproxied provider client
      allowPrivateHosts: [],
      proxy: { url: proxyUrl, ...credentials, proxyPolicy: this.proxyPolicy },
    });
    this.#cache.set(key, { fingerprint, client });
    return client;
  }

  #drop(key: string): void {
    const cached = this.#cache.get(key);
    if (!cached) return;
    this.#cache.delete(key);
    void cached.client.close().catch(() => undefined);
  }

  async close(): Promise<void> {
    const entries = [...this.#cache.values()];
    this.#cache.clear();
    await Promise.all(entries.map((entry) => entry.client.close().catch(() => undefined)));
  }
}

export interface BuiltSubtitleProvider {
  adapter: SubtitleProviderAdapter;
  proxyUrl: string | null;
  cookieConfigured: boolean;
}

/** Builds the adapter for one configured row with its proxy and cookie applied; null = unusable. */
export async function buildSubtitleProvider(
  row: { kind: string; settings: string },
  secretBox: SecretBox | undefined,
  http: SubtitleProviderHttp
): Promise<BuiltSubtitleProvider | null> {
  const {
    OpenSubtitlesAdapter,
    GestdownAdapter,
    PodnapisiAdapter,
    ProviderAccessHttp,
    subtitleProviderDescriptor,
  } = await import("@mediarr/subtitles");
  const descriptor: SubtitleProviderDescriptor | null = subtitleProviderDescriptor(row.kind);
  if (!descriptor) return null;
  const settings = openSettings(row.settings, secretBox) as SubtitleProviderSettings;
  const baseUrl =
    typeof settings.baseUrl === "string" && settings.baseUrl ? settings.baseUrl : undefined;
  const cookie = typeof settings.cookie === "string" && settings.cookie ? settings.cookie : null;
  let transport: HttpRequester;
  try {
    transport = http.forProvider(row.kind, settings);
  } catch {
    // an unusable stored proxy never falls back to a direct (unproxied) connection
    return null;
  }
  const access = new ProviderAccessHttp(transport, {
    provider: row.kind,
    baseUrl:
      row.kind === "opensubtitles"
        ? descriptor.defaultBaseUrl
        : (baseUrl ?? descriptor.defaultBaseUrl),
    cookie,
  });
  let adapter: SubtitleProviderAdapter;
  if (row.kind === "opensubtitles") {
    if (!settings.apiKey) return null;
    adapter = new OpenSubtitlesAdapter(access, {
      apiKey: settings.apiKey,
      account: readAccountSecret(settings),
    });
  } else if (row.kind === "gestdown") {
    adapter = new GestdownAdapter(access, baseUrl ? { baseUrl } : {});
  } else if (row.kind === "podnapisi") {
    adapter = new PodnapisiAdapter(access, baseUrl ? { baseUrl } : {});
  } else return null;
  return {
    adapter,
    proxyUrl: typeof settings.proxyUrl === "string" && settings.proxyUrl ? settings.proxyUrl : null,
    cookieConfigured: cookie !== null,
  };
}

export type SubtitleProviderTestOutcome =
  | "ok"
  | "challenge"
  | "proxy_error"
  | "blocked"
  | "http_error"
  | "error"
  | "not_configured"
  | "rate_limited";

export interface SubtitleProviderTestResult {
  key: string;
  ok: boolean;
  outcome: SubtitleProviderTestOutcome;
  message: string;
  proxy: { used: boolean; url: string | null };
  cookie: { configured: boolean };
  candidates: number;
  durationMs: number;
  status: ReturnType<ProviderHealthRegistry["snapshot"]>;
}

/** Minimum gap between two operator tests of the same provider; a test is one probe, not a loop. */
export const SUBTITLE_PROVIDER_TEST_INTERVAL_MS = 15_000;

function statusOf(err: unknown): number | undefined {
  if (err instanceof HttpRequestError) return err.statusCode;
  const status = (err as { status?: unknown })?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * One probe search through the provider's configured access. It runs even during a cooldown (an
 * explicit operator action, rate limited per provider) and records its outcome in the shared
 * health registry, so a successful test after refreshing the cookie clears the challenge state.
 */
export async function testSubtitleProvider(args: {
  key: string;
  db: Db;
  secretBox: SecretBox | undefined;
  http: SubtitleProviderHttp;
  health: ProviderHealthRegistry;
  lastTests: Map<string, number>;
  now?: () => number;
}): Promise<SubtitleProviderTestResult> {
  const { ProviderChallengeError, subtitleProviderDescriptor } = await import("@mediarr/subtitles");
  const now = args.now ?? Date.now;
  const descriptor = subtitleProviderDescriptor(args.key);
  const row = await args.db
    .selectFrom("subtitle_providers")
    .select(["kind", "settings"])
    .where("kind", "=", args.key)
    .executeTakeFirst();
  const started = now();
  const base = (
    outcome: SubtitleProviderTestOutcome,
    message: string,
    extra: Partial<SubtitleProviderTestResult> = {}
  ): SubtitleProviderTestResult => ({
    key: args.key,
    ok: outcome === "ok",
    outcome,
    message,
    proxy: { used: false, url: null },
    cookie: { configured: false },
    candidates: 0,
    durationMs: now() - started,
    status: args.health.snapshot(args.key),
    ...extra,
  });
  const built = row ? await buildSubtitleProvider(row, args.secretBox, args.http) : null;
  if (!descriptor || !built)
    return base(
      "not_configured",
      `${descriptor?.label ?? args.key} is not configured (an API key may be missing)`
    );
  const access = {
    proxy: { used: built.proxyUrl !== null, url: built.proxyUrl },
    cookie: { configured: built.cookieConfigured },
  };
  const last = args.lastTests.get(args.key);
  if (last !== undefined && now() - last < SUBTITLE_PROVIDER_TEST_INTERVAL_MS)
    return base(
      "rate_limited",
      `${descriptor.label} was tested less than ${SUBTITLE_PROVIDER_TEST_INTERVAL_MS / 1000} seconds ago; wait before testing again`,
      access
    );
  args.lastTests.set(args.key, now());

  const episodic = !descriptor.capabilities.movies;
  try {
    const candidates = await built.adapter.search(
      episodic
        ? { mediaTitle: "The Simpsons", season: 1, episode: 1, languages: ["en"] }
        : { mediaTitle: "The Matrix", languages: ["en"] }
    );
    args.health.recordSuccess(args.key);
    return base(
      "ok",
      `${descriptor.label} answered the probe search (${candidates.length} candidates)`,
      {
        ...access,
        candidates: candidates.length,
      }
    );
  } catch (err) {
    args.health.recordFailure(args.key, err);
    const viaProxy = built.proxyUrl ? ` through the proxy ${built.proxyUrl}` : "";
    if (err instanceof ProviderChallengeError) return base("challenge", err.message, access);
    if (err instanceof BlockedTargetError)
      return base(
        "blocked",
        `Mediarr's outbound policy refused the request${viaProxy}: ${err.message}. A LAN proxy must be listed in MEDIARR_ALLOW_PRIVATE_HOSTS; the provider itself must be a public address.`,
        access
      );
    const status = statusOf(err);
    const message = (err as Error).message ?? String(err);
    if (built.proxyUrl && (status === undefined || status === 407 || /proxy|socks/i.test(message)))
      return base(
        "proxy_error",
        `Could not reach ${descriptor.label}${viaProxy}: ${message}`,
        access
      );
    if (status !== undefined)
      return base("http_error", `${descriptor.label} answered HTTP ${status}${viaProxy}`, access);
    return base("error", `${descriptor.label} probe failed${viaProxy}: ${message}`, access);
  }
}

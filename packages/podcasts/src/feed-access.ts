import type { HttpRequester } from "@mediarr/networking";

/**
 * Feed access shared by the subscribe/preview routes and the monitor provider (master TODO
 * 115–117): conditional requests (ETag / Last-Modified → 304 = nothing new), redirect
 * detection (the final URL after a move is reported so the subscription can follow it without
 * losing its identity), and HTTP basic auth for private feeds. Credentials never live in the
 * stored feed URL: a `https://user:pass@host/feed` URL is split on subscribe and the secret is
 * sealed in its own column.
 */
export interface FeedAuth {
  username: string;
  password: string;
}

export interface FeedConditional {
  etag: string | null;
  lastModified: string | null;
}

export interface FeedFetchResult {
  /** 304 — the feed is unchanged since the stored validators */
  notModified: boolean;
  xml: string;
  etag: string | null;
  lastModified: string | null;
  /** the URL that actually served the feed (differs from the request URL after a redirect) */
  finalUrl: string;
  redirected: boolean;
  /** A subscription move requires explicit evidence that every followed hop was permanent. */
  permanentRedirect: boolean;
  /** Stored credentials belong to the requested origin, never the new feed origin. */
  clearAuth: boolean;
}

/** Splits `https://user:pass@host/…` into a credential-free URL and its basic-auth pair. */
export function splitFeedCredentials(rawUrl: string): { url: string; auth: FeedAuth | null } {
  const u = new URL(rawUrl);
  if (!u.username && !u.password) return { url: rawUrl, auth: null };
  const auth = { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
  u.username = "";
  u.password = "";
  return { url: u.toString(), auth };
}

export function feedHeaders(options: { conditional?: FeedConditional | null; auth?: FeedAuth | null }): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/rss+xml, application/xml, text/xml, */*" };
  if (options.conditional?.etag) headers["if-none-match"] = options.conditional.etag;
  if (options.conditional?.lastModified) headers["if-modified-since"] = options.conditional.lastModified;
  if (options.auth) headers.authorization = `Basic ${Buffer.from(`${options.auth.username}:${options.auth.password}`, "utf8").toString("base64")}`;
  return headers;
}

function header(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const v = headers[name];
  if (Array.isArray(v)) return v[0] ?? null;
  return typeof v === "string" && v ? v : null;
}

export async function fetchFeed(
  http: HttpRequester,
  url: string,
  options: { conditional?: FeedConditional | null; auth?: FeedAuth | null; signal?: AbortSignal } = {}
): Promise<FeedFetchResult> {
  const res = await http.request(url, { method: "GET", headers: feedHeaders(options), ...(options.signal ? { signal: options.signal } : {}) });
  const finalUrl = res.url || url;
  const redirected = normalize(finalUrl) !== normalize(url);
  const permanentRedirect = redirected && res.permanentRedirect === true;
  const clearAuth = permanentRedirect && new URL(finalUrl).origin !== new URL(url).origin;
  if (res.statusCode === 304) {
    return { notModified: true, xml: "", etag: options.conditional?.etag ?? null, lastModified: options.conditional?.lastModified ?? null, finalUrl, redirected, permanentRedirect, clearAuth };
  }
  return {
    notModified: false,
    xml: res.text(),
    etag: header(res.headers, "etag"),
    lastModified: header(res.headers, "last-modified"),
    finalUrl,
    redirected,
    permanentRedirect,
    clearAuth,
  };
}

function normalize(u: string): string {
  try {
    const parsed = new URL(u);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return u;
  }
}

import type { ListSourcesTable } from "@mediarr/database";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import type { ListSourceAdapter, RemoteListItem } from "./lists.js";

const API = "https://api.letterboxd.com/api/v0";
const MAX_ITEMS = 5000;
const LID = /^[A-Za-z0-9]{1,128}$/;

/** Public API application credentials, never a member authorization/refresh token. */
export interface LetterboxdPublicCredentials {
  clientId: string;
  clientSecret: string;
}

/** Only the public, unfiltered watchlist URL is accepted; no diary/RSS substitution. */
export function letterboxdWatchlistProfile(raw: string): string {
  const url = new URL(raw);
  if (url.origin !== "https://letterboxd.com" || url.username || url.password || url.search || url.hash ||
      !/^\/[A-Za-z0-9_]{1,64}\/watchlist\/?$/.test(url.pathname)) {
    throw new Error("Use an unfiltered https://letterboxd.com/member/watchlist/ URL");
  }
  return `https://letterboxd.com/${url.pathname.split("/")[1]!}/`;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Letterboxd returned an invalid JSON object");
  }
  return value as Record<string, unknown>;
}

function checked(response: SafeResponse, expectedUrl: string, json: boolean): SafeResponse {
  // Manual redirects are essential: a bearer token must never follow a supplied target.
  if (response.statusCode !== 200 || response.url !== expectedUrl) {
    throw new Error(`Letterboxd public source unavailable (HTTP ${response.statusCode})`);
  }
  if (json && !/^application\/json(?:\s*;|$)/i.test(String(response.headers["content-type"] ?? ""))) {
    throw new Error("Letterboxd returned a web page instead of API JSON");
  }
  return response;
}

/**
 * Official contract: https://api-docs.letterboxd.com/ (OAuth2 Client Credentials,
 * HEAD x-letterboxd-identifier, GET /member/{id}/watchlist, FilmsResponse).
 *
 * The list engine treats a returned array as COMPLETE and may mark missing entries absent.
 * Consequently every page must succeed within this bounded fetch before anything is returned.
 * API application access is granted by Letterboxd; public website access alone is insufficient.
 */
export class LetterboxdWatchlistAdapter implements ListSourceAdapter {
  readonly kind = "letterboxd-watchlist";

  constructor(
    private readonly http: HttpRequester,
    private readonly credentials: () => Promise<LetterboxdPublicCredentials | null>,
  ) {}

  async fetchItems(source: ListSourcesTable): Promise<RemoteListItem[]> {
    const signal = AbortSignal.timeout(60_000);
    if (source.domain !== "movie" || !source.url) throw new Error("Letterboxd watchlists require a movie source URL");
    const profileUrl = letterboxdWatchlistProfile(source.url);
    const credentials = await this.credentials();
    if (!credentials?.clientId || !credentials.clientSecret || credentials.clientId.length > 4096 ||
        credentials.clientSecret.length > 4096) {
      throw new Error("Letterboxd approved API application credentials are required");
    }
    const profile = checked(await this.http.request(profileUrl, {
      method: "HEAD", redirect: "manual", maxResponseBytes: 1024, timeoutMs: 15_000, signal,
    }), profileUrl, false);
    const memberId = profile.headers["x-letterboxd-identifier"];
    if (typeof memberId !== "string" || !LID.test(memberId)) {
      throw new Error("Letterboxd profile has no verified member identifier");
    }
    const tokenUrl = `${API}/auth/token`;
    const token = object(checked(await this.http.request(tokenUrl, {
      method: "POST", redirect: "manual", timeoutMs: 15_000, maxResponseBytes: 16_384, signal,
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: credentials.clientId,
        client_secret: credentials.clientSecret }).toString(),
    }), tokenUrl, true).json());
    if (typeof token.access_token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(token.access_token) ||
        typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer" ||
        typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
      throw new Error("Letterboxd returned an invalid public application token");
    }
    const expiresAt = Date.now() + token.expires_in * 1000;
    const items: RemoteListItem[] = [];
    const identities = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let expectedCount: number | undefined;
    // 50 full pages, plus an optional empty terminal page. Empty cursor cycles also fail closed.
    for (let page = 0; page < 51; page++) {
      if (Date.now() >= expiresAt) throw new Error("Letterboxd public application token expired during pagination");
      const url = new URL(`${API}/member/${memberId}/watchlist`);
      url.searchParams.set("perPage", "100");
      if (cursor !== undefined) url.searchParams.set("cursor", cursor);
      const pageUrl = url.href;
      const result = object(checked(await this.http.request(pageUrl, {
        method: "GET", redirect: "manual", timeoutMs: 15_000, maxResponseBytes: 2 * 1024 * 1024, signal,
        headers: { accept: "application/json", authorization: `Bearer ${token.access_token}` },
      }), pageUrl, true).json());
      if (!Array.isArray(result.items) || result.items.length > 100) throw new Error("Invalid Letterboxd watchlist page");
      if (result.itemCount !== undefined) {
        if (!Number.isSafeInteger(result.itemCount) || (result.itemCount as number) < 0 ||
            (result.itemCount as number) > MAX_ITEMS ||
            (expectedCount !== undefined && expectedCount !== result.itemCount)) {
          throw new Error("Letterboxd watchlist count changed or exceeds 5,000 items");
        }
        expectedCount = result.itemCount as number;
      }
      for (const raw of result.items) {
        const film = object(raw);
        if (typeof film.id !== "string" || !LID.test(film.id) || identities.has(film.id) ||
            typeof film.name !== "string" || !film.name.trim() || film.name.length > 1000 ||
            (film.releaseYear != null && (!Number.isInteger(film.releaseYear) ||
              (film.releaseYear as number) < 1500 || (film.releaseYear as number) > 9999))) {
          throw new Error("Letterboxd returned duplicate or invalid film identity/title/year");
        }
        identities.add(film.id);
        items.push({ externalKey: `letterboxd:${film.id}`, title: film.name,
          ...(typeof film.releaseYear === "number" ? { year: film.releaseYear } : {}) });
        if (items.length > MAX_ITEMS) throw new Error("Letterboxd watchlist exceeds 5,000 items");
      }
      if (result.next === undefined || result.next === null || result.next === "") {
        if (expectedCount !== undefined && items.length !== expectedCount) {
          throw new Error("Letterboxd watchlist ended before its declared item count");
        }
        return items;
      }
      if (typeof result.next !== "string" || result.next.length > 4096 || cursors.has(result.next) ||
          result.items.length === 0) throw new Error("Letterboxd watchlist pagination is incomplete or cyclic");
      cursors.add(result.next);
      cursor = result.next;
    }
    throw new Error("Letterboxd watchlist pagination exceeds the bounded source budget");
  }
}

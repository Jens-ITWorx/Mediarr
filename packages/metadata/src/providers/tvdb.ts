import { createHash } from "node:crypto";
import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { CredentialMissingError, CredentialRejectedError, MetadataNoMatchError, RateLimitError } from "../governance.js";
import type { MetadataLookup, MetadataProvider, ProviderFieldValues } from "../orchestrator.js";

/**
 * TheTVDB metadata provider — an OPTIONAL secondary TV provider used for identity evidence and
 * cross-provider mapping (its `remoteIds` link a series to IMDB / TheMovieDB). Mediarr ships NO
 * bundled key: the owner supplies their own (v4 API key, plus a subscriber PIN for user-supported
 * keys). Mediarr's Movies/TV correctness must NOT depend on TVDB being configured — a missing key
 * yields CredentialMissingError (a clean skip), and the domain stays fully functional through
 * TMDB. Attribution/licensing depend on the owner's TheTVDB project tier (declared in the
 * descriptor's usage policy).
 *
 * TheTVDB v4 requires a login handshake (apikey [+ pin] -> bearer token) which this adapter caches
 * in memory and refreshes on expiry / 401.
 */

const ENDPOINT = "https://api4.thetvdb.com/v4";
const TOKEN_TTL_MS = 24 * 24 * 60 * 60 * 1000; // tokens last ~1 month; refresh well before

export class TvdbProvider implements MetadataProvider {
  readonly key = "tvdb";
  readonly domains = ["series", "anime"];
  readonly #endpoint: string;
  readonly #getApiKey: () => Promise<string | null>;
  readonly #getPin: () => Promise<string | null>;
  #token: { value: string; expiresAt: number; credentialDigest: string } | null = null;

  constructor(
    private readonly http: HttpRequester,
    opts: {
      getApiKey: () => Promise<string | null>;
      getPin?: () => Promise<string | null>;
      endpoint?: string;
    }
  ) {
    this.#endpoint = opts.endpoint ?? ENDPOINT;
    this.#getApiKey = opts.getApiKey;
    this.#getPin = opts.getPin ?? (async () => null);
  }

  async fetch(
    lookup: MetadataLookup,
    opts?: { signal?: AbortSignal }
  ): Promise<ProviderFieldValues> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tvdb");

    const id = lookup.aliasValue ?? (await this.#searchSeriesId(lookup, apiKey, opts?.signal));
    const s = await this.#authedGet<TvdbSeriesExtended>(
      `/series/${id}/extended`,
      apiKey,
      { short: "true" },
      opts?.signal
    );

    const fields: Record<string, unknown> = {};
    put(fields, "title", s.name);
    put(fields, "overview", s.overview || undefined);
    put(fields, "year", toYear(s.year ?? s.firstAired));
    put(fields, "status", s.status?.name || undefined);
    const genres = (s.genres ?? []).map((g) => g.name).filter(Boolean);
    if (genres.length > 0) fields.genres = genres;
    put(fields, "poster", s.image || undefined);
    const altTitles = (s.aliases ?? []).map((a) => a.name).filter(Boolean);
    if (altTitles.length > 0) fields.alternateTitles = dedupe(altTitles);

    const aliases = [{ namespace: "series", value: String(s.id) }];
    // remoteIds are TheTVDB's cross-provider mapping evidence (IMDB / TheMovieDB).
    for (const remote of s.remoteIds ?? []) {
      const ns = remoteNamespace(remote.sourceName);
      if (ns && remote.id) aliases.push({ namespace: ns, value: String(remote.id) });
    }
    return { fields, aliases, confidence: lookup.aliasValue ? 0.9 : 0.75 };
  }

  // -- auth + HTTP -----------------------------------------------------------

  async #searchSeriesId(
    lookup: MetadataLookup,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<string> {
    if (!lookup.title) throw new Error("tvdb: need a TheTVDB id or a title");
    const query: Record<string, string> = { query: lookup.title, type: "series" };
    if (lookup.year != null) query.year = String(lookup.year);
    const res = await this.#authedGet<TvdbSearchResult[]>(`/search`, apiKey, query, signal);
    if (!Array.isArray(res)) throw new Error("tvdb: invalid search response");
    if (res.length === 0) throw new MetadataNoMatchError("tvdb");
    const first = res[0];
    const id = first?.tvdb_id ?? first?.id;
    const normalizedId = String(id ?? "").replace(/^series-/, "");
    if (!/^[1-9]\d*$/.test(normalizedId) || !Number.isSafeInteger(Number(normalizedId)))
      throw new Error("tvdb: search result has an invalid series identifier");
    return normalizedId;
  }

  async #ensureToken(apiKey: string, signal?: AbortSignal): Promise<string> {
    const pin = await this.#getPin();
    const credentialDigest = createHash("sha256")
      .update(JSON.stringify([apiKey, pin]))
      .digest("hex");
    if (
      this.#token &&
      this.#token.credentialDigest === credentialDigest &&
      this.#token.expiresAt > Date.now()
    )
      return this.#token.value;
    const body = JSON.stringify({ apikey: apiKey, ...(pin ? { pin } : {}) });
    let res;
    try {
      res = await this.http.request(`${this.#endpoint}/login`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      // TheTVDB answers a wrong API key or PIN with 401 (sometimes 403) at login.
      if (err instanceof HttpRequestError && (err.statusCode === 401 || err.statusCode === 403))
        throw new CredentialRejectedError("tvdb");
      throw asRateLimitOrRethrow(err);
    }
    const parsed = res.json() as { data?: { token?: string } };
    const token = parsed.data?.token;
    if (typeof token !== "string" || !token.trim())
      throw new Error("tvdb: login did not return a token (check API key / PIN)");
    this.#token = { value: token, expiresAt: Date.now() + TOKEN_TTL_MS, credentialDigest };
    return token;
  }

  async #authedGet<T>(
    path: string,
    apiKey: string,
    query: Record<string, string>,
    signal?: AbortSignal
  ): Promise<T> {
    const attempt = async (
      token: string
    ): Promise<{ status: number; body: TvdbEnvelope<T> } | "reauth"> => {
      const url = new URL(`${this.#endpoint}${path}`);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      try {
        const res = await this.http.request(url.toString(), {
          method: "GET",
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          ...(signal ? { signal } : {}),
        });
        return { status: res.statusCode, body: res.json() as TvdbEnvelope<T> };
      } catch (err) {
        if (err instanceof HttpRequestError && err.statusCode === 401) return "reauth";
        throw asRateLimitOrRethrow(err);
      }
    };

    let token = await this.#ensureToken(apiKey, signal);
    let result = await attempt(token);
    if (result === "reauth") {
      this.#token = null; // token expired/invalid — force a fresh login once
      token = await this.#ensureToken(apiKey, signal);
      result = await attempt(token);
      if (result === "reauth") throw new CredentialRejectedError("tvdb");
    }
    if (result.body.status && result.body.status !== "success") {
      throw new Error(`tvdb: ${result.body.message ?? result.body.status}`);
    }
    return result.body.data as T;
  }
}

// -- helpers -----------------------------------------------------------------

function asRateLimitOrRethrow(err: unknown): unknown {
  if (err instanceof HttpRequestError && err.statusCode === 429) {
    const retryAfter = Number(err.headers?.["retry-after"]);
    return new RateLimitError("tvdb", Number.isFinite(retryAfter) ? retryAfter * 1000 : 30_000);
  }
  return err;
}
function remoteNamespace(sourceName: string | undefined): string | null {
  const s = (sourceName ?? "").toLowerCase();
  if (s.includes("imdb")) return "imdb";
  if (s.includes("themoviedb") || s === "tmdb") return "tmdb";
  return null;
}
function put(fields: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined && value !== null && value !== "") fields[key] = value;
}
function toYear(v: string | number | null | undefined): number | undefined {
  if (v == null) return undefined;
  const m = /\d{4}/.exec(String(v));
  return m ? Number(m[0]) : undefined;
}
function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

// -- TheTVDB response shapes (only fields we read) ---------------------------

interface TvdbEnvelope<T> {
  status?: string;
  message?: string;
  data?: T;
}
interface TvdbRemoteId {
  id: string;
  sourceName?: string;
}
interface TvdbSeriesExtended {
  id: number;
  name?: string;
  overview?: string;
  year?: string | number | null;
  firstAired?: string | null;
  status?: { name?: string } | null;
  image?: string | null;
  genres?: { name: string }[];
  aliases?: { language?: string; name: string }[];
  remoteIds?: TvdbRemoteId[];
}
interface TvdbSearchResult {
  tvdb_id?: string | number;
  id?: string | number;
  name?: string;
}

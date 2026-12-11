import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { SafeRequestOptions, SafeResponse } from "@mediarr/networking";

/** Opaque, account-generation-bound transport. Credentials never leave the server auth adapter. */
export interface TraktWatchlistSession<TTransaction = never> {
  readonly linkRevision: string;
  current(transaction?: TTransaction): Promise<boolean>;
  commit<T>(write: () => Promise<T>): Promise<T>;
  request(path: string, options?: SafeRequestOptions, capability?: EffectCapability): Promise<SafeResponse>;
}
export interface TraktWatchlistItem {
  kind: "movie" | "series";
  traktId: number;
  tmdbId: number | null;
  title: string;
  year: number | null;
}
export interface TraktWatchlistPage {
  items: TraktWatchlistItem[];
  page: number;
  pageCount: number;
  limit: number;
  total: number;
}
export class TraktWatchlistEvidenceError extends Error {
  constructor() { super("Current Trakt watchlist evidence is unavailable"); this.name = "TraktWatchlistEvidenceError"; }
}
/** No credentialled mutation request has been invoked. */
export class TraktWatchlistNotSentError extends Error {
  constructor() { super("Trakt watchlist addition was refused before transport"); this.name = "TraktWatchlistNotSentError"; }
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9-]{16,128}$/i.test(value);
function refuse(): never { throw new TraktWatchlistEvidenceError(); }
function header(response: SafeResponse, name: string): number {
  const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value)) return refuse();
  return Number(value);
}

/** Official contracts: trakt/trakt-api contracts/sync + users/settings, reviewed 2026-11-16. */
export class TraktWatchlistClient {
  constructor(private readonly session: TraktWatchlistSession) {}

  private async read(path: string, signal?: AbortSignal): Promise<SafeResponse> {
    signal?.throwIfAborted();
    if (!await this.session.current()) return refuse();
    const response = await this.session.request(path, {
      method: "GET", redirect: "manual", timeoutMs: 15_000, maxResponseBytes: 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    if (response.statusCode !== 200 || response.url !== `https://api.trakt.tv${path}` ||
        !await this.session.current()) return refuse();
    return response;
  }

  async account(signal?: AbortSignal): Promise<{ accountUuid: string; linkRevision: string }> {
    const body = (await this.read("/users/settings", signal)).json();
    if (!object(body) || !object(body.user) || !object(body.user.ids) || !uuid(body.user.ids.uuid)) return refuse();
    return { accountUuid: body.user.ids.uuid, linkRevision: this.session.linkRevision };
  }

  async page(kind: "movie" | "series", page = 1, signal?: AbortSignal): Promise<TraktWatchlistPage> {
    if (!Number.isSafeInteger(page) || page < 1 || page > 50) return refuse();
    const path = `/sync/watchlist/${kind === "movie" ? "movies" : "shows"}/added/asc?page=${page}&limit=100`;
    const response = await this.read(path, signal), body = response.json();
    const actualPage = header(response, "x-pagination-page"), limit = header(response, "x-pagination-limit");
    const pageCount = header(response, "x-pagination-page-count"), total = header(response, "x-pagination-item-count");
    if (actualPage !== page || limit < 1 || limit > 100 || total > 5000 ||
        (total > 0 ? pageCount !== Math.ceil(total / limit) : pageCount !== 0 && pageCount !== 1) ||
        pageCount > 50 || !Array.isArray(body) || body.length !== Math.max(0, Math.min(limit, total - (page - 1) * limit))) return refuse();
    const items: TraktWatchlistItem[] = [];
    for (const entry of body) {
      const raw: unknown = entry;
      if (!object(raw) || raw.type !== (kind === "movie" ? "movie" : "show")) return refuse();
      const media = kind === "movie" ? raw.movie : raw.show;
      if (!object(media) || !object(media.ids) || !id(media.ids.trakt) ||
          typeof media.title !== "string" || !media.title.trim() || media.title.length > 512 || /[\u0000-\u001f]/.test(media.title) ||
          media.year !== null && media.year !== undefined && (!Number.isSafeInteger(media.year) || Number(media.year) < 1800 || Number(media.year) > 9999) ||
          media.ids.tmdb !== null && media.ids.tmdb !== undefined && !id(media.ids.tmdb)) return refuse();
      items.push({ kind, traktId: media.ids.trakt, tmdbId: id(media.ids.tmdb) ? media.ids.tmdb : null,
        title: media.title.trim(), year: typeof media.year === "number" ? media.year : null });
    }
    if (new Set(items.map((item) => item.traktId)).size !== items.length) return refuse();
    return { items, page, pageCount, total, limit };
  }

  async add(item: { kind: "movie" | "series"; tmdbId: number; accountUuid: string },
    beforeDispatch: () => Promise<EffectCapability>, signal?: AbortSignal): Promise<{ added: boolean }> {
    const key = item.kind === "movie" ? "movies" : "shows";
    let capability: EffectCapability | undefined;
    try {
      if (!id(item.tmdbId) || !uuid(item.accountUuid) || (await this.account(signal)).accountUuid !== item.accountUuid)
        throw new TraktWatchlistNotSentError();
      capability = await beforeDispatch();
      assertCapability(capability, "EXTERNAL_MUTATION", "trakt.watchlist-publish");
      signal?.throwIfAborted();
      if (!await this.session.current()) throw new TraktWatchlistNotSentError();
    } catch { throw new TraktWatchlistNotSentError(); }
    const response = await this.session.request("/sync/watchlist", {
      method: "POST", redirect: "manual", body: JSON.stringify({ [key]: [{ ids: { tmdb: item.tmdbId } }] }),
      timeoutMs: 15_000, maxResponseBytes: 64 * 1024, ...(signal ? { signal } : {}),
    }, capability);
    if (response.statusCode !== 201 || response.url !== "https://api.trakt.tv/sync/watchlist" || !await this.session.current()) return refuse();
    const body = response.json();
    if (!object(body) || !object(body.added) || !object(body.existing) || !object(body.not_found)) return refuse();
    for (const type of ["movies", "shows", "seasons", "episodes"]) {
      const added = body.added[type], existing = body.existing[type];
      if (!count(added) || !count(existing) || added + existing !== (type === key ? 1 : 0)) return refuse();
      const missing = body.not_found[type];
      if (missing !== undefined && missing !== null && (!Array.isArray(missing) || missing.length !== 0)) return refuse();
    }
    if ((await this.account(signal)).accountUuid !== item.accountUuid) return refuse();
    return { added: body.added[key] === 1 };
  }
}

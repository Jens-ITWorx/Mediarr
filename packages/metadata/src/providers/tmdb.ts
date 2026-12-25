import { HttpRequestError, type HttpRequester, type SafeRequestOptions } from "@mediarr/networking";
import { CredentialMissingError, CredentialRejectedError, MetadataNoMatchError, ProviderIdentityConflictError, RateLimitError } from "../governance.js";
import type { ProviderEpisodeOrder, ProviderEpisodeOrderOption } from "@mediarr/domain";
import type { ExternalTitleRef } from "../external-title-ref.js";
import {
  creatorFollowDate,
  type CreatorFollowEntry,
} from "@mediarr/contracts/requests/creator-follow";
import type {
  MetadataLookup,
  MetadataProvider,
  ProviderArtworkCandidate,
  ProviderFieldValues,
} from "../orchestrator.js";

/**
 * TMDB metadata provider — Mediarr's PRIMARY movies/TV provider. Covers movies, TV series,
 * seasons/episodes, people and collections; surfaces alternate titles, external IDs (imdb/tvdb),
 * artwork and release/availability metadata. TMDB IDs are recorded as provider ALIASES/evidence,
 * never as Mediarr's primary identity.
 *
 * Credential: the owner's own TMDB key (no bundled project key). Resolved at request time from
 * the credential store (env fallback) via `getApiKey`; a v4 read-access token (JWT, "eyJ…") is
 * sent as a Bearer header, otherwise a v3 key is sent as the `api_key` query param (redacted in
 * logs). Missing credential -> CredentialMissingError (a clean skip, not an outage). Governance
 * (budgets/priority/backoff) + resilience (cache/SWR/breaker/health) are applied by the wrappers;
 * this adapter fetches + maps and raises RateLimitError on 429.
 *
 * Composite alias conventions (the lookup contract carries a single aliasValue):
 *   season  -> "<tvId>:<seasonNumber>"
 *   episode -> "<tvId>:<seasonNumber>:<episodeNumber>"
 */

const ENDPOINT = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p";

function noMatchOn404(err: unknown): never {
  if (err instanceof HttpRequestError && err.statusCode === 404) throw new MetadataNoMatchError("tmdb");
  throw err;
}

export class TmdbProvider implements MetadataProvider {
  readonly key = "tmdb";
  // "anime" is served through TMDB's TV endpoints (TMDB catalogs anime as TV series).
  readonly domains = ["movie", "series", "anime", "season", "episode", "person", "collection"];
  readonly #endpoint: string;
  readonly #getApiKey: () => Promise<string | null>;

  constructor(
    private readonly http: HttpRequester,
    opts: { getApiKey: () => Promise<string | null>; endpoint?: string }
  ) {
    this.#endpoint = opts.endpoint ?? process.env.TMDB_ENDPOINT ?? ENDPOINT;
    this.#getApiKey = opts.getApiKey;
  }

  async fetch(
    lookup: MetadataLookup,
    opts?: { signal?: AbortSignal }
  ): Promise<ProviderFieldValues> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    try {
      return await this.#fetchDomain(lookup, apiKey, opts?.signal);
    } catch (err) {
      // TMDB removed or merged this title: the catalog answered, it simply has no entry. That is a
      // negative lookup, not a provider outage (it must not count as a failure or open the circuit).
      if (err instanceof HttpRequestError && err.statusCode === 404) throw new MetadataNoMatchError("tmdb");
      // TMDB answers an invalid or revoked API key with 401: retrying cannot help.
      if (err instanceof HttpRequestError && err.statusCode === 401) throw new CredentialRejectedError("tmdb");
      throw err;
    }
  }

  #fetchDomain(lookup: MetadataLookup, apiKey: string, signal?: AbortSignal): Promise<ProviderFieldValues> {
    switch (lookup.domain) {
      case "movie":
        return this.#movie(lookup, apiKey, signal);
      case "series":
      case "anime": // TMDB catalogs anime as TV series
        return this.#series(lookup, apiKey, signal);
      case "season":
        return this.#season(lookup, apiKey, signal);
      case "episode":
        return this.#episode(lookup, apiKey, signal);
      case "person":
        return this.#person(lookup, apiKey, signal);
      case "collection":
        return this.#collection(lookup, apiKey, signal);
      default:
        throw new Error(`tmdb: unsupported domain "${lookup.domain}"`);
    }
  }

  // -- domain handlers -------------------------------------------------------

  async #movie(
    lookup: MetadataLookup,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<ProviderFieldValues> {
    const id = lookup.aliasValue ?? (await this.#searchId("movie", lookup, apiKey, signal));
    const m = await this.#get<TmdbMovie>(
      `/movie/${id}`,
      apiKey,
      {
        append_to_response:
          "external_ids,alternative_titles,images,release_dates,translations,credits",
      },
      signal
    );
    const fields: Record<string, unknown> = {};
    put(fields, "title", m.title);
    const creators = creatorCreditCards(m.credits);
    if (creators.length) fields.creatorCredits = creators;
    put(fields, "originalTitle", originalTitleField(m.title, m.original_title));
    put(fields, "overview", m.overview);
    put(fields, "year", yearOf(m.release_date));
    put(fields, "runtime", m.runtime ?? undefined);
    put(fields, "tagline", m.tagline || undefined);
    put(fields, "status", m.status);
    put(
      fields,
      "genres",
      (m.genres ?? []).map((g) => g.name)
    );
    putImage(fields, "poster", m.poster_path);
    putImage(fields, "backdrop", m.backdrop_path);
    const altTitles = (m.alternative_titles?.titles ?? []).map((t) => t.title).filter(Boolean);
    if (altTitles.length > 0) fields.alternateTitles = dedupe(altTitles);
    const availability = movieAvailability(m.release_dates?.results);
    if (availability.length > 0) fields.availability = availability;
    putDutch(fields, m.translations?.translations);

    const aliases = [{ namespace: "movie", value: String(m.id) }];
    if (m.external_ids?.imdb_id) aliases.push({ namespace: "imdb", value: m.external_ids.imdb_id });
    if (m.belongs_to_collection?.id)
      aliases.push({ namespace: "collection", value: String(m.belongs_to_collection.id) });
    const artwork = tmdbArtwork(m.images);
    fields.posterLanguageAlternatives = posterLanguageAlternatives(m.images, "movie", String(m.id));
    return {
      fields,
      ...(artwork.length > 0 ? { artwork } : {}),
      aliases,
      confidence: lookup.aliasValue ? 0.95 : 0.82,
    };
  }

  async #series(
    lookup: MetadataLookup,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<ProviderFieldValues> {
    const id =
      lookup.aliasValue ??
      (lookup.tvdbId ? await this.#findSeriesByTvdb(lookup.tvdbId, apiKey, signal) : null) ??
      (await this.#searchId("tv", lookup, apiKey, signal));
    const s = await this.#get<TmdbSeries>(
      `/tv/${id}`,
      apiKey,
      { append_to_response: "external_ids,alternative_titles,images,translations,credits" },
      signal
    );
    const tvdbId = s.external_ids?.tvdb_id ? String(s.external_ids.tvdb_id) : null;
    // TMDB itself says this is another TheTVDB series: only the title looked alike.
    if (lookup.tvdbId && tvdbId && tvdbId !== lookup.tvdbId) throw new MetadataNoMatchError("tmdb");
    const fields: Record<string, unknown> = {};
    put(fields, "title", s.name);
    const creators = creatorCreditCards(s.credits);
    if (creators.length) fields.creatorCredits = creators;
    put(fields, "originalTitle", originalTitleField(s.name, s.original_name));
    putDutch(fields, s.translations?.translations);
    put(fields, "overview", s.overview);
    put(fields, "year", yearOf(s.first_air_date));
    put(fields, "status", s.status);
    put(
      fields,
      "genres",
      (s.genres ?? []).map((g) => g.name)
    );
    put(fields, "seasonCount", s.number_of_seasons ?? undefined);
    put(fields, "episodeCount", s.number_of_episodes ?? undefined);
    // FS104: the broadcaster and a typical episode length, for the series hero
    const network = s.networks?.slice(0, 50).find(network => typeof network?.name === "string" && network.name.trim());
    put(fields, "network", network?.name?.trim());
    // The existing series response supplies the exact network identity and raster path.
    // Never infer a logo from its name or perform a separate per-card provider request.
    if (network && Number.isSafeInteger(network.id) && network.id! > 0 && network.name && network.name.trim().length <= 200 &&
      !/[\u0000-\u001f\u007f]/u.test(network.name) && typeof network.logo_path === "string" && /^\/[A-Za-z0-9_-]{1,100}\.png$/.test(network.logo_path))
      fields.networkLogo = { networkId: String(network.id), name: network.name.trim(), path: network.logo_path };
    put(
      fields,
      "runtime",
      (s.episode_run_time ?? []).find((minutes) => typeof minutes === "number" && minutes > 0)
    );
    putImage(fields, "poster", s.poster_path);
    putImage(fields, "backdrop", s.backdrop_path);
    const altTitles = (s.alternative_titles?.results ?? []).map((t) => t.title).filter(Boolean);
    if (altTitles.length > 0) fields.alternateTitles = dedupe(altTitles);

    const aliases = [{ namespace: "series", value: String(s.id) }];
    if (s.external_ids?.imdb_id) aliases.push({ namespace: "imdb", value: s.external_ids.imdb_id });
    // TMDB carries TheTVDB ids for TV — valuable cross-provider mapping evidence.
    if (s.external_ids?.tvdb_id)
      aliases.push({ namespace: "tvdb", value: String(s.external_ids.tvdb_id) });
    const artwork = tmdbArtwork(s.images);
    fields.posterLanguageAlternatives = posterLanguageAlternatives(
      s.images,
      "series",
      String(s.id)
    );
    return {
      fields,
      ...(artwork.length > 0 ? { artwork } : {}),
      aliases,
      confidence: lookup.aliasValue || (lookup.tvdbId && tvdbId === lookup.tvdbId) ? 0.95 : 0.8,
    };
  }

  async #season(
    lookup: MetadataLookup,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<ProviderFieldValues> {
    const [tvId, seasonNo] = splitComposite(lookup.aliasValue, 2, "season");
    const s = await this.#get<TmdbSeason>(`/tv/${tvId}/season/${seasonNo}`, apiKey, {}, signal);
    const fields: Record<string, unknown> = {};
    put(fields, "title", s.name);
    put(fields, "overview", s.overview);
    put(fields, "seasonNumber", s.season_number ?? Number(seasonNo));
    put(fields, "episodeCount", (s.episodes ?? []).length || undefined);
    put(fields, "year", yearOf(s.air_date));
    putImage(fields, "poster", s.poster_path);
    const aliases = s.id ? [{ namespace: "season", value: String(s.id) }] : [];
    return { fields, aliases, confidence: 0.9 };
  }

  async #episode(
    lookup: MetadataLookup,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<ProviderFieldValues> {
    const [tvId, seasonNo, epNo] = splitComposite(lookup.aliasValue, 3, "episode");
    const e = await this.#get<TmdbEpisode>(
      `/tv/${tvId}/season/${seasonNo}/episode/${epNo}`,
      apiKey,
      { append_to_response: "external_ids" },
      signal
    );
    const fields: Record<string, unknown> = {};
    put(fields, "title", e.name);
    put(fields, "overview", e.overview);
    put(fields, "seasonNumber", e.season_number ?? Number(seasonNo));
    put(fields, "episodeNumber", e.episode_number ?? Number(epNo));
    put(fields, "year", yearOf(e.air_date));
    put(fields, "airDate", e.air_date || undefined);
    if (typeof e.runtime === "number" && Number.isFinite(e.runtime) && e.runtime > 0)
      put(fields, "runtime", e.runtime);
    putImage(fields, "still", e.still_path);
    const aliases = e.id ? [{ namespace: "episode", value: String(e.id) }] : [];
    if (e.external_ids?.imdb_id) aliases.push({ namespace: "imdb", value: e.external_ids.imdb_id });
    return { fields, aliases, confidence: 0.9 };
  }

  async #person(
    lookup: MetadataLookup,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<ProviderFieldValues> {
    const id = lookup.aliasValue ?? (await this.#searchId("person", lookup, apiKey, signal));
    const p = await this.#get<TmdbPerson>(
      `/person/${id}`,
      apiKey,
      { append_to_response: "external_ids" },
      signal
    );
    const fields: Record<string, unknown> = {};
    put(fields, "title", p.name);
    put(fields, "overview", p.biography || undefined);
    put(fields, "birthday", p.birthday || undefined);
    put(fields, "deathday", p.deathday || undefined);
    put(fields, "knownFor", p.known_for_department || undefined);
    putImage(fields, "profile", p.profile_path);
    const aliases = [{ namespace: "person", value: String(p.id) }];
    if (p.external_ids?.imdb_id) aliases.push({ namespace: "imdb", value: p.external_ids.imdb_id });
    return { fields, aliases, confidence: lookup.aliasValue ? 0.95 : 0.75 };
  }

  /** Exact provider person; names are display data, never identity matching. */
  async searchCreators(
    query: string,
    signal?: AbortSignal
  ): Promise<{
    results: { personId: string; name: string; knownFor: string | null }[];
    moreResults: "yes" | "no" | "unknown";
  }> {
    const key = await this.#getApiKey();
    if (!key) throw new CredentialMissingError("tmdb");
    const raw = await this.#get<Record<string, unknown>>(
      "/search/person",
      key,
      { query, include_adult: "false" },
      signal
    );
    if (!Array.isArray(raw.results) || raw.results.length > 20)
      throw new Error("tmdb: incomplete person search");
    const choices = raw.results.flatMap((value) => {
      if (!value || typeof value !== "object") throw new Error("tmdb: invalid person choice");
      const row = value as Record<string, unknown>;
      if (row.adult !== false) return [];
      if (
        !Number.isSafeInteger(row.id) ||
        Number(row.id) <= 0 ||
        typeof row.name !== "string" ||
        !row.name.trim() ||
        row.name.length > 200
      )
        throw new Error("tmdb: invalid person choice");
      return [
        {
          personId: String(row.id),
          name: row.name.trim(),
          knownFor:
            typeof row.known_for_department === "string"
              ? row.known_for_department.slice(0, 100)
              : null,
        },
      ];
    });
    return {
      results: choices.slice(0, 5),
      moreResults:
        choices.length > 5 ||
        (typeof raw.total_results === "number" && raw.total_results > raw.results.length)
          ? "yes"
          : typeof raw.total_results === "number" && raw.total_results === raw.results.length
            ? "no"
            : "unknown",
    };
  }
  async creatorPerson(
    personId: string,
    signal?: AbortSignal
  ): Promise<{ personId: string; name: string; adult: boolean | null }> {
    if (!/^[1-9][0-9]{0,15}$/.test(personId)) throw new Error("tmdb: invalid person identity");
    const key = await this.#getApiKey();
    if (!key) throw new CredentialMissingError("tmdb");
    const row = await this.#get<Record<string, unknown>>(`/person/${personId}`, key, {}, signal);
    if (
      String(row.id) !== personId ||
      typeof row.name !== "string" ||
      !row.name.trim() ||
      row.name.length > 200
    )
      throw new Error("tmdb: incomplete person identity");
    return {
      personId,
      name: row.name.trim(),
      adult: typeof row.adult === "boolean" ? row.adult : null,
    };
  }
  /** https://developer.themoviedb.org/reference/person-combined-credits — exact cast or Director job only. */
  async creatorCredits(
    personId: string,
    role: "actor" | "director",
    domain: "movie" | "series",
    today: string,
    signal?: AbortSignal
  ): Promise<CreatorFollowEntry[]> {
    if (!/^[1-9][0-9]{0,15}$/.test(personId) || !creatorFollowDate(today))
      throw new Error("tmdb: invalid creator request");
    const key = await this.#getApiKey();
    if (!key) throw new CredentialMissingError("tmdb");
    const raw = await this.#get<Record<string, unknown>>(
      `/person/${personId}/combined_credits`,
      key,
      {},
      signal
    );
    if (
      String(raw.id) !== personId ||
      !Array.isArray(raw.cast) ||
      !Array.isArray(raw.crew) ||
      raw.cast.length > 5000 ||
      raw.crew.length > 5000
    )
      throw new Error("tmdb: incomplete creator credits");
    const result = new Map<string, CreatorFollowEntry>();
    for (const value of role === "actor" ? raw.cast : raw.crew) {
      if (!value || typeof value !== "object") throw new Error("tmdb: malformed creator credit");
      const row = value as Record<string, unknown>;
      if (
        row.media_type !== (domain === "movie" ? "movie" : "tv") ||
        (role === "director" && row.job !== "Director")
      )
        continue;
      const entry = creatorEntry(row, domain, today);
      const previous = result.get(entry.providerId);
      if (previous && JSON.stringify(previous) !== JSON.stringify(entry))
        throw new Error("tmdb: conflicting creator credits");
      result.set(entry.providerId, entry);
    }
    return [...result.values()].sort(
      (a, b) =>
        a.providerId.length - b.providerId.length || a.providerId.localeCompare(b.providerId)
    );
  }
  async creatorTitleEvidence(
    domain: "movie" | "series",
    id: string,
    today: string,
    signal?: AbortSignal
  ): Promise<CreatorFollowEntry> {
    if (!/^[1-9][0-9]{0,15}$/.test(id)) throw new Error("tmdb: invalid creator title identity");
    const key = await this.#getApiKey();
    if (!key) throw new CredentialMissingError("tmdb");
    const raw = await this.#get<Record<string, unknown>>(
      `/${domain === "movie" ? "movie" : "tv"}/${id}`,
      key,
      {},
      signal
    );
    const entry = creatorEntry(raw, domain, today);
    if (entry.providerId !== id) throw new Error("tmdb: creator title identity changed");
    if (["Planned", "In Production", "Post Production"].includes(String(raw.status)))
      entry.announcement = "planned";
    return entry;
  }

  async #collection(
    lookup: MetadataLookup,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<ProviderFieldValues> {
    const id = lookup.aliasValue ?? (await this.#searchId("collection", lookup, apiKey, signal));
    const c = await this.#get<TmdbCollection>(`/collection/${id}`, apiKey, {}, signal);
    const fields: Record<string, unknown> = {};
    put(fields, "title", c.name);
    put(fields, "overview", c.overview || undefined);
    put(fields, "partCount", (c.parts ?? []).length || undefined);
    putImage(fields, "poster", c.poster_path);
    putImage(fields, "backdrop", c.backdrop_path);
    const parts = (c.parts ?? []).map((p) => String(p.id));
    if (parts.length > 0) fields.parts = parts;
    const partDetails = (c.parts ?? [])
      .filter((p) => Number.isInteger(p.id) && p.id > 0)
      .map((p) => ({
        providerId: String(p.id),
        title: p.title ?? p.original_title ?? null,
        year: yearOf(p.release_date) ?? null,
      }));
    if (partDetails.length > 0) fields.partDetails = partDetails;
    return {
      fields,
      aliases: [{ namespace: "collection", value: String(c.id) }],
      confidence: lookup.aliasValue ? 0.95 : 0.7,
    };
  }

  // -- catalogue browsing for the add flows (master TODO 076/077) --------------------------------

  async isConfigured(): Promise<boolean> {
    return Boolean(await this.#getApiKey());
  }

  /** Catalogue choice: return multiple identities; never silently resolve a title to its first hit. */
  async searchCollections(
    query: string,
    signal?: AbortSignal
  ): Promise<{
    hits: { tmdbId: string; title: string; posterUrl: string | null }[];
    moreResults: "yes" | "no" | "unknown";
  }> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    const raw = await this.#get<{ results?: unknown; total_results?: unknown }>(
      "/search/collection",
      apiKey,
      { query },
      signal
    );
    if (!Array.isArray(raw.results)) throw new Error("tmdb: malformed collection search");
    const hits = raw.results.slice(0, 20).map((value) => {
      if (!value || typeof value !== "object") throw new Error("tmdb: malformed collection choice");
      const row = value as Record<string, unknown>;
      if (
        !Number.isSafeInteger(row.id) ||
        Number(row.id) <= 0 ||
        typeof row.name !== "string" ||
        !row.name.trim()
      )
        throw new Error("tmdb: malformed collection choice");
      return {
        tmdbId: String(row.id),
        title: row.name.trim(),
        posterUrl: typeof row.poster_path === "string" ? `${IMG}/w342${row.poster_path}` : null,
      };
    });
    if (new Set(hits.map((hit) => hit.tmdbId)).size !== hits.length)
      throw new Error("tmdb: duplicate collection choices");
    return {
      hits,
      moreResults:
        raw.results.length > 5 ||
        (typeof raw.total_results === "number" &&
          Number.isSafeInteger(raw.total_results) &&
          raw.total_results > 5)
          ? "yes"
          : typeof raw.total_results === "number" &&
              Number.isSafeInteger(raw.total_results) &&
              raw.total_results >= raw.results.length
            ? "no"
            : "unknown",
    };
  }
  /** Read-only catalogue detail; an absent/malformed parts array is unknown, never zero films. */
  async collectionDetails(
    tmdbId: string,
    signal?: AbortSignal
  ): Promise<{
    tmdbId: string;
    title: string;
    posterUrl: string | null;
    parts: { tmdbId: string; title: string; year: number | null; posterUrl: string | null }[];
  }> {
    if (!/^[1-9][0-9]{0,31}$/.test(tmdbId)) throw new Error("tmdb: invalid collection identity");
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    const raw = await this.#get<TmdbCollection>(`/collection/${tmdbId}`, apiKey, {}, signal);
    if (
      String(raw.id) !== tmdbId ||
      !raw.name?.trim() ||
      !Array.isArray(raw.parts) ||
      raw.parts.length > 5000
    )
      throw new Error("tmdb: incomplete collection detail");
    const parts = raw.parts.map((part) => {
      const title = part.title ?? part.original_title;
      if (!Number.isSafeInteger(part.id) || part.id <= 0 || !title?.trim() || title.length > 300)
        throw new Error("tmdb: malformed collection part");
      return {
        tmdbId: String(part.id),
        title: title.trim(),
        year: yearOf(part.release_date) ?? null,
        posterUrl: part.poster_path ? `${IMG}/w342${part.poster_path}` : null,
      };
    });
    if (new Set(parts.map((part) => part.tmdbId)).size !== parts.length)
      throw new Error("tmdb: duplicate collection part");
    return {
      tmdbId,
      title: raw.name.trim(),
      posterUrl: raw.poster_path ? `${IMG}/w342${raw.poster_path}` : null,
      parts,
    };
  }
  /** Identity evidence for a selected collection part; incomplete external IDs never mean new. */
  async collectionMovieIdentity(
    tmdbId: string,
    signal?: AbortSignal
  ): Promise<{ imdbId: string | null; complete: boolean }> {
    if (!/^[1-9][0-9]{0,31}$/.test(tmdbId)) throw new Error("tmdb: invalid movie identity");
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    const raw = await this.#get<{ id?: unknown; imdb_id?: unknown }>(
      `/movie/${tmdbId}/external_ids`,
      apiKey,
      {},
      signal
    );
    if (
      String(raw.id) !== tmdbId ||
      !(raw.imdb_id === null || (typeof raw.imdb_id === "string" && /^tt[0-9]+$/.test(raw.imdb_id)))
    )
      throw new Error("tmdb: incomplete movie identity evidence");
    return { imdbId: raw.imdb_id, complete: true };
  }
  async searchMovies(
    query: string,
    year?: number | null,
    signal?: AbortSignal
  ): Promise<TmdbSearchHit[]> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    const q: Record<string, string> = { query, include_adult: "false" };
    if (year != null) q.year = String(year);
    const res = await this.#get<{ results?: TmdbSearchMovie[] }>(
      "/search/movie",
      apiKey,
      q,
      signal
    );
    return (res.results ?? []).slice(0, 20).map(movieHit);
  }

  /**
   * FS054 — the one title a pasted IMDb/TMDB/TVDB reference names, for the add-title search.
   * Returns zero or one hit; an id of the other domain (a TV id in the movie dialog) is no match.
   */
  async lookupExternal(
    ref: ExternalTitleRef,
    domain: "movie" | "series",
    signal?: AbortSignal
  ): Promise<TmdbSearchHit[]> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    const wanted = domain === "movie" ? "movie" : "tv";
    if (ref.provider === "tmdb") {
      if (ref.kind !== null && ref.kind !== wanted) return [];
      try {
        const raw = await this.#get<TmdbSearchMovie & TmdbSearchTv>(
          `/${wanted}/${ref.id}`,
          apiKey,
          {},
          signal
        );
        if (String(raw.id) !== ref.id) return [];
        return [wanted === "movie" ? movieHit(raw) : tvHit(raw)];
      } catch (error) {
        if (error instanceof HttpRequestError && error.statusCode === 404) return [];
        throw error;
      }
    }
    const found = await this.#get<{
      movie_results?: TmdbSearchMovie[];
      tv_results?: TmdbSearchTv[];
    }>(
      `/find/${ref.id}`,
      apiKey,
      { external_source: ref.provider === "imdb" ? "imdb_id" : "tvdb_id" },
      signal
    );
    const list = wanted === "movie" ? found.movie_results : found.tv_results;
    if (!Array.isArray(list) || list.length !== 1 || !Number.isSafeInteger(list[0]?.id)) return [];
    return [wanted === "movie" ? movieHit(list[0]!) : tvHit(list[0]!)];
  }

  async searchSeries(
    query: string,
    year?: number | null,
    signal?: AbortSignal
  ): Promise<TmdbSearchHit[]> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    const q: Record<string, string> = { query, include_adult: "false" };
    if (year != null) q.first_air_date_year = String(year);
    const res = await this.#get<{ results?: TmdbSearchTv[] }>("/search/tv", apiKey, q, signal);
    return (res.results ?? []).slice(0, 20).map(tvHit);
  }

  /** Resolve one TVDB episode ID to TMDB's canonical series, episode and coordinates. */
  async episodeIdentityByTvdb(tvdbId: string, signal?: AbortSignal): Promise<TmdbEpisodeIdentity> {
    if (!/^[1-9]\d*$/.test(tvdbId) || !Number.isSafeInteger(Number(tvdbId)))
      throw new Error("tmdb: invalid TVDB episode identity");
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    const found = await this.#get<{
      tv_episode_results?: {
        id: number;
        show_id: number;
        season_number: number;
        episode_number: number;
      }[];
    } | null>(`/find/${tvdbId}`, apiKey, { external_source: "tvdb_id" }, signal);
    const matches = found?.tv_episode_results;
    if (!Array.isArray(matches)) throw new Error("tmdb: invalid external episode response");
    if (matches.length === 0) throw new MetadataNoMatchError("tmdb");
    if (matches.length !== 1) throw new Error("tmdb: ambiguous external episode identity");
    const match = matches[0];
    if (
      !match ||
      !Number.isSafeInteger(match.id) ||
      match.id <= 0 ||
      !Number.isSafeInteger(match.show_id) ||
      match.show_id <= 0 ||
      !Number.isSafeInteger(match.season_number) ||
      match.season_number < 0 ||
      !Number.isSafeInteger(match.episode_number) ||
      match.episode_number <= 0
    )
      throw new Error("tmdb: invalid external episode identity");
    return {
      tmdbEpisodeId: String(match.id),
      tmdbSeriesId: String(match.show_id),
      season: match.season_number,
      episode: match.episode_number,
    };
  }

  /** A series' season list (episode counts, air dates) — one request. */
  async seriesStructureByTvdb(tvdbId: string, signal?: AbortSignal): Promise<TmdbSeriesStructure> {
    if (!/^[1-9]\d*$/.test(tvdbId) || !Number.isSafeInteger(Number(tvdbId)))
      throw new Error("tmdb: invalid TVDB series identity");
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    const found = await this.#get<{ tv_results?: { id?: number }[] }>(
      `/find/${tvdbId}`,
      apiKey,
      { external_source: "tvdb_id" },
      signal
    );
    if (!Array.isArray(found.tv_results)) throw new Error("tmdb: invalid external lookup response");
    if (found.tv_results.length === 0) throw new MetadataNoMatchError("tmdb");
    if (found.tv_results.length !== 1) throw new ProviderIdentityConflictError("tmdb", "ambiguous external series identity");
    const id = found.tv_results[0]?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
      throw new Error("tmdb: invalid external series identity");
    const s = await this.#get<TmdbSeriesDetail>(
      `/tv/${id}`,
      apiKey,
      { append_to_response: "external_ids" },
      signal
    );
    if (
      s.id !== id ||
      String(s.external_ids?.tvdb_id) !== tvdbId ||
      typeof s.name !== "string" ||
      !s.name.trim()
    )
      throw new ProviderIdentityConflictError("tmdb", "external series identity mismatch");
    if (
      !Array.isArray(s.seasons) ||
      s.seasons.length > 1000 ||
      s.seasons.some(
        (x) =>
          !x ||
          !Number.isSafeInteger(x.season_number) ||
          x.season_number < 0 ||
          (x.episode_count !== undefined &&
            (!Number.isSafeInteger(x.episode_count) || x.episode_count < 0))
      ) ||
      new Set(s.seasons.map((x) => x.season_number)).size !== s.seasons.length
    )
      throw new Error("tmdb: invalid series season catalog");
    return this.#seriesStructureResult(s);
  }

  async seriesStructure(tmdbId: string, signal?: AbortSignal): Promise<TmdbSeriesStructure> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    // A removed or merged TMDB series is a negative lookup, like fetch(): not a provider error.
    const s = await this.#get<TmdbSeriesDetail>(`/tv/${tmdbId}`, apiKey, {}, signal).catch(noMatchOn404);
    return this.#seriesStructureResult(s);
  }

  #seriesStructureResult(s: TmdbSeriesDetail): TmdbSeriesStructure {
    return {
      tmdbId: String(s.id),
      title: s.name ?? "Untitled",
      year: yearOf(s.first_air_date) ?? null,
      status: s.status ?? null,
      inProduction: Boolean(s.in_production),
      type: s.type ?? null,
      seasons: (s.seasons ?? [])
        .filter((x) => typeof x.season_number === "number")
        .map((x) => ({
          seasonNumber: x.season_number,
          name: x.name ?? null,
          episodeCount: x.episode_count ?? 0,
          airDate: x.air_date || null,
        })),
    };
  }

  /** Explicit provider order discovery; no names/titles are used to bind episode identities. */
  async seriesEpisodeOrders(
    tmdbId: string,
    signal?: AbortSignal
  ): Promise<ProviderEpisodeOrderOption[]> {
    if (!/^[1-9]\d*$/.test(tmdbId)) throw new Error("tmdb: invalid series identity");
    const key = await this.#getApiKey();
    if (!key) throw new CredentialMissingError("tmdb");
    const body = episodeOrderObject(
      await this.#get<unknown>(`/tv/${tmdbId}/episode_groups`, key, {}, signal)
    );
    if (String(body.id) !== tmdbId || !Array.isArray(body.results) || body.results.length > 200)
      throw new Error("tmdb: invalid episode order catalog");
    const options = body.results.map(parseEpisodeOrderOption);
    if (new Set(options.map((option) => option.id)).size !== options.length)
      throw new Error("tmdb: ambiguous episode order catalog");
    return options.filter((option) => option.type === 2 || option.type === 3);
  }

  async episodeOrderDetails(groupId: string, signal?: AbortSignal): Promise<ProviderEpisodeOrder> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(groupId))
      throw new Error("tmdb: invalid episode order identity");
    const key = await this.#getApiKey();
    if (!key) throw new CredentialMissingError("tmdb");
    const body = episodeOrderObject(
      await this.#get<unknown>(`/tv/episode_group/${groupId}`, key, {}, signal)
    );
    const option = parseEpisodeOrderOption(body);
    if (option.id !== groupId || !Array.isArray(body.groups) || body.groups.length > 1000)
      throw new Error("tmdb: invalid episode order detail");
    let count = 0;
    const groups = body.groups.map((value) => {
      const group = episodeOrderObject(value);
      if (
        !Array.isArray(group.episodes) ||
        group.episodes.length > 5000 ||
        (count += group.episodes.length) > 5000
      )
        throw new Error("tmdb: episode order exceeds its inspection budget");
      return {
        id: episodeOrderText(group.id, 128),
        name: episodeOrderText(group.name, 300),
        order: episodeOrderInteger(group.order, 0, 999),
        episodes: group.episodes.map((raw) => {
          const episode = episodeOrderObject(raw);
          return {
            id: String(episodeOrderInteger(episode.id, 1, Number.MAX_SAFE_INTEGER)),
            order: episodeOrderInteger(episode.order, 0, 99999),
            season: episodeOrderInteger(episode.season_number, 0, 999),
            episode: episodeOrderInteger(episode.episode_number, 1, 99999),
          };
        }),
      };
    });
    if (groups.length !== option.groupCount || count !== option.episodeCount)
      throw new Error("tmdb: incomplete episode order detail");
    return { ...option, groups };
  }

  /** One season's episodes — one request per season. */
  async seasonEpisodes(
    tmdbId: string,
    seasonNumber: number,
    signal?: AbortSignal
  ): Promise<TmdbEpisodeSummary[]> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("tmdb");
    const s = await this.#get<{ episodes?: TmdbSeasonEpisode[] }>(
      `/tv/${tmdbId}/season/${seasonNumber}`,
      apiKey,
      {},
      signal
    ).catch(noMatchOn404);
    return (s.episodes ?? [])
      .filter((e) => typeof e.episode_number === "number")
      .map((e) => ({
        tmdbId: e.id != null ? String(e.id) : null,
        seasonNumber: e.season_number ?? seasonNumber,
        episodeNumber: e.episode_number,
        title: e.name || null,
        airDate: e.air_date || null,
        overview: e.overview || null,
        runtime: e.runtime ?? null,
      }));
  }

  // -- HTTP + search ---------------------------------------------------------

  /** TMDB's id for a TheTVDB series; null when TMDB does not know it or names more than one. */
  async #findSeriesByTvdb(
    tvdbId: string,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    if (!/^[1-9]\d*$/.test(tvdbId)) return null;
    const found = await this.#get<{ tv_results?: { id?: number }[] } | null>(
      `/find/${tvdbId}`,
      apiKey,
      { external_source: "tvdb_id" },
      signal
    );
    if (!Array.isArray(found?.tv_results)) throw new Error("tmdb: invalid external lookup response");
    const id = found.tv_results.length === 1 ? found.tv_results[0]?.id : undefined;
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
  }

  async #searchId(
    kind: "movie" | "tv" | "person" | "collection",
    lookup: MetadataLookup,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<string> {
    if (!lookup.title) throw new Error(`tmdb: need a TMDB id or a title for ${kind}`);
    // Sonarr and Radarr libraries write "Castle (2009)"; TMDB knows "Castle" and takes the year apart.
    const suffix = lookup.year != null ? ` (${lookup.year})` : null;
    const title =
      suffix && lookup.title.endsWith(suffix) && lookup.title.length > suffix.length
        ? lookup.title.slice(0, -suffix.length)
        : lookup.title;
    const query: Record<string, string> = { query: title };
    if (lookup.year != null && kind === "movie") query.year = String(lookup.year);
    if (lookup.year != null && kind === "tv") query.first_air_date_year = String(lookup.year);
    const res = await this.#get<unknown>(`/search/${kind}`, apiKey, query, signal);
    if (!res || typeof res !== "object" || !("results" in res) || !Array.isArray(res.results)) {
      throw new Error("tmdb: malformed search response");
    }
    if (res.results.length === 0) throw new MetadataNoMatchError("tmdb");
    const first: unknown = res.results[0];
    if (
      !first ||
      typeof first !== "object" ||
      !("id" in first) ||
      typeof first.id !== "number" ||
      !Number.isSafeInteger(first.id) ||
      first.id <= 0
    ) {
      throw new Error("tmdb: malformed search result id");
    }
    return String(first.id);
  }

  async #get<T>(
    path: string,
    apiKey: string,
    query: Record<string, string>,
    signal?: AbortSignal
  ): Promise<T> {
    const url = new URL(`${this.#endpoint}${path}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const options: SafeRequestOptions = {
      method: "GET",
      headers: { accept: "application/json" },
      ...(signal ? { signal } : {}),
    };
    // v4 read-access tokens (JWT) use a Bearer header; v3 keys use the api_key query param.
    if (apiKey.startsWith("eyJ")) {
      options.headers = { ...options.headers, authorization: `Bearer ${apiKey}` };
    } else {
      url.searchParams.set("api_key", apiKey);
    }

    let res;
    try {
      res = await this.http.request(url.toString(), options);
    } catch (err) {
      if (err instanceof HttpRequestError && err.statusCode === 429) {
        const retryAfter = Number(err.headers?.["retry-after"]);
        throw new RateLimitError("tmdb", Number.isFinite(retryAfter) ? retryAfter * 1000 : 10_000);
      }
      throw err;
    }
    return res.json() as T;
  }
}

// -- mapping helpers ---------------------------------------------------------

function creatorEntry(
  row: Record<string, unknown>,
  domain: "movie" | "series",
  today: string
): CreatorFollowEntry {
  const title = domain === "movie" ? row.title : row.name;
  if (
    !Number.isSafeInteger(row.id) ||
    Number(row.id) <= 0 ||
    typeof title !== "string" ||
    !title.trim() ||
    title.length > 300
  )
    throw new Error("tmdb: invalid creator title");
  const date = creatorFollowDate(domain === "movie" ? row.release_date : row.first_air_date);
  return {
    providerId: String(row.id),
    domain,
    title: title.trim(),
    date,
    year: date ? Number(date.slice(0, 4)) : null,
    adult: typeof row.adult === "boolean" ? row.adult : null,
    announcement: date ? (date >= today ? "future-date" : "historical") : "unknown",
  };
}
function creatorCreditCards(value: unknown) {
  if (!value || typeof value !== "object") return [];
  const raw = value as Record<string, unknown>;
  if (
    !Array.isArray(raw.cast) ||
    !Array.isArray(raw.crew) ||
    raw.cast.length > 2000 ||
    raw.crew.length > 2000
  )
    return [];
  const cards: {
    provider: "tmdb";
    personId: string;
    name: string;
    role: "actor" | "director";
    character: string | null;
  }[] = [];
  for (const [role, rows] of [
    ["actor", raw.cast.slice(0, 20)],
    [
      "director",
      raw.crew
        .filter(
          (value) =>
            value && typeof value === "object" && "job" in value && value.job === "Director"
        )
        .slice(0, 10),
    ],
  ] as const) {
    for (const value of rows) {
      if (!value || typeof value !== "object") continue;
      const row = value as Record<string, unknown>;
      if (
        row.adult === true ||
        !Number.isSafeInteger(row.id) ||
        Number(row.id) <= 0 ||
        typeof row.name !== "string" ||
        !row.name.trim() ||
        row.name.length > 200
      )
        continue;
      cards.push({
        provider: "tmdb",
        personId: String(row.id),
        name: row.name.trim(),
        role,
        character:
          role === "actor" && typeof row.character === "string"
            ? row.character.slice(0, 200)
            : null,
      });
    }
  }
  return [...new Map(cards.map((card) => [`${card.role}:${card.personId}`, card])).values()];
}

function put(fields: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined && value !== null && value !== "") fields[key] = value;
}

type TmdbTranslation = {
  iso_639_1?: string;
  iso_3166_1?: string;
  data?: { overview?: string; tagline?: string; title?: string; name?: string };
};

/**
 * FS022 — the Dutch overview and tagline from the same details request (translations), Flemish
 * first, then the Netherlands. Absent when TMDB has no Dutch text; the English field stays as is.
 */
export function dutchTranslation(translations: readonly TmdbTranslation[] | undefined): {
  overview: string | null;
  tagline: string | null;
} {
  const dutch = (translations ?? []).filter((t) => t?.iso_639_1 === "nl");
  const ordered = [
    ...dutch.filter((t) => t.iso_3166_1 === "BE"),
    ...dutch.filter((t) => t.iso_3166_1 === "NL"),
    ...dutch.filter((t) => t.iso_3166_1 !== "BE" && t.iso_3166_1 !== "NL"),
  ];
  const pick = (key: "overview" | "tagline") =>
    ordered.map((t) => t.data?.[key]?.trim()).find((value): value is string => Boolean(value)) ??
    null;
  return { overview: pick("overview"), tagline: pick("tagline") };
}

/** VI034: the original-language title, only when it differs from the (localised) title. */
export function originalTitleField(
  title: string | undefined,
  original: string | undefined
): string | undefined {
  const value = typeof original === "string" ? original.trim() : "";
  if (!value || value.length > 300) return undefined;
  return typeof title === "string" && title.trim().toLocaleLowerCase() === value.toLocaleLowerCase()
    ? undefined
    : value;
}
/**
 * FS023 — the Dutch (Flemish first) title, only when it differs from the main title, so the library
 * search can find a film by the name it carries in Flanders or the Netherlands.
 */
export function dutchTitle(
  title: string | undefined,
  translations: readonly TmdbTranslation[] | undefined
): string | undefined {
  const dutch = (translations ?? []).filter((t) => t?.iso_639_1 === "nl");
  const ordered = [
    ...dutch.filter((t) => t.iso_3166_1 === "BE"),
    ...dutch.filter((t) => t.iso_3166_1 === "NL"),
    ...dutch.filter((t) => t.iso_3166_1 !== "BE" && t.iso_3166_1 !== "NL"),
  ];
  const value = ordered
    .map((t) => (t.data?.title ?? t.data?.name)?.trim())
    .find((candidate): candidate is string => Boolean(candidate));
  if (!value || value.length > 300) return undefined;
  return typeof title === "string" && title.trim().toLocaleLowerCase() === value.toLocaleLowerCase()
    ? undefined
    : value;
}
function putDutch(
  fields: Record<string, unknown>,
  translations: TmdbTranslation[] | undefined
): void {
  put(
    fields,
    "titleNl",
    dutchTitle(typeof fields.title === "string" ? fields.title : undefined, translations)
  );
  const dutch = dutchTranslation(translations);
  put(fields, "overviewNl", dutch.overview ?? undefined);
  put(fields, "taglineNl", dutch.tagline ?? undefined);
}
function putImage(
  fields: Record<string, unknown>,
  key: string,
  path: string | null | undefined
): void {
  if (path) fields[key] = `${IMG}/original${path}`;
}
function tmdbArtwork(images: unknown): ProviderArtworkCandidate[] {
  if (!images || typeof images !== "object") return [];
  const source = images as Record<string, unknown>;
  return [
    ...tmdbImageKind(source.posters, "poster"),
    ...tmdbImageKind(source.backdrops, "backdrop"),
  ];
}
/** Stored separately from the manually reviewed artwork gallery; never overwrites `poster`. */
function posterLanguageAlternatives(
  images: unknown,
  namespace: "movie" | "series",
  providerId: string
) {
  const posters =
    images && typeof images === "object" ? (images as Record<string, unknown>).posters : null;
  return { version: 1, namespace, providerId, posters: tmdbImageKind(posters, "poster", true) };
}

function tmdbImageKind(
  value: unknown,
  kind: "poster" | "backdrop",
  retainDutch = false
): ProviderArtworkCandidate[] {
  if (!Array.isArray(value)) return [];
  const candidates: ProviderArtworkCandidate[] = [];
  const seen = new Set<string>();
  for (const entry of value.slice(0, 200)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const image = entry as Record<string, unknown>;
    const path = image.file_path;
    if (typeof path !== "string" || !isSafeTmdbImagePath(path) || seen.has(path)) continue;
    seen.add(path);
    const language =
      image.iso_639_1 === null
        ? null
        : typeof image.iso_639_1 === "string" &&
            image.iso_639_1.length > 0 &&
            image.iso_639_1.length <= 16 &&
            !/[\u0000-\u001f\u007f]/.test(image.iso_639_1)
          ? image.iso_639_1
          : null;
    candidates.push({
      id: path,
      kind,
      url: `${IMG}/original${path}`,
      ...(validImageDimension(image.width) ? { width: image.width } : {}),
      ...(validImageDimension(image.height) ? { height: image.height } : {}),
      language,
    });
    if (!retainDutch && candidates.length === 40) break;
  }
  // Read at most 200 upstream rows, preserving an observed Dutch image even behind popular English
  // posters. No claim is made that a truncated provider list has no Dutch variant.
  return retainDutch
    ? [
        ...candidates.filter((item) => item.language === "nl"),
        ...candidates.filter((item) => item.language !== "nl"),
      ].slice(0, 40)
    : candidates;
}
function isSafeTmdbImagePath(path: string): boolean {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:jpe?g|png|webp)$/i.test(path))
    return false;
  return !path.split("/").some((segment) => segment === "." || segment === "..");
}
function validImageDimension(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 20_000;
}
function yearOf(date: string | null | undefined): number | undefined {
  if (!date) return undefined;
  const y = Number(date.slice(0, 4));
  return Number.isInteger(y) && y > 0 ? y : undefined;
}
function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}
function splitComposite(aliasValue: string | undefined, parts: number, kind: string): string[] {
  const bits = (aliasValue ?? "").split(":");
  if (bits.length < parts || bits.some((b) => b === "")) {
    throw new Error(
      `tmdb: ${kind} needs aliasValue "${kind === "season" ? "<tvId>:<season>" : "<tvId>:<season>:<episode>"}"`
    );
  }
  return bits;
}
export const MOVIE_AVAILABILITY_MAX_ROWS = 60;

export function movieAvailability(
  results:
    | {
        iso_3166_1: string;
        release_dates?: { type: number; release_date: string; certification?: string }[];
      }[]
    | undefined
): { region: string; date: string; type: number; certification?: string }[] {
  // One row per (region, release type): theatrical, digital and physical dates all matter to a
  // calendar and to availability rules, so none of them is collapsed into "the" release date.
  // Within a region the earliest date per type wins. The list stays bounded, but the bound never
  // drops the globally earliest row of a release type: minimum availability and the calendar read
  // exactly those, so a large region list cannot hide e.g. the first digital date.
  const out: { region: string; date: string; type: number; certification?: string }[] = [];
  for (const r of results ?? []) {
    const byType = new Map<
      number,
      { type: number; release_date: string; certification?: string }
    >();
    for (const d of r.release_dates ?? []) {
      if (!d?.release_date || typeof d.type !== "number") continue;
      const prev = byType.get(d.type);
      if (!prev || d.release_date < prev.release_date) byType.set(d.type, d);
    }
    const primary = byType.get(3) ?? [...byType.values()][0];
    const certification = primary?.certification;
    for (const d of [...byType.values()].sort((a, b) => a.type - b.type)) {
      out.push({
        region: r.iso_3166_1,
        date: d.release_date,
        type: d.type,
        ...(certification ? { certification } : {}),
      });
    }
  }
  if (out.length <= MOVIE_AVAILABILITY_MAX_ROWS) return out;
  const earliestByType = new Map<number, (typeof out)[number]>();
  for (const row of out) {
    const prev = earliestByType.get(row.type);
    if (!prev || row.date < prev.date) earliestByType.set(row.type, row);
  }
  const keep = new Set(earliestByType.values());
  let room = Math.max(0, MOVIE_AVAILABILITY_MAX_ROWS - keep.size);
  return out.filter((row) => {
    if (keep.has(row)) return true;
    if (room <= 0) return false;
    room--;
    return true;
  });
}

// -- TMDB response shapes (only the fields we read) --------------------------

interface Genre {
  name: string;
}
interface ExternalIds {
  imdb_id?: string | null;
  tvdb_id?: number | null;
}
interface TmdbMovie {
  credits?: unknown;
  id: number;
  title?: string;
  original_title?: string;
  overview?: string;
  release_date?: string;
  runtime?: number | null;
  tagline?: string;
  status?: string;
  genres?: Genre[];
  poster_path?: string | null;
  backdrop_path?: string | null;
  images?: unknown;
  belongs_to_collection?: { id: number; name: string } | null;
  external_ids?: ExternalIds;
  alternative_titles?: { titles?: { iso_3166_1: string; title: string }[] };
  release_dates?: {
    results?: {
      iso_3166_1: string;
      release_dates?: { type: number; release_date: string; certification?: string }[];
    }[];
  };
  translations?: { translations?: TmdbTranslation[] };
}
interface TmdbSeries {
  credits?: unknown;
  id: number;
  name?: string;
  original_name?: string;
  overview?: string;
  first_air_date?: string;
  status?: string;
  genres?: Genre[];
  number_of_seasons?: number | null;
  number_of_episodes?: number | null;
  networks?: { id?: number; name?: string; logo_path?: string | null }[];
  episode_run_time?: number[];
  poster_path?: string | null;
  backdrop_path?: string | null;
  images?: unknown;
  external_ids?: ExternalIds;
  alternative_titles?: { results?: { iso_3166_1: string; title: string }[] };
  translations?: { translations?: TmdbTranslation[] };
}
interface TmdbSeason {
  id?: number;
  name?: string;
  overview?: string;
  season_number?: number;
  air_date?: string;
  poster_path?: string | null;
  episodes?: unknown[];
}
interface TmdbEpisode {
  runtime?: number | null;
  id?: number;
  name?: string;
  overview?: string;
  season_number?: number;
  episode_number?: number;
  air_date?: string;
  still_path?: string | null;
  external_ids?: ExternalIds;
}
interface TmdbPerson {
  id: number;
  name?: string;
  biography?: string;
  birthday?: string | null;
  deathday?: string | null;
  known_for_department?: string;
  profile_path?: string | null;
  external_ids?: ExternalIds;
}
interface TmdbCollection {
  id: number;
  name?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  parts?: {
    id: number;
    title?: string;
    original_title?: string;
    release_date?: string;
    poster_path?: string | null;
  }[];
}

export interface TmdbSearchHit {
  tmdbId: string;
  title: string;
  originalTitle: string | null;
  year: number | null;
  date: string | null;
  overview: string | null;
  posterUrl: string | null;
  backdropUrl: string | null;
  voteAverage: number | null;
  popularity: number | null;
  language: string | null;
  /** TV search only: TMDB genre ids and ISO 3166 origin countries (series type suggestion). */
  genreIds?: number[];
  originCountry?: string[];
}
export interface TmdbEpisodeIdentity {
  tmdbEpisodeId: string;
  tmdbSeriesId: string;
  season: number;
  episode: number;
}

export interface TmdbSeriesStructure {
  tmdbId: string;
  title: string;
  year: number | null;
  status: string | null;
  inProduction: boolean;
  type: string | null;
  seasons: {
    seasonNumber: number;
    name: string | null;
    episodeCount: number;
    airDate: string | null;
  }[];
}
export interface TmdbEpisodeSummary {
  tmdbId: string | null;
  seasonNumber: number;
  episodeNumber: number;
  title: string | null;
  airDate: string | null;
  overview: string | null;
  runtime: number | null;
}
function movieHit(m: TmdbSearchMovie): TmdbSearchHit {
  return {
    tmdbId: String(m.id),
    title: m.title ?? m.original_title ?? "Untitled",
    originalTitle: m.original_title ?? null,
    year: yearOf(m.release_date) ?? null,
    date: m.release_date || null,
    overview: m.overview || null,
    posterUrl: m.poster_path ? `${IMG}/w342${m.poster_path}` : null,
    backdropUrl: m.backdrop_path ? `${IMG}/w780${m.backdrop_path}` : null,
    voteAverage: m.vote_average ?? null,
    popularity: m.popularity ?? null,
    language: m.original_language ?? null,
  };
}
function tvHit(s: TmdbSearchTv): TmdbSearchHit {
  return {
    tmdbId: String(s.id),
    title: s.name ?? s.original_name ?? "Untitled",
    originalTitle: s.original_name ?? null,
    year: yearOf(s.first_air_date) ?? null,
    date: s.first_air_date || null,
    overview: s.overview || null,
    posterUrl: s.poster_path ? `${IMG}/w342${s.poster_path}` : null,
    backdropUrl: s.backdrop_path ? `${IMG}/w780${s.backdrop_path}` : null,
    voteAverage: s.vote_average ?? null,
    popularity: s.popularity ?? null,
    language: s.original_language ?? null,
    genreIds: (s.genre_ids ?? []).filter((g) => Number.isSafeInteger(g)),
    originCountry: (s.origin_country ?? []).filter(
      (c) => typeof c === "string" && /^[A-Z]{2}$/.test(c)
    ),
  };
}
interface TmdbSearchMovie {
  id: number;
  title?: string;
  original_title?: string;
  release_date?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
  popularity?: number;
  original_language?: string;
}
interface TmdbSearchTv {
  id: number;
  name?: string;
  original_name?: string;
  first_air_date?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  vote_average?: number;
  popularity?: number;
  original_language?: string;
  genre_ids?: number[];
  origin_country?: string[];
}
interface TmdbSeriesDetail {
  id: number;
  external_ids?: ExternalIds;
  name?: string;
  first_air_date?: string;
  status?: string;
  in_production?: boolean;
  type?: string;
  seasons?: {
    season_number: number;
    name?: string;
    episode_count?: number;
    air_date?: string | null;
  }[];
}
interface TmdbSeasonEpisode {
  id?: number;
  season_number?: number;
  episode_number: number;
  name?: string;
  air_date?: string | null;
  overview?: string;
  runtime?: number | null;
}

function episodeOrderObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("tmdb: invalid episode order object");
  return value as Record<string, unknown>;
}
function episodeOrderInteger(value: unknown, minimum: number, maximum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  )
    throw new Error("tmdb: invalid episode order number");
  return value;
}
function episodeOrderText(value: unknown, limit: number): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > limit ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    throw new Error("tmdb: invalid episode order label");
  return value.trim();
}
function parseEpisodeOrderOption(value: unknown): ProviderEpisodeOrderOption {
  const option = episodeOrderObject(value);
  const id = episodeOrderText(option.id, 128);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("tmdb: invalid episode order identity");
  return {
    id,
    name: episodeOrderText(option.name, 300),
    type: episodeOrderInteger(option.type, 1, 7),
    episodeCount: episodeOrderInteger(option.episode_count, 0, 5000),
    groupCount: episodeOrderInteger(option.group_count, 0, 1000),
  };
}

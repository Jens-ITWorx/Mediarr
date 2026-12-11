import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { MetadataNoMatchError, RateLimitError } from "../governance.js";
import type { MetadataLookup, MetadataProvider, ProviderFieldValues } from "../orchestrator.js";

/**
 * AniList metadata provider (anime & manga) — the first concrete M24 adapter, proving the
 * resilient + governed contract. Uses the public AniList GraphQL API (https://graphql.anilist.co,
 * no key for reads). Governance (rate policy, attribution, no-credentials) lives in
 * PROVIDER_DESCRIPTORS.anilist; this adapter only knows how to fetch + map. On HTTP 429 it raises
 * RateLimitError so the governor backs off. A provider miss/outage throws (the resilient wrapper
 * then serves cache and never corrupts identity).
 */

const ENDPOINT = "https://graphql.anilist.co";

const MEDIA_QUERY = `
query ($id: Int, $search: String, $type: MediaType) {
  Media(id: $id, search: $search, type: $type) {
    id
    idMal
    title { romaji english native }
    type
    format
    status
    description(asHtml: false)
    episodes
    chapters
    volumes
    seasonYear
    startDate { year }
    genres
    averageScore
    coverImage { extraLarge large }
    siteUrl
    synonyms
  }
}`;

interface AniListMedia {
  id: number;
  idMal: number | null;
  title: { romaji: string | null; english: string | null; native: string | null };
  type: string;
  format: string | null;
  status: string | null;
  description: string | null;
  episodes: number | null;
  chapters: number | null;
  volumes: number | null;
  seasonYear: number | null;
  startDate: { year: number | null } | null;
  genres: string[] | null;
  averageScore: number | null;
  coverImage: { extraLarge: string | null; large: string | null } | null;
  siteUrl: string | null;
  synonyms: string[] | null;
}

export class AniListProvider implements MetadataProvider {
  readonly key = "anilist";
  readonly domains = ["anime", "manga"];
  readonly #endpoint: string;

  /** `endpoint` override is for tests; production uses the public AniList GraphQL endpoint. */
  constructor(
    private readonly http: HttpRequester,
    endpoint: string = ENDPOINT
  ) {
    this.#endpoint = endpoint;
  }

  async fetch(lookup: MetadataLookup, opts?: { signal?: AbortSignal }): Promise<ProviderFieldValues> {
    const mediaType = lookup.domain === "manga" ? "MANGA" : "ANIME";
    const variables: Record<string, unknown> = { type: mediaType };
    if (lookup.aliasValue && /^\d+$/.test(lookup.aliasValue)) variables.id = Number(lookup.aliasValue);
    else if (lookup.title) variables.search = lookup.title;
    else throw new Error("anilist: need an anilist id or a title");

    let res;
    try {
      res = await this.http.request(this.#endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query: MEDIA_QUERY, variables }),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      // SafeHttpClient throws on non-2xx; convert 429 to a RateLimitError so the governor backs off
      if (err instanceof HttpRequestError && err.statusCode === 429) {
        const retryAfter = Number(err.headers?.["retry-after"]);
        throw new RateLimitError("anilist", Number.isFinite(retryAfter) ? retryAfter * 1000 : 60_000);
      }
      throw err;
    }
    if (res.statusCode === 429) {
      const retryAfter = Number(res.headers["retry-after"]);
      throw new RateLimitError("anilist", Number.isFinite(retryAfter) ? retryAfter * 1000 : 60_000);
    }
    const body = res.json() as { data?: { Media?: AniListMedia | null }; errors?: { message: string }[] };
    if (body.errors?.length) throw new Error(`anilist: ${body.errors.map((e) => e.message).join("; ")}`);
    const media = body.data?.Media;
    if (!media) throw new MetadataNoMatchError("anilist");

    const title = media.title.english ?? media.title.romaji ?? media.title.native ?? lookup.title ?? "";
    const fields: Record<string, unknown> = {
      title,
      ...(media.description ? { overview: stripHtml(media.description) } : {}),
      ...(media.genres ? { genres: media.genres } : {}),
      ...(media.episodes != null ? { episodeCount: media.episodes } : {}),
      ...(media.chapters != null ? { chapterCount: media.chapters } : {}),
      ...(media.volumes != null ? { volumeCount: media.volumes } : {}),
      ...(media.status ? { status: media.status } : {}),
      ...(media.averageScore != null ? { score: media.averageScore } : {}),
      ...(media.coverImage?.extraLarge || media.coverImage?.large
        ? { poster: media.coverImage.extraLarge ?? media.coverImage.large }
        : {}),
      ...(media.synonyms && media.synonyms.length > 0 ? { alternateTitles: media.synonyms } : {}),
    };
    const year = media.seasonYear ?? media.startDate?.year ?? null;
    if (year != null) fields.year = year;

    const aliases = [{ namespace: lookup.domain, value: String(media.id) }];
    if (media.idMal != null) aliases.push({ namespace: `mal-${lookup.domain}`, value: String(media.idMal) });

    return { fields, aliases, confidence: variables.id ? 0.95 : 0.8 };
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>(\n)?/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+\n/g, "\n")
    .trim();
}

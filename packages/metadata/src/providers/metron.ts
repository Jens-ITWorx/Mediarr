import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { CredentialMissingError, MetadataNoMatchError, RateLimitError } from "../governance.js";
import type { MetadataLookup, MetadataProvider, ProviderFieldValues } from "../orchestrator.js";

/**
 * Metron (metron.cloud) — the alternative comics provider (master TODO 353), a community comic
 * database with an open API. It sits below ComicVine in the fallback matrix: its values fill fields
 * ComicVine left empty, and it keeps the Comics domain enriched when ComicVine is not configured or
 * over its limits. Uses the owner's own Metron account (HTTP basic auth); without one it is a clean
 * no-op. One series per lookup: a title search picks the best match, then the series detail.
 */
const ENDPOINT = "https://metron.cloud/api";
const USER_AGENT = "Mediarr/0.1 (+comics metadata)";

interface MetronSeriesHit {
  id: number;
  series?: string;
  name?: string;
  year_began?: number | null;
}
interface MetronSeries {
  id: number;
  name?: string;
  sort_name?: string;
  year_began?: number | null;
  issue_count?: number | null;
  desc?: string | null;
  publisher?: { id?: number; name?: string } | null;
  genres?: { name?: string }[];
  image?: string | null;
}

export class MetronProvider implements MetadataProvider {
  readonly key = "metron";
  readonly domains = ["comic"];
  readonly #endpoint: string;
  readonly #getCredential: () => Promise<{ username: string; password: string } | null>;

  constructor(
    private readonly http: HttpRequester,
    opts: {
      getCredential: () => Promise<{ username: string; password: string } | null>;
      endpoint?: string;
    }
  ) {
    this.#endpoint = opts.endpoint ?? ENDPOINT;
    this.#getCredential = opts.getCredential;
  }

  async fetch(
    lookup: MetadataLookup,
    opts?: { signal?: AbortSignal }
  ): Promise<ProviderFieldValues> {
    const credential = await this.#getCredential();
    if (!credential) throw new CredentialMissingError("metron");
    const id =
      lookup.aliasValue && /^\d{1,10}$/.test(lookup.aliasValue)
        ? Number(lookup.aliasValue)
        : lookup.title
          ? await this.#search(lookup, credential, opts?.signal)
          : null;
    if (id === null) throw new Error("metron: need a Metron series id or a title");
    const series = await this.#get<MetronSeries>(`/series/${id}/`, credential, opts?.signal);
    const fields: Record<string, unknown> = {};
    if (series.name) fields.title = series.name;
    if (series.desc) fields.overview = series.desc.replace(/<[^>]+>/g, "").trim();
    if (series.year_began) fields.year = series.year_began;
    if (series.issue_count != null && series.issue_count > 0)
      fields.issueCount = series.issue_count;
    if (series.publisher?.name) fields.publisher = series.publisher.name;
    const genres = (series.genres ?? [])
      .map((genre) => genre.name)
      .filter((name): name is string => Boolean(name));
    if (genres.length) fields.genres = genres.slice(0, 12);
    if (series.image && series.image.startsWith("https://")) fields.cover = series.image;
    return {
      fields,
      aliases: [{ namespace: "metron-series", value: String(series.id) }],
      confidence: lookup.aliasValue ? 0.85 : 0.6,
    };
  }

  async #search(
    lookup: MetadataLookup,
    credential: { username: string; password: string },
    signal?: AbortSignal
  ): Promise<number> {
    const query = new URLSearchParams({ name: lookup.title! });
    if (lookup.year) query.set("year_began", String(lookup.year));
    const page = await this.#get<{ results?: MetronSeriesHit[] }>(
      `/series/?${query.toString()}`,
      credential,
      signal
    );
    const results = page.results ?? [];
    const wanted = lookup.title!.trim().toLowerCase();
    const named = (hit: MetronSeriesHit) => (hit.name ?? hit.series ?? "").toLowerCase();
    const best =
      results.find(
        (hit) => named(hit) === wanted && (!lookup.year || hit.year_began === lookup.year)
      ) ??
      results.find((hit) => named(hit).startsWith(wanted)) ??
      results[0];
    if (!best) throw new MetadataNoMatchError("metron");
    return best.id;
  }

  async #get<T>(
    pathAndQuery: string,
    credential: { username: string; password: string },
    signal?: AbortSignal
  ): Promise<T> {
    try {
      const response = await this.http.request(`${this.#endpoint}${pathAndQuery}`, {
        method: "GET",
        headers: {
          accept: "application/json",
          "user-agent": USER_AGENT,
          authorization: `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString("base64")}`,
        },
        ...(signal ? { signal } : {}),
      });
      return response.json() as T;
    } catch (err) {
      if (err instanceof HttpRequestError && err.statusCode === 429) {
        const retryAfter = Number(err.headers?.["retry-after"]);
        throw new RateLimitError(
          "metron",
          Number.isFinite(retryAfter) ? retryAfter * 1000 : 60_000
        );
      }
      if (err instanceof HttpRequestError && err.statusCode === 404)
        throw new MetadataNoMatchError("metron");
      throw err;
    }
  }
}

import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { CredentialMissingError, RateLimitError } from "../governance.js";
import type { MetadataLookup, MetadataProvider, ProviderFieldValues } from "../orchestrator.js";

/**
 * ComicVine metadata provider (comics). ComicVine's API is non-commercial-oriented, requires
 * attribution, imposes strict per-key request limits and recommends caching — all declared in
 * PROVIDER_DESCRIPTORS.comicvine (usage policy) and enforced by governance (conservative adaptive
 * budget) + resilience (aggressive caching). This adapter maps one entity per exact-id lookup and
 * exposes only a small bounded volume candidate page for explicit Add selection. It raises
 * RateLimitError on ComicVine's over-limit responses.
 *
 * ComicVine's object hierarchy (publisher -> volume -> issue) is EVIDENCE for Mediarr's Comics
 * domain, not its canonical model. Entity is chosen by the alias id prefix:
 *   volume (series)  ids look like "4050-<n>"   (a bare number is treated as a volume id too)
 *   issue            ids look like "4000-<n>"
 * Volume candidates are enumerated through an explicit bounded lookup, while metadata refreshes
 * require a previously confirmed exact alias. Credential is resolved at request time (env
 * fallback); a missing key -> CredentialMissingError (a clean skip, so the Comics domain stays
 * functional without ComicVine).
 *
 * Robust to real ComicVine data: decimal issue numbers ("1.5"), specials ("Annual 1", "½"),
 * unusual numbering, missing fields and partial metadata. Issue numbers are kept as RAW STRINGS —
 * never coerced to an integer.
 */

const ENDPOINT = "https://comicvine.gamespot.com/api";
const USER_AGENT = "Mediarr/0.1 (+comics metadata)";
const ISSUE_PREFIX = "4000-";
const VOLUME_PREFIX = "4050-";

export interface ComicVineVolumeCandidate {
  id: string;
  title: string;
  year: number | null;
  publisher: string | null;
  issueCount: number | null;
  coverUrl: string | null;
}

export class ComicVineProvider implements MetadataProvider {
  readonly key = "comicvine";
  readonly domains = ["comic"];
  readonly #endpoint: string;
  readonly #getApiKey: () => Promise<string | null>;

  constructor(
    private readonly http: HttpRequester,
    opts: { getApiKey: () => Promise<string | null>; endpoint?: string }
  ) {
    this.#endpoint = opts.endpoint ?? ENDPOINT;
    this.#getApiKey = opts.getApiKey;
  }

  async fetch(
    lookup: MetadataLookup,
    opts?: { signal?: AbortSignal }
  ): Promise<ProviderFieldValues> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("comicvine");

    const alias = lookup.aliasValue;
    // Explicit catalogue enumeration is used by the Comics Add review flow. It remains a normal
    // foreground provider request through the shared governor/cache/resilience wrapper.
    if (alias === "mediarr-volume-candidates") {
      const candidates = await this.#searchVolumes(lookup.title ?? "", apiKey, opts?.signal);
      return { fields: { volumeCandidates: candidates }, confidence: 1 };
    }
    if (alias && alias.startsWith(ISSUE_PREFIX)) return this.#issue(alias, apiKey, opts?.signal);
    if (alias)
      return this.#volume(
        alias.startsWith(VOLUME_PREFIX) ? alias : `${VOLUME_PREFIX}${alias}`,
        apiKey,
        opts?.signal
      );
    throw new Error(
      "comicvine: an exact ComicVine volume id is required; use explicit volume search and selection"
    );
  }

  async searchVolumes(query: string, signal?: AbortSignal): Promise<ComicVineVolumeCandidate[]> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("comicvine");
    return this.#searchVolumes(query, apiKey, signal);
  }

  async #searchVolumes(
    query: string,
    apiKey: string,
    signal?: AbortSignal
  ): Promise<ComicVineVolumeCandidate[]> {
    const normalized = query.trim();
    if (normalized.length < 2 || normalized.length > 120)
      throw new Error("comicvine: query must contain 2–120 characters");
    const found = await this.#get<CvVolume[]>(
      "/search",
      apiKey,
      {
        query: normalized,
        resources: "volume",
        limit: "10",
        field_list: "id,name,start_year,count_of_issues,publisher,image",
      },
      signal
    );
    return (Array.isArray(found) ? found : []).flatMap((v) => {
      if (!Number.isSafeInteger(v.id) || v.id <= 0 || !v.name?.trim()) return [];
      const year = toYear(v.start_year);
      const issueCount = numberOrUndefined(v.count_of_issues);
      return [
        {
          id: withPrefix(v.id, VOLUME_PREFIX),
          title: v.name.trim(),
          year: year ?? null,
          publisher: v.publisher?.name?.trim() || null,
          issueCount:
            issueCount != null && Number.isInteger(issueCount) && issueCount >= 0
              ? issueCount
              : null,
          coverUrl: safeImageUrl(
            v.image?.original_url ?? v.image?.super_url ?? v.image?.medium_url
          ),
        },
      ];
    });
  }

  // -- entities --------------------------------------------------------------

  async #volume(id: string, apiKey: string, signal?: AbortSignal): Promise<ProviderFieldValues> {
    const v = await this.#get<CvVolume>(
      `/volume/${id}`,
      apiKey,
      {
        field_list: "id,name,deck,description,start_year,count_of_issues,publisher,image",
      },
      signal
    );
    const fields: Record<string, unknown> = {};
    put(fields, "title", v.name);
    put(fields, "overview", stripHtml(v.description) || v.deck || undefined);
    put(fields, "year", toYear(v.start_year));
    put(fields, "issueCount", numberOrUndefined(v.count_of_issues));
    put(fields, "publisher", v.publisher?.name || undefined);
    putImage(fields, "cover", v.image);

    const aliases = [{ namespace: "comic", value: withPrefix(v.id, VOLUME_PREFIX) }];
    if (v.publisher?.id != null)
      aliases.push({ namespace: "comicvine-publisher", value: String(v.publisher.id) });
    return { fields, aliases, confidence: 0.9 };
  }

  async #issue(id: string, apiKey: string, signal?: AbortSignal): Promise<ProviderFieldValues> {
    const i = await this.#get<CvIssue>(
      `/issue/${id}`,
      apiKey,
      {
        field_list:
          "id,name,issue_number,cover_date,store_date,deck,description,volume,image,person_credits",
      },
      signal
    );
    if (!Number.isSafeInteger(i.id) || i.id <= 0 || withPrefix(i.id, ISSUE_PREFIX) !== id)
      throw new Error("comicvine: issue response did not match the exact requested id");
    const fields: Record<string, unknown> = {};
    put(fields, "title", i.name || undefined);
    // issue numbers are unstructured: "1", "1.5", "0", "½", "Annual 1" — keep the raw string.
    if (i.issue_number != null && String(i.issue_number) !== "")
      fields.issueNumber = String(i.issue_number);
    put(fields, "overview", stripHtml(i.description) || i.deck || undefined);
    put(fields, "releaseDate", i.cover_date || i.store_date || undefined);
    put(fields, "year", toYear(i.cover_date ?? i.store_date));
    putImage(fields, "cover", i.image);
    const creators = (i.person_credits ?? [])
      .map((c) => (c.role ? `${c.name} (${c.role})` : c.name))
      .filter(Boolean);
    if (creators.length > 0) fields.creators = creators;
    // Preserve the actual structured provider credit. Legacy presentation strings are not reversible.
    const credits = i.person_credits;
    const complete =
      Array.isArray(credits) &&
      credits.length <= 128 &&
      credits.every(
        (c) =>
          c &&
          typeof c.name === "string" &&
          c.name.trim().length > 0 &&
          c.name.length <= 256 &&
          (!c.role || (typeof c.role === "string" && c.role.length <= 128))
      );
    fields.issueCreatorCredits = {
      issueId: withPrefix(i.id, ISSUE_PREFIX),
      complete,
      credits: complete ? credits.map((c) => ({ name: c.name, role: c.role ?? null })) : [],
    };

    const aliases = [{ namespace: "comic-issue", value: withPrefix(i.id, ISSUE_PREFIX) }];
    if (i.volume?.id != null)
      aliases.push({ namespace: "comic", value: withPrefix(i.volume.id, VOLUME_PREFIX) });
    return { fields, aliases, confidence: 0.9 };
  }

  // -- HTTP ------------------------------------------------------------------

  async #get<T>(
    path: string,
    apiKey: string,
    query: Record<string, string>,
    signal?: AbortSignal
  ): Promise<T> {
    const url = new URL(`${this.#endpoint}${path}`);
    url.searchParams.set("api_key", apiKey);
    url.searchParams.set("format", "json");
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);

    let res;
    try {
      res = await this.http.request(url.toString(), {
        method: "GET",
        headers: { "user-agent": USER_AGENT, accept: "application/json" },
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      // ComicVine signals over-limit with HTTP 429 or 420 ("Enhance Your Calm").
      // HTTP TRANSPORT rate limiting (429 / 420 "Enhance Your Calm").
      if (err instanceof HttpRequestError && (err.statusCode === 429 || err.statusCode === 420)) {
        const retryAfter = Number(err.headers?.["retry-after"]);
        throw new RateLimitError(
          "comicvine",
          Number.isFinite(retryAfter) ? retryAfter * 1000 : 60_000,
          "http-transport",
          err.statusCode
        );
      }
      throw err;
    }

    const body = res.json() as CvEnvelope<T>;
    // PROVIDER PAYLOAD status: ComicVine returns HTTP 200 with an in-body status_code; 107 = rate
    // limit exceeded. This is NOT an HTTP status — tag it as provider-payload so telemetry/backoff
    // never misreport it as a transport code.
    if (body.status_code === 107 || /rate limit|too many/i.test(body.error ?? "")) {
      throw new RateLimitError("comicvine", 60_000, "provider-payload", body.status_code ?? 107);
    }
    if (body.error && body.error !== "OK")
      throw new Error(`comicvine: payload error "${body.error}"`);
    return (body.results ?? body) as T;
  }
}

// -- helpers -----------------------------------------------------------------

function put(fields: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined && value !== null && value !== "") fields[key] = value;
}
function putImage(
  fields: Record<string, unknown>,
  key: string,
  image: CvImage | null | undefined
): void {
  const url = image?.original_url ?? image?.super_url ?? image?.medium_url;
  if (url) fields[key] = url;
}
function withPrefix(id: number, prefix: string): string {
  return `${prefix}${id}`;
}
function numberOrUndefined(v: number | string | null | undefined): number | undefined {
  if (v == null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function toYear(v: string | number | null | undefined): number | undefined {
  if (v == null) return undefined;
  const m = /\d{4}/.exec(String(v));
  return m ? Number(m[0]) : undefined;
}
function safeImageUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}
function stripHtml(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>(\n)?/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+\n/g, "\n")
    .trim();
}

// -- ComicVine response shapes (only fields we read) -------------------------

interface CvEnvelope<T> {
  error?: string;
  status_code?: number;
  results?: T;
}
interface CvImage {
  original_url?: string;
  super_url?: string;
  medium_url?: string;
}
interface CvVolume {
  id: number;
  name?: string;
  deck?: string | null;
  description?: string | null;
  start_year?: string | number | null;
  count_of_issues?: number | string | null;
  publisher?: { id: number; name: string } | null;
  image?: CvImage | null;
}
interface CvIssue {
  id: number;
  name?: string | null;
  issue_number?: string | number | null;
  cover_date?: string | null;
  store_date?: string | null;
  deck?: string | null;
  description?: string | null;
  volume?: { id: number; name?: string } | null;
  image?: CvImage | null;
  person_credits?: { name: string; role?: string }[];
}

import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { canonicalBookIsbn } from "@mediarr/contracts";
import {
  creatorFollowDate,
  type CreatorFollowEntry,
} from "@mediarr/contracts/requests/creator-follow";
import { openLibraryEditionFields } from "./openlibrary-edition.js";
import { MetadataNoMatchError, RateLimitError } from "../governance.js";
import type {
  MetadataLookup,
  MetadataProvider,
  ProviderArtworkCandidate,
  ProviderFieldValues,
} from "../orchestrator.js";

/**
 * Open Library metadata provider (books & audiobooks). Open Library is a LOW-VOLUME API — it is
 * NOT a general bulk backend. This adapter makes exactly ONE request per lookup (no N+1 author/
 * edition fan-out), and the whole subsystem leans on aggressive caching: the descriptor
 * (PROVIDER_DESCRIPTORS.openlibrary) sets a wide min-interval + a small background budget, and
 * the resilient wrapper keeps a long cache TTL + stale-while-revalidate. Enrichment should draw
 * from cache, not hammer the upstream.
 *
 *  - title lookup  -> GET /search.json?title=...&limit=1  (rich single response: author/year/subjects/cover/isbn)
 *  - alias lookup  -> GET /works/{OLID}.json              (single work doc)
 */

const ENDPOINT = "https://openlibrary.org";
const COVERS = "https://covers.openlibrary.org/b/id";
const OLID_RE = /^OL\d+W$/i; // work OLID, e.g. OL45804W
/**
 * Requested explicitly so ONE search response carries the edition-level evidence Books needs
 * (ISBNs, publisher, language, page count) instead of forcing a second edition lookup. Verified
 * against the live `search.json` contract; `fields=*` is documented as expensive and is avoided.
 */
const SEARCH_FIELDS = [
  "key",
  "title",
  "author_name",
  "first_publish_year",
  "isbn",
  "publisher",
  "publish_date",
  "language",
  "number_of_pages_median",
  "subject",
  "cover_i",
  "edition_key",
].join(",");

interface SearchDoc {
  key?: string; // "/works/OL45804W"
  title?: string;
  author_name?: string[];
  first_publish_year?: number;
  cover_i?: number;
  subject?: string[];
  isbn?: string[];
  publisher?: string[];
  publish_date?: string[];
  language?: string[];
  number_of_pages_median?: number;
  edition_key?: string[];
}
interface WorkDoc {
  key?: string;
  title?: string;
  description?: string | { value?: string };
  subjects?: string[];
  covers?: unknown;
  first_publish_date?: string;
}

export class OpenLibraryProvider implements MetadataProvider {
  readonly key = "openlibrary";
  readonly domains = ["book", "audiobook"];
  readonly #endpoint: string;

  /** `endpoint` override is for tests; production uses the public Open Library host. */
  constructor(
    private readonly http: HttpRequester,
    endpoint: string = process.env.OPENLIBRARY_ENDPOINT ?? ENDPOINT
  ) {
    this.#endpoint = endpoint;
  }
  private async creatorRead(
    resource: string,
    signal?: AbortSignal,
    maxResponseBytes = 1024 * 1024
  ) {
    try {
      return await this.http.request(`${this.#endpoint}${resource}`, {
        method: "GET",
        headers: { accept: "application/json" },
        maxResponseBytes,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error instanceof HttpRequestError && error.statusCode === 429) {
        const retryAfter = Number(error.headers?.["retry-after"]);
        throw new RateLimitError(
          "openlibrary",
          Number.isFinite(retryAfter) ? retryAfter * 1000 : 5000
        );
      }
      throw error;
    }
  }
  /** https://openlibrary.org/dev/docs/api/authors — canonical author key, never a name search. */
  async searchCreators(
    query: string,
    signal?: AbortSignal
  ): Promise<{
    results: { personId: string; name: string; knownFor: null }[];
    moreResults: "yes" | "no" | "unknown";
  }> {
    const response = await this.creatorRead(
      `/search/authors.json?q=${encodeURIComponent(query)}&limit=5`,
      signal
    );
    const raw = response.json() as Record<string, unknown>;
    if (!Array.isArray(raw.docs) || raw.docs.length > 5)
      throw new Error("openlibrary: incomplete author choices");
    const results = raw.docs.map((value) => {
      if (!value || typeof value !== "object")
        throw new Error("openlibrary: invalid author choice");
      const row = value as Record<string, unknown>;
      if (
        typeof row.key !== "string" ||
        !/^OL[1-9][0-9]*A$/.test(row.key) ||
        typeof row.name !== "string" ||
        !row.name.trim() ||
        row.name.length > 200
      )
        throw new Error("openlibrary: invalid author choice");
      return { personId: row.key, name: row.name.trim(), knownFor: null };
    });
    return {
      results,
      moreResults:
        typeof raw.numFound === "number" && raw.numFound > results.length
          ? "yes"
          : raw.numFoundExact === true && raw.numFound === results.length
            ? "no"
            : "unknown",
    };
  }
  async creatorAuthor(
    personId: string,
    signal?: AbortSignal
  ): Promise<{ personId: string; name: string; adult: null }> {
    if (!/^OL[1-9][0-9]*A$/.test(personId)) throw new Error("openlibrary: invalid author key");
    const response = await this.creatorRead(`/authors/${personId}.json`, signal);
    const raw = response.json() as Record<string, unknown>;
    if (
      raw.key !== `/authors/${personId}` ||
      typeof raw.name !== "string" ||
      !raw.name.trim() ||
      raw.name.length > 200
    )
      throw new Error("openlibrary: author identity changed or is incomplete");
    return { personId, name: raw.name.trim(), adult: null };
  }
  async creatorAuthorWorks(
    personId: string,
    offset: number,
    today: string,
    signal?: AbortSignal
  ): Promise<{ entries: CreatorFollowEntry[]; nextOffset: number }> {
    if (
      !/^OL[1-9][0-9]*A$/.test(personId) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 1000000 ||
      !creatorFollowDate(today)
    )
      throw new Error("openlibrary: invalid author works request");
    const response = await this.creatorRead(
      `/authors/${personId}/works.json?limit=25&offset=${offset}`,
      signal,
      2 * 1024 * 1024
    );
    const raw = response.json() as Record<string, unknown>;
    if (
      !Array.isArray(raw.entries) ||
      raw.entries.length > 25 ||
      !Number.isSafeInteger(raw.size) ||
      Number(raw.size) < 0 ||
      Number(raw.size) > 1000000
    )
      throw new Error("openlibrary: incomplete author works page");
    if (offset < Number(raw.size) && raw.entries.length === 0)
      throw new Error("openlibrary: author works page is incomplete");
    const entries: CreatorFollowEntry[] = [];
    for (const value of raw.entries) {
      if (!value || typeof value !== "object")
        throw new Error("openlibrary: malformed author work");
      const work = value as Record<string, unknown>;
      if (
        typeof work.key !== "string" ||
        !/^\/works\/OL[1-9][0-9]*W$/.test(work.key) ||
        typeof work.title !== "string" ||
        !work.title.trim() ||
        work.title.length > 300
      )
        throw new Error("openlibrary: invalid author work identity");
      if (
        !Array.isArray(work.authors) ||
        work.authors.length > 100 ||
        !work.authors.some(
          (value) =>
            value &&
            typeof value === "object" &&
            "author" in value &&
            value.author &&
            typeof value.author === "object" &&
            "key" in value.author &&
            value.author.key === `/authors/${personId}`
        )
      )
        continue;
      const date = creatorFollowDate(work.first_publish_date);
      const year = date
        ? Number(date.slice(0, 4))
        : typeof work.first_publish_date === "string" &&
            /^[1-9][0-9]{3}$/.test(work.first_publish_date)
          ? Number(work.first_publish_date)
          : null;
      entries.push({
        providerId: work.key.slice(7),
        domain: "book",
        title: work.title.trim(),
        date,
        year,
        adult: null,
        announcement: date
          ? date >= today
            ? "future-date"
            : "historical"
          : year !== null && year > Number(today.slice(0, 4))
            ? "future-year"
            : "unknown",
      });
    }
    if (new Set(entries.map((entry) => entry.providerId)).size !== entries.length)
      throw new Error("openlibrary: duplicate author works");
    return {
      entries,
      nextOffset:
        offset + raw.entries.length >= Number(raw.size) || raw.entries.length === 0
          ? 0
          : offset + raw.entries.length,
    };
  }

  /**
   * Work search for the add flows (master TODO 124/128): title/author matches with the author
   * names, first publish year, cover, a few ISBNs and the edition count — ONE request, no fan-out.
   */
  async searchWorks(
    query: string,
    limit = 10,
    signal?: AbortSignal
  ): Promise<OpenLibraryWorkHit[]> {
    const url = `${this.#endpoint}/search.json?q=${encodeURIComponent(query)}&limit=${Math.max(1, Math.min(25, limit))}&fields=${SEARCH_FIELDS}`;
    let res;
    try {
      res = await this.http.request(url, {
        method: "GET",
        headers: { accept: "application/json" },
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (err instanceof HttpRequestError && err.statusCode === 429) {
        const retryAfter = Number(err.headers?.["retry-after"]);
        throw new RateLimitError(
          "openlibrary",
          Number.isFinite(retryAfter) ? retryAfter * 1000 : 5000
        );
      }
      throw err;
    }
    const docs = (res.json() as { docs?: SearchDoc[] }).docs ?? [];
    return docs
      .filter((d) => d.key && d.title && olidFromKey(d.key) != null)
      .map((d) => ({
        olid: olidFromKey(d.key!)!,
        title: d.title!,
        authors: d.author_name ?? [],
        firstPublishYear: d.first_publish_year ?? null,
        coverUrl: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : null,
        isbns: (d.isbn ?? []).slice(0, 3),
        subjects: (d.subject ?? []).slice(0, 5),
        languages: (d.language ?? []).slice(0, 3),
        editionCount: d.edition_key?.length ?? 0,
      }));
  }

  async fetch(
    lookup: MetadataLookup,
    opts?: { signal?: AbortSignal }
  ): Promise<ProviderFieldValues> {
    const editionLookup = lookup.aliasValue?.startsWith("edition-isbn:") === true;
    const editionIsbn = editionLookup ? canonicalBookIsbn(lookup.aliasValue!.slice(13)) : null;
    if (editionLookup && !editionIsbn) throw new MetadataNoMatchError("openlibrary");
    const byOlid = lookup.aliasValue && OLID_RE.test(lookup.aliasValue);
    const url = editionIsbn
      ? `${this.#endpoint}/isbn/${editionIsbn}.json`
      : byOlid
        ? `${this.#endpoint}/works/${lookup.aliasValue}.json`
        : lookup.title
          ? `${this.#endpoint}/search.json?title=${encodeURIComponent(lookup.title)}&limit=1&fields=${SEARCH_FIELDS}`
          : null;
    if (!url) throw new Error("openlibrary: need an Open Library work OLID or a title");

    let res;
    try {
      res = await this.http.request(url, {
        method: "GET",
        ...(editionIsbn ? { maxResponseBytes: 512 * 1024 } : {}),
        headers: { accept: "application/json" },
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      if (err instanceof HttpRequestError && err.statusCode === 429) {
        const retryAfter = Number(err.headers?.["retry-after"]);
        throw new RateLimitError(
          "openlibrary",
          Number.isFinite(retryAfter) ? retryAfter * 1000 : 5000
        );
      }
      throw err;
    }

    if (editionIsbn) return openLibraryEditionFields(res.json(), editionIsbn);
    return byOlid
      ? this.#mapWork(res.json() as WorkDoc)
      : this.#mapSearch((res.json() as { docs?: SearchDoc[] }).docs?.[0]);
  }

  #mapSearch(doc: SearchDoc | undefined): ProviderFieldValues {
    if (!doc || !doc.key) throw new MetadataNoMatchError("openlibrary");
    const olid = olidFromKey(doc.key);
    const fields: Record<string, unknown> = {};
    if (doc.title) fields.title = doc.title;
    if (doc.author_name && doc.author_name.length > 0) fields.author = doc.author_name.join(", ");
    if (doc.first_publish_year != null) fields.year = doc.first_publish_year;
    if (doc.subject && doc.subject.length > 0) fields.genres = doc.subject.slice(0, 12);
    if (doc.cover_i != null) fields.cover = `${COVERS}/${doc.cover_i}-L.jpg`;
    // Open Library returns a mixed ISBN array; the two are DIFFERENT identifiers, so they are split
    // by length rather than collapsed into one "isbn" that silently means either.
    const { isbn10, isbn13 } = splitIsbns(doc.isbn);
    if (isbn13) fields.isbn13 = isbn13;
    if (isbn10) fields.isbn10 = isbn10;
    if (doc.publisher && doc.publisher.length > 0) fields.publisher = doc.publisher[0];
    if (doc.language && doc.language.length > 0)
      fields.language = normalizeLanguage(doc.language[0]!);
    // page counts vary wildly across editions; only the MEDIAN is trustworthy enough to record
    if (doc.number_of_pages_median != null && doc.number_of_pages_median > 0) {
      fields.pageCount = doc.number_of_pages_median;
    }
    const publishDate = earliestDate(doc.publish_date);
    if (publishDate) fields.publishDate = publishDate;

    const aliases: { namespace: string; value: string }[] = [];
    if (olid) aliases.push({ namespace: "book", value: olid });
    if (isbn13) aliases.push({ namespace: "isbn", value: isbn13 });
    else if (isbn10) aliases.push({ namespace: "isbn", value: isbn10 });
    return { fields, aliases, confidence: 0.7 };
  }

  #mapWork(doc: WorkDoc): ProviderFieldValues {
    if (!doc || !doc.key) throw new MetadataNoMatchError("openlibrary");
    const olid = olidFromKey(doc.key);
    const description =
      typeof doc.description === "string" ? doc.description : doc.description?.value;
    const fields: Record<string, unknown> = {};
    if (doc.title) fields.title = doc.title;
    if (description) fields.overview = description;
    if (doc.subjects && doc.subjects.length > 0) fields.genres = doc.subjects.slice(0, 12);
    const covers = doc.covers as number[] | undefined;
    if (covers && covers.length > 0 && covers[0]! > 0)
      fields.cover = `${COVERS}/${covers[0]}-L.jpg`;
    const year = parseYear(doc.first_publish_date);
    if (year != null) fields.year = year;

    const aliases = olid ? [{ namespace: "book", value: olid }] : [];
    const artwork = workArtwork(doc.covers);
    // an OLID lookup is authoritative for the work identity
    return {
      fields,
      ...(artwork.length > 0 ? { artwork } : {}),
      aliases,
      confidence: 0.9,
    };
  }
}

function workArtwork(covers: unknown): ProviderArtworkCandidate[] {
  if (!Array.isArray(covers)) return [];
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const cover of covers.slice(0, 200)) {
    if (!Number.isSafeInteger(cover) || (cover as number) <= 0 || seen.has(cover as number))
      continue;
    seen.add(cover as number);
    ids.push(cover as number);
    if (ids.length === 40) break;
  }
  if (ids.length < 2) return [];
  return ids.slice(0, 40).map((cover) => ({
    id: String(cover),
    kind: "poster",
    url: `${COVERS}/${cover}-L.jpg`,
  }));
}

function olidFromKey(key: string): string | null {
  const m = /\/works\/(OL\d+W)/i.exec(key);
  return m ? m[1]! : null;
}

function parseYear(date: string | undefined): number | null {
  if (!date) return null;
  const m = /\d{4}/.exec(date);
  return m ? Number(m[0]) : null;
}

/** Split a mixed ISBN list into its two distinct identifier forms. */
export function splitIsbns(values: string[] | undefined): {
  isbn10: string | null;
  isbn13: string | null;
} {
  let isbn10: string | null = null;
  let isbn13: string | null = null;
  for (const raw of values ?? []) {
    const v = raw.replace(/[^0-9Xx]/g, "").toUpperCase();
    if (v.length === 13 && !isbn13) isbn13 = v;
    else if (v.length === 10 && !isbn10) isbn10 = v;
  }
  return { isbn10, isbn13 };
}

/** Open Library reports languages as MARC codes ("eng"); normalize to a 2-letter code when known. */
function normalizeLanguage(code: string): string {
  const marc: Record<string, string> = {
    eng: "en",
    ger: "de",
    deu: "de",
    fre: "fr",
    fra: "fr",
    spa: "es",
    ita: "it",
    dut: "nl",
    nld: "nl",
    rus: "ru",
    swe: "sv",
    pol: "pl",
    por: "pt",
    jpn: "ja",
    chi: "zh",
  };
  const c = code.toLowerCase();
  return marc[c] ?? (c.length === 2 ? c : c);
}

/** The earliest parseable publication date across the returned editions. */
function earliestDate(dates: string[] | undefined): string | null {
  let best: number | null = null;
  for (const d of dates ?? []) {
    const m = /(?:^|[^0-9])(1[5-9]\d{2}|20\d{2})(?:[^0-9]|$)/.exec(d);
    if (!m) continue;
    const year = Number(m[1]);
    if (best === null || year < best) best = year;
  }
  return best === null ? null : String(best);
}

export interface OpenLibraryWorkHit {
  olid: string;
  title: string;
  authors: string[];
  firstPublishYear: number | null;
  coverUrl: string | null;
  isbns: string[];
  subjects: string[];
  languages: string[];
  editionCount: number;
}

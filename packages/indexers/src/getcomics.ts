import type { HttpRequester } from "@mediarr/networking";
import { indexerRequestError } from "./request-error.js";
import {
  EMPTY_MODE,
  IndexerRequestError,
  type IndexerCapabilities,
  type IndexerClient,
  type IndexerQuery,
  type RawRelease,
} from "./types.js";

/**
 * GetComics (direct-download comic site, Mylar's "DDL(GetComics)" provider). It has no API: a
 * WordPress search page lists posts, and each post holds download buttons for several file hosts.
 * This client only SEARCHES: every post becomes one release with protocol "direct" whose download
 * URL is the post page itself. Mediarr's built-in GetComics download client opens that page later,
 * picks a mirror and fetches the file, so nothing here ever downloads comic files.
 */

export const GETCOMICS_DEFAULT_URL = "https://getcomics.org";
/** Torznab "Books/Comics": the only category this source serves. */
const COMICS_CATEGORY = 7030;
/** A search spanning more pages is too broad to be about one wanted issue. */
const MAX_PAGES = 2;
const MAX_POSTS_PER_PAGE = 60;
const MAX_TITLE_LENGTH = 300;

export interface GetComicsPost {
  title: string;
  url: string;
  sizeBytes: number | null;
  publishDate: string | null;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
};

/** Decodes the entities WordPress emits in titles (&#8211;, &#038;, &amp; …). */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** "38 MB", "1.2 GB", "900 KB" → bytes; anything else is unknown. */
export function parseGetComicsSize(text: string): number | null {
  const match = /([0-9]+(?:[.,][0-9]+)?)\s*(KB|MB|GB|TB)\b/i.exec(text);
  if (!match) return null;
  const value = Number(match[1]!.replace(",", "."));
  const power = { KB: 1, MB: 2, GB: 3, TB: 4 }[match[2]!.toUpperCase() as "KB" | "MB" | "GB" | "TB"];
  const bytes = Math.round(value * 1024 ** power);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

/** A post URL on the configured site; anything else (ads, other hosts) is ignored. */
function postUrl(raw: string, base: URL): string | null {
  let url: URL;
  try {
    url = new URL(decodeHtmlEntities(raw), base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.hostname.toLowerCase() !== base.hostname.toLowerCase()) return null;
  // category, tag, page and search listings are not posts
  if (/^\/(cat|tag|page|author|dls)\//i.test(url.pathname) || url.pathname === "/" || url.search) return null;
  url.hash = "";
  return url.toString();
}

/** Parses one GetComics search result page into posts. Unparsable articles are skipped. */
export function parseGetComicsSearch(html: string, baseUrl: string): GetComicsPost[] {
  const base = new URL(baseUrl);
  const posts: GetComicsPost[] = [];
  const seen = new Set<string>();
  for (const article of html.match(/<article\b[\s\S]*?<\/article>/gi) ?? []) {
    if (posts.length >= MAX_POSTS_PER_PAGE) break;
    const heading = /<h1[^>]*class="[^"]*\bpost-title\b[^"]*"[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(article);
    if (!heading) continue;
    const url = postUrl(heading[1]!, base);
    const title = decodeHtmlEntities(heading[2]!.replace(/<[^>]*>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
    if (!url || !title || title.length > MAX_TITLE_LENGTH || seen.has(url)) continue;
    seen.add(url);
    const size = /<strong>\s*Size\s*:?\s*<\/strong>\s*:?\s*([^<|]{1,40})/i.exec(article);
    const date = /<time[^>]*datetime="(\d{4}-\d{2}-\d{2})(?:T[^"]*)?"/i.exec(article);
    posts.push({
      title,
      url,
      sizeBytes: size ? parseGetComicsSize(size[1]!) : null,
      publishDate: date ? new Date(`${date[1]}T00:00:00Z`).toISOString() : null,
    });
  }
  return posts;
}

export class GetComicsClient implements IndexerClient {
  constructor(
    private readonly http: HttpRequester,
    private readonly config: { indexerId: string; indexerName: string; url: string }
  ) {}

  #base(): URL {
    let base: URL;
    try {
      base = new URL(this.config.url || GETCOMICS_DEFAULT_URL);
    } catch {
      throw new IndexerRequestError({ kind: "malformed", message: "GetComics URL is not a valid address" });
    }
    if (base.protocol !== "https:")
      throw new IndexerRequestError({ kind: "malformed", message: "GetComics must be reached over https" });
    return new URL(base.origin);
  }

  async fetchCapabilities(): Promise<IndexerCapabilities> {
    return {
      search: { available: true, params: ["q"] },
      tvSearch: { ...EMPTY_MODE },
      movieSearch: { ...EMPTY_MODE },
      musicSearch: { ...EMPTY_MODE },
      bookSearch: { ...EMPTY_MODE },
      categories: [COMICS_CATEGORY],
    };
  }

  async search(query: IndexerQuery, signal?: AbortSignal): Promise<RawRelease[]> {
    // Only comics live here: a query restricted to other categories is not for this source.
    if (query.categories?.length && !query.categories.some((c) => c === COMICS_CATEGORY || c === 7000))
      return [];
    const text = [query.q, query.issue].map((part) => part?.trim() ?? "").filter(Boolean).join(" ");
    if (!text) return [];
    const base = this.#base();
    const releases: RawRelease[] = [];
    const seen = new Set<string>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = new URL(page === 1 ? "/" : `/page/${page}/`, base);
      url.searchParams.set("s", text);
      let html: string;
      try {
        const response = await this.http.request(url, { ...(signal ? { signal } : {}) });
        html = response.text();
      } catch (error) {
        // WordPress answers a page past the last one with 404: that is the end, not a failure.
        if (page > 1) break;
        throw indexerRequestError(error, signal);
      }
      const posts = parseGetComicsSearch(html, base.toString());
      for (const post of posts) {
        if (seen.has(post.url)) continue;
        seen.add(post.url);
        releases.push({
          protocol: "direct",
          indexerId: this.config.indexerId,
          indexerName: this.config.indexerName,
          title: post.title,
          guid: post.url,
          downloadUrl: post.url,
          magnetUrl: null,
          infohash: null,
          sizeBytes: post.sizeBytes,
          publishDate: post.publishDate,
          seeders: null,
          leechers: null,
          categories: [COMICS_CATEGORY],
          flags: [],
        });
      }
      // WordPress shows the "older posts" link only when another page exists.
      if (posts.length === 0 || !/class="[^"]*pagination-older/i.test(html)) break;
    }
    return releases;
  }
}

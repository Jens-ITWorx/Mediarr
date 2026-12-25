import { indexerRequestError } from "./request-error.js";
import { XMLParser } from "fast-xml-parser";
import { type HttpRequester } from "@mediarr/networking";
import {
  EMPTY_MODE,
  IndexerRequestError,
  type IndexerCapabilities,
  type IndexerClient,
  type IndexerQuery,
  type RawRelease,
} from "./types.js";
import { normalizePublishDate } from "./date-normalization.js";
import { feedCount } from "./feed-count.js";
import { feedItems } from "./feed-channel.js";

const TRACKED_ATTRIBUTES = new Set([
  "category",
  "seeders",
  "peers",
  "size",
  "infohash",
  "downloadvolumefactor",
  "tag",
]);
const SAFE_TAG_VALUES = new Set(["anime", "dual-audio", "freeleech", "internal", "verified"]);
const MAX_TRACKED_ATTRIBUTE_VALUES = 64;
const MAX_TRACKED_ATTRIBUTE_VALUE_LENGTH = 128;
const MAX_TRACKED_ATTRIBUTE_VALUES_TOTAL = 256;

export interface TorznabConfig {
  indexerId: string;
  indexerName: string;
  /** base URL up to and including the API path, e.g. https://idx.example/api */
  url: string;
  apiKey: string | null;
  /** API family is the authoritative transport declaration. */
  protocol: "torznab" | "newznab";
}

/**
 * Torznab/Newznab client (they share the RSS-based search API — donor knowledge). Preserved
 * quirks: `torznab:attr` element list, "peers" attr = seeders + leechers (NOT leechers alone).
 * Improvements: caps parsing with supported-params discovery (drives the query planner's
 * capability routing), typed error taxonomy (auth vs rate-limit vs malformed), Retry-After
 * propagation.
 */
export class TorznabClient implements IndexerClient {
  readonly #parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    attributeNamePrefix: "@_",
    isArray: (name) =>
      name === "item" || name === "torznab:attr" || name === "attr" || name === "newznab:attr",
  });

  constructor(
    private readonly http: HttpRequester,
    private readonly config: TorznabConfig
  ) {}

  #url(params: Record<string, string>): string {
    const url = new URL(this.config.url);
    if (this.config.apiKey) url.searchParams.set("apikey", this.config.apiKey);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url.toString();
  }

  async #fetch(params: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    let text: string;
    try {
      const res = await this.http.request(this.#url(params), {
        headers: { accept: "application/rss+xml, application/xml, text/xml" },
        ...(signal ? { signal } : {}),
      });
      text = res.text();
    } catch (err) {
      throw indexerRequestError(err, signal);
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = this.#parser.parse(text, true) as Record<string, unknown>;
    } catch {
      throw new IndexerRequestError({ kind: "malformed", message: "unparsable XML response" });
    }
    const error = parsed["error"] as { "@_code"?: string; "@_description"?: string } | undefined;
    if (error) {
      const code = Number(error["@_code"] ?? 0);
      // Newznab error codes: 100/101/102 auth-class, 500 request limit
      if (code >= 100 && code <= 199) {
        throw new IndexerRequestError({
          kind: "auth",
          message: error["@_description"] ?? `API error ${code}`,
        });
      }
      if (code === 500) {
        throw new IndexerRequestError({
          kind: "rate_limited",
          message: error["@_description"] ?? "request limit reached",
        });
      }
      throw new IndexerRequestError({
        kind: "http",
        message: error["@_description"] ?? `API error ${code}`,
      });
    }
    return parsed;
  }

  async fetchCapabilities(signal?: AbortSignal): Promise<IndexerCapabilities> {
    const parsed = (await this.#fetch({ t: "caps" }, signal)) as CapsResponse;
    const caps = parsed.caps;
    if (!caps)
      throw new IndexerRequestError({ kind: "malformed", message: "caps response missing <caps>" });

    const mode = (m?: CapsMode): { available: boolean; params: string[] } =>
      m && m["@_available"] === "yes"
        ? {
            available: true,
            params: (m["@_supportedParams"] ?? "q")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          }
        : { ...EMPTY_MODE };

    const categories: number[] = [];
    const walk = (cat?: CapsCategory | CapsCategory[]): void => {
      for (const c of Array.isArray(cat) ? cat : cat ? [cat] : []) {
        const id = Number(c["@_id"]);
        if (Number.isFinite(id)) categories.push(id);
        walk(c.subcat);
      }
    };
    walk(caps.categories?.category);

    return {
      search: mode(caps.searching?.search),
      tvSearch: mode(caps.searching?.["tv-search"]),
      movieSearch: mode(caps.searching?.["movie-search"]),
      musicSearch: mode(caps.searching?.["music-search"] ?? caps.searching?.["audio-search"]),
      bookSearch: mode(caps.searching?.["book-search"]),
      categories,
    };
  }

  async search(query: IndexerQuery, signal?: AbortSignal): Promise<RawRelease[]> {
    const params: Record<string, string> = { t: query.mode };
    if (query.q) params["q"] = query.q;
    if (query.imdbid) params["imdbid"] = query.imdbid.replace(/^tt/, "");
    if (query.tmdbid) params["tmdbid"] = query.tmdbid;
    if (query.tvdbid) params["tvdbid"] = query.tvdbid;
    if (query.season != null) params["season"] = String(query.season);
    if (query.ep != null) params["ep"] = String(query.ep);
    if (query.categories?.length) params["cat"] = query.categories.join(",");
    if (query.offset != null) params["offset"] = String(query.offset);
    if (query.limit != null) params["limit"] = String(query.limit);

    const parsed = (await this.#fetch(params, signal)) as RssResponse;
    const items = feedItems(parsed.rss?.channel);
    return items.map((item) => this.#normalizeItem(item));
  }

  #normalizeItem(item: RssItem): RawRelease {
    const attrs = new Map<string, string[]>();
    const truncated = new Set<string>();
    let totalAttributeValues = 0;
    for (const attr of [
      ...(item["torznab:attr"] ?? []),
      ...(item["newznab:attr"] ?? []),
      ...(item.attr ?? []),
    ]) {
      const name = attr["@_name"];
      const value = attr["@_value"];
      if (name != null && value != null) {
        if (!TRACKED_ATTRIBUTES.has(name)) continue;
        const text = String(value);
        const values = attrs.get(name) ?? [];
        if (
          text.length > MAX_TRACKED_ATTRIBUTE_VALUE_LENGTH ||
          values.length >= MAX_TRACKED_ATTRIBUTE_VALUES ||
          totalAttributeValues >= MAX_TRACKED_ATTRIBUTE_VALUES_TOTAL
        ) {
          truncated.add(name);
          continue;
        }
        values.push(text);
        attrs.set(name, values);
        totalAttributeValues++;
      }
    }

    const values = (name: string): string[] => (truncated.has(name) ? [] : (attrs.get(name) ?? []));
    const consistentNumber = (name: string): number | null => {
      const raw = values(name);
      if (raw.length === 0 || raw.some((value) => value.trim() === "")) return null;
      const numbers = raw.map(feedCount);
      if (
        numbers.some((number) => number === null) ||
        numbers.some((number) => number !== numbers[0])
      ) {
        return null;
      }
      return numbers[0]!;
    };
    const seeders = consistentNumber("seeders");
    // donor quirk: torznab "peers" is TOTAL peers (seeders + leechers)
    const peers = consistentNumber("peers");
    const leechers = peers != null && seeders != null ? Math.max(0, peers - seeders) : null;

    const enclosureUrl = item.enclosure?.["@_url"] ?? null;
    const link = typeof item.link === "string" ? item.link : null;
    const magnet = [enclosureUrl, link].find((u) => u?.startsWith("magnet:")) ?? null;
    const download = [enclosureUrl, link].find((u) => u && !u.startsWith("magnet:")) ?? null;

    const sizeAttr = consistentNumber("size");
    const enclosureLength = item.enclosure?.["@_length"];
    const size = feedCount(item.size ?? sizeAttr ?? enclosureLength);

    const categories = [
      ...new Set(
        values("category")
          .filter((value) => value.trim() !== "")
          .map(Number)
          .filter(Number.isSafeInteger)
      ),
    ];
    const factors = values("downloadvolumefactor").map((value) =>
      value.trim() === "" ? NaN : Number(value)
    );
    const isUnambiguouslyFreeleech =
      factors.length > 0 && factors.every((factor) => Number.isFinite(factor) && factor === 0);
    const infohashes = values("infohash").map((value) => value.toLowerCase());
    const infohash =
      infohashes.length > 0 &&
      infohashes.every((value) => value === infohashes[0]) &&
      isInfohash(infohashes[0]!)
        ? infohashes[0]!
        : null;
    const publicAttributes: Record<string, string[]> = {};
    for (const [name, attributeValues] of attrs.entries()) {
      if (truncated.has(name) || attributeValues.length === 0) continue;
      if (name === "tag") {
        const safeValues = attributeValues.filter((value) => isSafeAttributeValue(name, value));
        if (safeValues.length > 0) publicAttributes[name] = safeValues;
      } else if (attributeValues.every((value) => isSafeAttributeValue(name, value))) {
        publicAttributes[name] = attributeValues;
      }
    }

    const guidValue =
      typeof item.guid === "object" && item.guid !== null
        ? (item.guid["#text"] ?? "")
        : (item.guid ?? "");

    return {
      protocol: this.config.protocol === "torznab" ? "torrent" : "usenet",
      indexerId: this.config.indexerId,
      indexerName: this.config.indexerName,
      title: String(item.title ?? ""),
      guid: String(guidValue || link || item.title || ""),
      downloadUrl: download,
      magnetUrl: magnet,
      infohash,
      sizeBytes: size,
      publishDate: normalizePublishDate(item.pubDate),
      seeders,
      leechers,
      categories,
      flags: isUnambiguouslyFreeleech ? ["freeleech"] : [],
      ...(Object.keys(publicAttributes).length > 0 ? { attributes: publicAttributes } : {}),
    };
  }
}

function isSafeAttributeValue(name: string, value: string): boolean {
  if (name === "infohash") return isInfohash(value);
  if (name === "tag") return SAFE_TAG_VALUES.has(value.toLowerCase());
  return /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value));
}

function isInfohash(value: string): boolean {
  return /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value);
}

interface CapsMode {
  "@_available"?: string;
  "@_supportedParams"?: string;
}
interface CapsCategory {
  "@_id"?: string;
  subcat?: CapsCategory | CapsCategory[];
}
interface CapsResponse {
  caps?: {
    searching?: Record<string, CapsMode | undefined>;
    categories?: { category?: CapsCategory | CapsCategory[] };
  };
}
interface RssItem {
  title?: string;
  guid?: string | { "#text"?: string };
  link?: string;
  size?: string | number;
  pubDate?: string;
  enclosure?: { "@_url"?: string; "@_length"?: string };
  "torznab:attr"?: { "@_name"?: string; "@_value"?: string }[];
  "newznab:attr"?: { "@_name"?: string; "@_value"?: string }[];
  attr?: { "@_name"?: string; "@_value"?: string }[];
}
interface RssResponse {
  rss?: { channel?: { item?: RssItem[] } };
}

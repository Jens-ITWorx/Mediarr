import { indexerRequestError } from "./request-error.js";
import { XMLParser } from "fast-xml-parser";
import type { HttpRequester } from "@mediarr/networking";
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

function feedSearchText(value: string): string {
  return value.normalize("NFC").toLowerCase().replace(/[._\s]+/gu, " ").trim();
}

/** Plain RSS 2.0 feed "indexer": no queries — the feed is filtered client-side by title. */
export class RssClient implements IndexerClient {
  readonly #parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false, // Numeric titles and GUIDs can have significant leading zeroes.
    attributeNamePrefix: "@_",
    isArray: (name) => name === "item",
  });

  constructor(
    private readonly http: HttpRequester,
    private readonly config: {
      indexerId: string;
      indexerName: string;
      url: string;
      releaseProtocol?: "torrent" | "usenet";
    }
  ) {}

  async fetchCapabilities(): Promise<IndexerCapabilities> {
    return {
      search: { available: true, params: ["q"] }, // client-side title filter
      tvSearch: { ...EMPTY_MODE },
      movieSearch: { ...EMPTY_MODE },
      musicSearch: { ...EMPTY_MODE },
      bookSearch: { ...EMPTY_MODE },
      categories: [],
    };
  }

  async search(query: IndexerQuery, signal?: AbortSignal): Promise<RawRelease[]> {
    let text: string;
    try {
      const res = await this.http.request(this.config.url, { ...(signal ? { signal } : {}) });
      text = res.text();
    } catch (err) {
      throw indexerRequestError(err, signal);
    }
    let parsed: { rss?: { channel?: { item?: RssFeedItem[] } } };
    try {
      parsed = this.#parser.parse(text, true);
    } catch {
      throw new IndexerRequestError({ kind: "malformed", message: "unparsable RSS feed" });
    }
    const items = feedItems(parsed.rss?.channel);
    const literal = query.q?.toLowerCase() ?? "";
    const needle = feedSearchText(literal);
    return items
      .filter((item) => {
        const title = String(item.title ?? "");
        return !literal || title.toLowerCase().includes(literal) ||
          (needle.length > 0 && feedSearchText(title).includes(needle));
      })
      .map((item) => {
        const link = typeof item.link === "string" ? item.link.trim() || null : null;
        const url = item.enclosure?.["@_url"]?.trim() || link;
        return {
          protocol: this.config.releaseProtocol ?? "unknown",
          indexerId: this.config.indexerId,
          indexerName: this.config.indexerName,
          title: String(item.title ?? ""),
          guid: String(
            (typeof item.guid === "object" ? item.guid?.["#text"] : item.guid) ||
              link ||
              item.title ||
              ""
          ),
          downloadUrl: url?.startsWith("magnet:") ? null : url,
          magnetUrl: url?.startsWith("magnet:") ? url : null,
          infohash: null,
          sizeBytes: feedCount(item.enclosure?.["@_length"]),
          publishDate: normalizePublishDate(item.pubDate),
          seeders: null,
          leechers: null,
          categories: [],
          flags: [],
        };
      });
  }
}

interface RssFeedItem {
  title?: string;
  link?: string;
  guid?: string | { "#text"?: string };
  pubDate?: string;
  enclosure?: { "@_url"?: string; "@_length"?: string };
}

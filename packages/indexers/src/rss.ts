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

/** Plain RSS 2.0 feed "indexer": no queries — the feed is filtered client-side by title. */
export class RssClient implements IndexerClient {
  readonly #parser = new XMLParser({
    ignoreAttributes: false,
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
      parsed = this.#parser.parse(text);
    } catch {
      throw new IndexerRequestError({ kind: "malformed", message: "unparsable RSS feed" });
    }
    const channel = parsed.rss?.channel;
    if (!channel || typeof channel !== "object") {
      throw new IndexerRequestError({ kind: "malformed", message: "response is missing the RSS channel" });
    }
    const items = channel.item ?? [];
    const needle = query.q?.toLowerCase();
    return items
      .filter(
        (item) =>
          !needle ||
          String(item.title ?? "")
            .toLowerCase()
            .includes(needle)
      )
      .map((item) => {
        const link = typeof item.link === "string" ? item.link : null;
        const enclosure = item.enclosure?.["@_url"] ?? null;
        const url = enclosure ?? link;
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
          sizeBytes: item.enclosure?.["@_length"] ? Number(item.enclosure["@_length"]) : null,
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

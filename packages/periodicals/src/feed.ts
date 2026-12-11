import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";

/**
 * Periodical feeds (master TODO 358): RSS 2.0 items with an <enclosure>, or Atom entries with a
 * <link rel="enclosure">. Each item is one issue; its edition is the enclosure's format. Only
 * PDF, EPUB and CBZ are recognised — anything else is listed with format null and never fetched.
 */
export type PeriodicalFormat = "pdf" | "epub" | "cbz";
export const PERIODICAL_FORMATS: readonly PeriodicalFormat[] = ["pdf", "epub", "cbz"];

export interface PeriodicalFeedMeta {
  title: string;
  publisher: string | null;
  description: string | null;
  language: string | null;
}

export interface PeriodicalFeedItem {
  guid: string;
  title: string;
  publishedAt: string | null;
  enclosureUrl: string | null;
  enclosureType: string | null;
  enclosureLength: number | null;
  format: PeriodicalFormat | null;
  /** OM110: every enclosure the item offers, in feed order (the first is the fields above). */
  enclosures?: PeriodicalEnclosure[];
  /** Explicit reader only; never imported as a file or persisted as identity evidence. */
  readingContent?: { format: "html" | "text"; body: string; source: "rss-content" | "rss-description" | "atom-content" | "atom-summary" };
  readingUnavailable?: "body-too-large" | "unsupported-content-type";
}

export interface PeriodicalEnclosure {
  url: string | null;
  type: string | null;
  length: number | null;
  format: PeriodicalFormat | null;
}

/**
 * OM110: the enclosure to use for an issue, by the publication's format preference order:
 * the first preferred format the item offers, else its first enclosure (listed, never fetched
 * when its format is not accepted). The item's guid is untouched so identity stays stable.
 */
export function chooseEnclosure(item: PeriodicalFeedItem, preference: readonly PeriodicalFormat[]): PeriodicalFeedItem {
  const offered = item.enclosures ?? [];
  for (const format of preference) {
    const match = offered.find((enclosure) => enclosure.format === format && enclosure.url);
    if (match)
      return { ...item, enclosureUrl: match.url, enclosureType: match.type, enclosureLength: match.length, format: match.format };
  }
  return item;
}

function enclosureOf(url: string | null, type: string | null, rawLength: string): PeriodicalEnclosure {
  const length = Number(rawLength);
  return { url, type, length: Number.isFinite(length) && length > 0 ? length : null, format: formatOf(type, url) };
}

export interface ParsedPeriodicalFeed {
  meta: PeriodicalFeedMeta;
  items: PeriodicalFeedItem[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  isArray: (name) => name === "item" || name === "entry" || name === "link" || name === "enclosure",
});
const readerParser = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: "@_", parseTagValue: false,
  isArray: (name) => name === "item" || name === "entry" || name === "link" || name === "enclosure",
  stopNodes: ["*.content:encoded", "*.description", "*.content", "*.summary"],
});
// Decode exactly one XML layer before the HTML parser. CDATA is already literal HTML/text.
function readerXml(raw: string): string {
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|&(?:lt|gt|amp|quot|apos|#\d+|#x[\da-f]+);/gi, (value: string, cdata: string | undefined) => {
    if (cdata !== undefined) return cdata;
    const named: Record<string,string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&apos;": "'" };
    if (named[value]) return named[value]!;
    const code = value[2] === "x" || value[2] === "X" ? Number.parseInt(value.slice(3,-1),16) : Number.parseInt(value.slice(2,-1),10);
    return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
  });
}
function readingContent(node: Node, atom: boolean): Pick<PeriodicalFeedItem,"readingContent"|"readingUnavailable"> {
  const primary = atom ? node.content : node["content:encoded"];
  const hasPrimary = text(primary).length > 0;
  const selected = hasPrimary ? primary : atom ? node.summary : node.description;
  const raw = text(selected);
  if (!raw) return {};
  if (Buffer.byteLength(raw) > 262144) return { readingUnavailable: "body-too-large" };
  const type = atom && selected && typeof selected === "object" && !Array.isArray(selected) ? text((selected as Node)["@_type"]) || "text" : atom ? "text" : "html";
  if (!["text","html","xhtml"].includes(type)) return { readingUnavailable: "unsupported-content-type" };
  return { readingContent: { format: type === "text" ? "text" : "html", body: readerXml(raw), source: atom ? hasPrimary ? "atom-content" : "atom-summary" : hasPrimary ? "rss-content" : "rss-description" } };
}

function text(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (typeof value === "object" && "#text" in (value as object))
    return text((value as { "#text"?: unknown })["#text"]);
  return "";
}

function toIso(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The format an enclosure declares by MIME type, falling back to the URL's extension. */
export function formatOf(type: string | null, url: string | null): PeriodicalFormat | null {
  const mime = (type ?? "").toLowerCase().split(";")[0]!.trim();
  if (mime === "application/pdf") return "pdf";
  if (mime === "application/epub+zip") return "epub";
  if (mime === "application/vnd.comicbook+zip" || mime === "application/x-cbz") return "cbz";
  const ext = /\.(pdf|epub|cbz)(?:$|[?#])/i.exec(url ?? "")?.[1]?.toLowerCase();
  return ext ? (ext as PeriodicalFormat) : null;
}

/** The format the downloaded bytes actually are (magic numbers), never trusting the feed. */
export function sniffFormat(head: Uint8Array): PeriodicalFormat | null {
  const bytes = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (bytes.length < 30 || bytes.readUInt32LE(0) !== 0x04034b50) return null;
  // EPUB's first entry is the uncompressed "mimetype" file holding application/epub+zip
  const nameLength = bytes.readUInt16LE(26);
  const name = bytes.subarray(30, 30 + nameLength).toString("latin1");
  const start = 30 + nameLength + bytes.readUInt16LE(28);
  if (
    name === "mimetype" &&
    bytes.subarray(start, start + 20).toString("latin1") === "application/epub+zip"
  )
    return "epub";
  return "cbz";
}

function stableGuid(...parts: (string | null)[]): string {
  return createHash("sha256")
    .update(parts.map((part) => part ?? "").join("\u0000"))
    .digest("hex")
    .slice(0, 32);
}

type Node = Record<string, unknown>;

export function parsePeriodicalFeed(xml: string, options: { includeReadingContent?: boolean } = {}): ParsedPeriodicalFeed {
  const doc = (options.includeReadingContent ? readerParser : parser).parse(xml) as {
    rss?: { channel?: Node };
    feed?: Node;
  };
  const channel = doc.rss?.channel;
  if (channel) {
    const items = ((channel.item as Node[] | undefined) ?? []).map((item) => {
      const all = (item.enclosure as Node[] | undefined) ?? [];
      const enclosure = all[0];
      const url = text(enclosure?.["@_url"]) || null;
      const type = text(enclosure?.["@_type"]) || null;
      const length = Number(text(enclosure?.["@_length"]));
      const guidRaw = text(item.guid);
      const title = text(item.title) || "Untitled issue";
      return {
        guid: guidRaw || url || stableGuid(title, text(item.pubDate)),
        title,
        publishedAt: toIso(text(item.pubDate)) ?? toIso(text(item["dc:date"])),
        enclosureUrl: url,
        enclosureType: type,
        enclosureLength: Number.isFinite(length) && length > 0 ? length : null,
        format: formatOf(type, url),
        enclosures: all.map((node) =>
          enclosureOf(text(node["@_url"]) || null, text(node["@_type"]) || null, text(node["@_length"]))
        ),
        ...(options.includeReadingContent ? readingContent(item, false) : {}),
      };
    });
    return {
      meta: {
        title: text(channel.title) || "Untitled publication",
        publisher: text(channel["dc:publisher"]) || text(channel.managingEditor) || null,
        description: text(channel.description) || null,
        language: text(channel.language) || null,
      },
      items,
    };
  }
  const feed = doc.feed;
  if (feed) {
    const items = ((feed.entry as Node[] | undefined) ?? []).map((entry) => {
      const links = (entry.link as Node[] | undefined) ?? [];
      const all = links.filter((link) => text(link["@_rel"]).toLowerCase() === "enclosure");
      const enclosure = all[0];
      const url = text(enclosure?.["@_href"]) || null;
      const type = text(enclosure?.["@_type"]) || null;
      const length = Number(text(enclosure?.["@_length"]));
      const title = text(entry.title) || "Untitled issue";
      const published = text(entry.published) || text(entry.updated);
      return {
        guid: text(entry.id) || url || stableGuid(title, published),
        title,
        publishedAt: toIso(published),
        enclosureUrl: url,
        enclosureType: type,
        enclosureLength: Number.isFinite(length) && length > 0 ? length : null,
        format: formatOf(type, url),
        enclosures: all.map((node) =>
          enclosureOf(text(node["@_href"]) || null, text(node["@_type"]) || null, text(node["@_length"]))
        ),
        ...(options.includeReadingContent ? readingContent(entry, true) : {}),
      };
    });
    const author = (feed.author as Node | undefined) ?? null;
    return {
      meta: {
        title: text(feed.title) || "Untitled publication",
        publisher: (author && text(author.name)) || null,
        description: text(feed.subtitle) || null,
        language: text(feed["@_xml:lang"]) || null,
      },
      items,
    };
  }
  throw new Error("Not an RSS or Atom feed");
}

/** The volume an issue belongs to: its publication year, or "Undated". */
export function volumeLabelFor(publishedAt: string | null): string {
  return publishedAt ? publishedAt.slice(0, 4) : "Undated";
}

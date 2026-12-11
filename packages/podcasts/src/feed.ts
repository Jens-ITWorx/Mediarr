import { XMLParser } from "fast-xml-parser";

/**
 * Podcast RSS parsing: plain RSS 2.0 + the iTunes namespace + the parts of the Podcasting 2.0
 * namespace (https://podcasting2.org/docs/podcast-namespace/1.0) that matter for a subscriber:
 * a stable show guid, chapters and transcripts. Everything is optional; a bare RSS feed still
 * yields a show and its enclosures.
 */
export interface PodcastShowMeta {
  title: string;
  author: string | null;
  description: string | null;
  imageUrl: string | null;
  language: string | null;
  link: string | null;
  categories: string[];
  /** null = the feed does not say */
  explicit: boolean | null;
  /** Podcasting 2.0 <podcast:guid> — survives feed URL moves */
  podcastGuid: string | null;
  /** Podcasting 2.0 extras at show level (master TODO 122) */
  extras: PodcastShowExtras;
}

export interface PodcastPerson {
  name: string;
  role: string | null;
  group: string | null;
  href: string | null;
  img: string | null;
}
export interface PodcastFunding {
  url: string;
  label: string | null;
}
export interface PodcastLiveItem {
  status: "pending" | "live" | "ended" | null;
  start: string | null;
  end: string | null;
  title: string | null;
  link: string | null;
}
export interface PodcastAlternateEnclosure {
  type: string | null;
  length: number | null;
  bitrate: number | null;
  title: string | null;
  sources: string[];
  default: boolean;
}
export interface PodcastShowExtras {
  persons: PodcastPerson[];
  funding: PodcastFunding[];
  liveItems: PodcastLiveItem[];
  /** WebSub (TODO 21): <atom:link rel="hub"> and rel="self" when the feed advertises push */
  websub?: { hub: string; self: string | null } | null;
}
export interface PodcastEpisodeExtras {
  persons: PodcastPerson[];
  alternateEnclosures: PodcastAlternateEnclosure[];
}

export interface PodcastFeedEpisode {
  guid: string;
  title: string;
  enclosureUrl: string | null;
  enclosureType: string | null;
  /** enclosure length attribute in bytes, when the feed states it */
  enclosureLength: number | null;
  publishedAt: string | null; // ISO
  durationSeconds: number | null;
  season: number | null;
  episode: number | null;
  episodeType: "full" | "trailer" | "bonus" | null;
  description: string | null;
  imageUrl: string | null;
  link: string | null;
  chaptersUrl: string | null;
  transcriptUrl: string | null;
  /** Podcasting 2.0 extras at item level (master TODO 121/122) */
  extras: PodcastEpisodeExtras;
}

export interface ParsedFeed {
  show: PodcastShowMeta;
  episodes: PodcastFeedEpisode[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  isArray: (name) =>
    name === "item" ||
    name === "itunes:category" ||
    name === "podcast:transcript" ||
    name === "podcast:person" ||
    name === "podcast:funding" ||
    name === "podcast:liveItem" ||
    name === "podcast:alternateEnclosure" ||
    name === "podcast:source" ||
    name === "atom:link",
});

function websubOf(links: { "@_rel"?: string; "@_href"?: string }[] | undefined) {
  const href = (rel: string) =>
    links?.find((link) => link?.["@_rel"]?.toLowerCase() === rel)?.["@_href"]?.trim() || null;
  const hub = href("hub");
  if (!hub || !/^https:\/\//i.test(hub)) return null; // a hub is reached over https only
  return { hub, self: href("self") };
}

export function parsePodcastFeed(xml: string): ParsedFeed {
  const doc = parser.parse(xml) as { rss?: { channel?: RssChannel } };
  const channel = doc.rss?.channel;
  if (!channel) {
    return {
      show: { title: "Untitled Podcast", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } },
      episodes: [],
    };
  }

  const show: PodcastShowMeta = {
    title: text(channel.title) || "Untitled Podcast",
    author: text(channel["itunes:author"]) || text(channel["itunes:owner"]?.["itunes:name"]) || null,
    description: text(channel["itunes:summary"]) || text(channel.description) || null,
    imageUrl: channel["itunes:image"]?.["@_href"] ?? (channel.image && typeof channel.image === "object" ? text(channel.image.url) : null) ?? null,
    language: text(channel.language) || null,
    link: text(channel.link) || null,
    categories: categoriesOf(channel["itunes:category"]),
    explicit: explicitOf(text(channel["itunes:explicit"])),
    podcastGuid: text(channel["podcast:guid"]) || null,
    extras: {
      persons: personsOf(channel["podcast:person"]),
      funding: (channel["podcast:funding"] ?? []).map((f) => ({ url: text(f?.["@_url"]), label: text(f?.["#text"]) || null })).filter((f) => f.url),
      liveItems: (channel["podcast:liveItem"] ?? []).map((l) => ({
        status: (["pending", "live", "ended"] as const).find((s) => s === text(l?.["@_status"]).toLowerCase()) ?? null,
        start: toIso(text(l?.["@_start"])),
        end: toIso(text(l?.["@_end"])),
        title: text(l?.title) || null,
        link: text(l?.link) || null,
      })),
      websub: websubOf(channel["atom:link"]),
    },
  };

  const items = channel.item ?? [];
  const episodes: PodcastFeedEpisode[] = items.map((it) => {
    const enclosure = it.enclosure;
    const guidRaw = it.guid && typeof it.guid === "object" ? (it.guid as { "#text"?: unknown })["#text"] : it.guid;
    const guid = text(guidRaw) || text(enclosure?.["@_url"]) || text(it.link) || text(it.title);
    const length = Number(enclosure?.["@_length"]);
    const type = text(it["itunes:episodeType"]).toLowerCase();
    return {
      guid: guid || cryptoRandom(),
      title: text(it.title) || "Untitled Episode",
      enclosureUrl: enclosure?.["@_url"] ?? null,
      enclosureType: enclosure?.["@_type"] ?? null,
      enclosureLength: Number.isFinite(length) && length > 0 ? length : null,
      publishedAt: toIso(text(it.pubDate)),
      durationSeconds: parseDuration(text(it["itunes:duration"])),
      season: numOrNull(text(it["itunes:season"])),
      episode: numOrNull(text(it["itunes:episode"])),
      episodeType: type === "full" || type === "trailer" || type === "bonus" ? type : null,
      description: text(it["itunes:summary"]) || text(it.description) || null,
      imageUrl: it["itunes:image"]?.["@_href"] ?? null,
      link: text(it.link) || null,
      chaptersUrl: it["podcast:chapters"]?.["@_url"] ?? null,
      transcriptUrl: (it["podcast:transcript"] ?? []).find((t) => t?.["@_url"])?.["@_url"] ?? null,
      extras: {
        persons: personsOf(it["podcast:person"]),
        alternateEnclosures: (it["podcast:alternateEnclosure"] ?? []).map((a) => ({
          type: text(a?.["@_type"]) || null,
          length: numOrNull(text(a?.["@_length"])),
          bitrate: numOrNull(text(a?.["@_bitrate"])),
          title: text(a?.["@_title"]) || null,
          sources: (a?.["podcast:source"] ?? []).map((s) => text(s?.["@_uri"])).filter(Boolean),
          default: text(a?.["@_default"]).toLowerCase() === "true",
        })),
      },
    };
  });
  return { show, episodes };
}

// -- helpers -----------------------------------------------------------------

function text(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "number") return String(v);
  if (typeof v === "object" && "#text" in (v as object)) return text((v as { "#text"?: unknown })["#text"]);
  return "";
}
function toIso(rfc: string): string | null {
  if (!rfc) return null;
  const d = new Date(rfc);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function parseDuration(v: string): number | null {
  if (!v) return null;
  if (/^\d+$/.test(v)) return Number(v); // seconds
  const parts = v.split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0); // HH:MM:SS or MM:SS
}
function numOrNull(v: string): number | null {
  const n = Number(v);
  return v !== "" && Number.isFinite(n) ? n : null;
}
function explicitOf(v: string): boolean | null {
  const s = v.toLowerCase();
  if (s === "yes" || s === "true" || s === "explicit") return true;
  if (s === "no" || s === "false" || s === "clean") return false;
  return null;
}
/** iTunes categories nest one level ("Society & Culture" › "Documentary"); both levels are kept. */
function categoriesOf(raw: ItunesCategory[] | undefined): string[] {
  const out: string[] = [];
  const walk = (cats: ItunesCategory[] | undefined) => {
    for (const c of cats ?? []) {
      const name = text(c?.["@_text"]);
      if (name && !out.includes(name)) out.push(name);
      const nested = c?.["itunes:category"];
      walk(Array.isArray(nested) ? nested : nested ? [nested] : undefined);
    }
  };
  walk(raw);
  return out.slice(0, 12);
}
function personsOf(raw: PodcastPersonTag[] | undefined): PodcastPerson[] {
  return (raw ?? [])
    .map((p) => ({ name: text(p?.["#text"]), role: text(p?.["@_role"]) || null, group: text(p?.["@_group"]) || null, href: text(p?.["@_href"]) || null, img: text(p?.["@_img"]) || null }))
    .filter((p) => p.name)
    .slice(0, 20);
}
function cryptoRandom(): string {
  return `gen-${Math.random().toString(36).slice(2, 10)}`;
}

interface RssEnclosure {
  "@_url"?: string;
  "@_type"?: string;
  "@_length"?: string;
}
interface ItunesCategory {
  "@_text"?: string;
  "itunes:category"?: ItunesCategory | ItunesCategory[];
}
interface PodcastPersonTag {
  "#text"?: unknown;
  "@_role"?: string;
  "@_group"?: string;
  "@_href"?: string;
  "@_img"?: string;
}
interface RssItem {
  title?: unknown;
  guid?: unknown;
  link?: unknown;
  pubDate?: unknown;
  description?: unknown;
  enclosure?: RssEnclosure;
  "itunes:duration"?: unknown;
  "itunes:season"?: unknown;
  "itunes:episode"?: unknown;
  "itunes:episodeType"?: unknown;
  "itunes:summary"?: unknown;
  "itunes:image"?: { "@_href"?: string };
  "podcast:chapters"?: { "@_url"?: string; "@_type"?: string };
  "podcast:transcript"?: { "@_url"?: string; "@_type"?: string }[];
  "podcast:person"?: PodcastPersonTag[];
  "podcast:alternateEnclosure"?: { "@_type"?: string; "@_length"?: string; "@_bitrate"?: string; "@_title"?: string; "@_default"?: string; "podcast:source"?: { "@_uri"?: string }[] }[];
}
interface RssChannel {
  title?: unknown;
  description?: unknown;
  language?: unknown;
  link?: unknown;
  "itunes:author"?: unknown;
  "itunes:summary"?: unknown;
  "itunes:explicit"?: unknown;
  "itunes:owner"?: { "itunes:name"?: unknown };
  "itunes:image"?: { "@_href"?: string };
  "itunes:category"?: ItunesCategory[];
  "podcast:guid"?: unknown;
  "podcast:person"?: PodcastPersonTag[];
  "podcast:funding"?: { "@_url"?: string; "#text"?: unknown }[];
  "atom:link"?: { "@_rel"?: string; "@_href"?: string }[];
  "podcast:liveItem"?: { "@_status"?: string; "@_start"?: string; "@_end"?: string; title?: unknown; link?: unknown }[];
  image?: { url?: unknown };
  item?: RssItem[];
}

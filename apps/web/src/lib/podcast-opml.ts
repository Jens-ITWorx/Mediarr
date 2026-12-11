/**
 * OM085: OPML import and export of podcast subscriptions. Parsing is a small, bounded attribute
 * reader (no external entities, no DTD), so a hostile file cannot expand or reach the network.
 */
export interface OpmlFeed {
  url: string;
  title: string | null;
}

export const OPML_MAX_BYTES = 2 * 1024 * 1024;
export const OPML_MAX_FEEDS = 1000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function attributes(tag: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of tag.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g))
    map.set(match[1]!.toLowerCase(), decodeXml(match[3] ?? match[4] ?? ""));
  return map;
}

export type OpmlParse = { ok: true; feeds: OpmlFeed[]; skipped: number } | { ok: false; reason: "notOpml" | "tooLarge" | "empty" };

/** The http(s) feeds of an OPML document, de-duplicated, in file order. */
export function parseOpml(text: string): OpmlParse {
  if (text.length > OPML_MAX_BYTES) return { ok: false, reason: "tooLarge" };
  if (!/<opml[\s>]/i.test(text)) return { ok: false, reason: "notOpml" };
  const feeds: OpmlFeed[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const match of text.matchAll(/<outline\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    const url = attrs.get("xmlurl")?.trim();
    if (!url) continue;
    if (!/^https?:\/\//i.test(url) || feeds.length >= OPML_MAX_FEEDS) {
      skipped++;
      continue;
    }
    const key = feedKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    feeds.push({ url, title: attrs.get("title")?.trim() || attrs.get("text")?.trim() || null });
  }
  if (feeds.length === 0 && skipped === 0) return { ok: false, reason: "empty" };
  return { ok: true, feeds, skipped };
}

/** Comparable form of a feed address: scheme and host lower-cased, no trailing slash, no fragment. */
export function feedKey(url: string): string {
  try {
    const parsed = new URL(url.trim());
    parsed.hash = "";
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
  } catch {
    return url.trim();
  }
}

/** Splits imported feeds into those already subscribed and those to add. */
export function classifyOpmlFeeds(feeds: readonly OpmlFeed[], subscribed: readonly string[]) {
  const existing = new Set(subscribed.map(feedKey));
  return {
    toAdd: feeds.filter((feed) => !existing.has(feedKey(feed.url))),
    present: feeds.filter((feed) => existing.has(feedKey(feed.url))),
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** An OPML 2.0 document of the subscriptions (address and title only). */
export function buildOpml(shows: readonly { title: string; feedUrl: string }[], createdAt: string): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    "  <head>",
    "    <title>Mediarr podcasts</title>",
    `    <dateCreated>${escapeXml(new Date(createdAt).toUTCString())}</dateCreated>`,
    "  </head>",
    "  <body>",
    ...shows.map(
      (show) =>
        `    <outline type="rss" text="${escapeXml(show.title)}" xmlUrl="${escapeXml(show.feedUrl)}"/>`
    ),
    "  </body>",
    "</opml>",
    "",
  ];
  return lines.join("\n");
}

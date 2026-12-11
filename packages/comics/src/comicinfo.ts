import { XMLBuilder, XMLParser } from "fast-xml-parser";

/**
 * ComicInfo.xml — the ComicRack/ANSI metadata sidecar embedded inside CBZ/CBR archives. Mediarr
 * reads it as local metadata evidence (usable with NO provider) and can write/update it when
 * organizing. We map only the fields Mediarr uses; unknown fields are preserved on round-trip so
 * writing back never discards a third-party tool's data.
 */

export interface ComicInfo {
  title?: string;
  series?: string;
  number?: string; // issue identifier — a STRING (1, 1.5, -1, ½, Annual 2), never coerced
  count?: number; // total issues in the series when known
  volume?: number;
  summary?: string;
  year?: number;
  month?: number;
  day?: number;
  writer?: string;
  penciller?: string;
  inker?: string;
  colorist?: string;
  letterer?: string;
  coverArtist?: string;
  editor?: string;
  publisher?: string;
  genre?: string;
  web?: string;
  pageCount?: number;
  languageISO?: string;
  format?: string; // e.g. TPB, HC, Annual, One-Shot
  storyArc?: string;
  seriesGroup?: string;
  ageRating?: string;
  /** any elements we do not model, preserved verbatim for a lossless round-trip */
  extra?: Record<string, unknown>;
}

const KNOWN: Record<string, keyof ComicInfo> = {
  Title: "title",
  Series: "series",
  Number: "number",
  Count: "count",
  Volume: "volume",
  Summary: "summary",
  Year: "year",
  Month: "month",
  Day: "day",
  Writer: "writer",
  Penciller: "penciller",
  Inker: "inker",
  Colorist: "colorist",
  Letterer: "letterer",
  CoverArtist: "coverArtist",
  Editor: "editor",
  Publisher: "publisher",
  Genre: "genre",
  Web: "web",
  PageCount: "pageCount",
  LanguageISO: "languageISO",
  Format: "format",
  StoryArc: "storyArc",
  SeriesGroup: "seriesGroup",
  AgeRating: "ageRating",
};
const NUMERIC = new Set<keyof ComicInfo>(["count", "volume", "year", "month", "day", "pageCount"]);
const XML_NAME_BY_FIELD = new Map(Object.entries(KNOWN).map(([xml, field]) => [field, xml] as const));
// ComicInfo element order per the schema (writers before artists, dates before credits, etc.).
const WRITE_ORDER = Object.keys(KNOWN);

/** Parses a ComicInfo.xml document. Missing/blank fields are simply absent. */
export function parseComicInfo(xml: string): ComicInfo {
  const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true });
  const doc = parser.parse(xml) as { ComicInfo?: Record<string, unknown> };
  const root = doc.ComicInfo;
  if (!root || typeof root !== "object") return {};
  const info: ComicInfo = {};
  const extra: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(root)) {
    const field = KNOWN[key];
    if (!field) {
      extra[key] = raw;
      continue;
    }
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value === undefined || value === null || value === "") continue;
    if (NUMERIC.has(field)) {
      const n = Number(String(value));
      if (Number.isFinite(n)) (info[field] as number) = n;
    } else {
      // Number/identifier fields stay STRINGS (1.5, ½, Annual 2) — never coerced.
      (info[field] as string) = String(value);
    }
  }
  if (Object.keys(extra).length > 0) info.extra = extra;
  return info;
}

/** Serializes a ComicInfo back to XML, preserving unknown fields and canonical element order. */
export function serializeComicInfo(info: ComicInfo): string {
  const body: Record<string, unknown> = {};
  for (const key of WRITE_ORDER) {
    const field = KNOWN[key]!;
    const value = info[field];
    if (value !== undefined && value !== null && value !== "") body[key] = value;
  }
  if (info.extra) for (const [k, v] of Object.entries(info.extra)) if (!(k in body)) body[k] = v;
  const builder = new XMLBuilder({
    format: true,
    ignoreAttributes: true,
    suppressEmptyNode: true,
    processEntities: true,
  });
  const xml = builder.build({ ComicInfo: body }) as string;
  return `<?xml version="1.0" encoding="utf-8"?>\n${xml.trim()}\n`;
}

/** Field name for a ComicInfo element (helper for diffs/telemetry). */
export function comicInfoFieldName(xmlTag: string): keyof ComicInfo | undefined {
  return KNOWN[xmlTag];
}
export { XML_NAME_BY_FIELD as comicInfoXmlNames };

import type { SafeResponse } from "@mediarr/networking";

/** Text encodings and JSON paths for definitions (clean-room, ADR 0002). */

function decoder(label: string | undefined): InstanceType<typeof TextDecoder> | null {
  if (!label) return null;
  try {
    return new TextDecoder(label);
  } catch {
    return null;
  }
}

/** Reads a page in the character set the site declares, else the one the definition names. */
export function decodeBody(response: SafeResponse, encoding: string | undefined): string {
  const type = response.headers["content-type"];
  const declared = /charset=["']?([\w-]+)/i.exec(Array.isArray(type) ? (type[0] ?? "") : (type ?? ""))?.[1];
  const chosen = decoder(declared) ?? decoder(encoding);
  return !chosen || chosen.encoding === "utf-8" ? response.text() : chosen.decode(response.body);
}

const singleByte = new Map<string, Map<string, number> | null>();

function byteMap(encoding: string): Map<string, number> | null {
  const known = singleByte.get(encoding);
  if (known !== undefined) return known;
  let map: Map<string, number> | null = null;
  const reader = decoder(encoding);
  if (reader && reader.encoding !== "utf-8" && /^(windows-|iso-8859|koi8|macintosh|ibm866)/.test(reader.encoding)) {
    map = new Map();
    for (let byte = 0; byte < 256; byte++) {
      const char = reader.decode(Uint8Array.of(byte));
      if (char !== "\uFFFD" && !map.has(char)) map.set(char, byte);
    }
  }
  singleByte.set(encoding, map);
  return map;
}

/** Percent-encodes a value the way a form on this site would (a space becomes "+"). */
export function encodeQueryValue(value: string, encoding?: string): string {
  const map = encoding ? byteMap(encoding) : null;
  if (!map) return encodeURIComponent(value).replace(/%20/g, "+").replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  let out = "";
  for (const char of value) {
    if (/[A-Za-z0-9._~-]/.test(char)) out += char;
    else if (char === " ") out += "+";
    else out += `%${(map.get(char) ?? 0x3f).toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

export function encodeForm(values: Record<string, string>, encoding?: string): string {
  return Object.entries(values)
    .map(([key, value]) => `${encodeQueryValue(key, encoding)}=${encodeQueryValue(value, encoding)}`)
    .join("&");
}

/** "a.b[0].c", "$", "$[0].id" → the value at that path, or undefined. */
export function jsonPath(data: unknown, path: string): unknown {
  let current: unknown = data;
  for (const part of path.replace(/^\$/, "").replace(/\[(\d+)\]/g, ".$1").split(".")) {
    if (part === "") continue;
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

const ROW_CONDITION = /:(has|not)\(([^():]+)(?::contains\(([^()]*)\))?\)/g;

/** Rows of a JSON answer: a path, optionally narrowed by ":has(key)", ":not(key)" or ":has(key:contains(text))". */
export function jsonRows(data: unknown, selector: string): unknown[] {
  const at = selector.search(/:(?:has|not)\(/);
  const found = jsonPath(data, at === -1 ? selector : selector.slice(0, at));
  const rows = found == null ? [] : Array.isArray(found) ? (found as unknown[]) : [found];
  if (at === -1) return rows;
  const conditions = [...selector.slice(at).matchAll(ROW_CONDITION)].map(([, kind, key, text]) => ({
    wanted: kind === "has",
    key: key!.trim(),
    text: text?.trim().replace(/^["']|["']$/g, ""),
  }));
  return rows.filter((row) =>
    conditions.every(({ wanted, key, text }) => {
      const value = jsonPath(row, key);
      const hit = value != null && (text === undefined || String(value as string).includes(text));
      return hit === wanted;
    })
  );
}

/** Scalars as text; a list of scalars as "a,b"; anything else has no text. */
export function jsonText(value: unknown): string | null {
  if (value == null) return null;
  if (Array.isArray(value)) {
    return value.every((item) => item !== null && typeof item !== "object") ? value.join(",") : null;
  }
  return typeof value === "object" ? null : String(value as string);
}

const COMMON_WORDS = new Set(["a", "an", "and", "the", "of"]);

function words(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "" && !COMMON_WORDS.has(word));
}

/** Row filter "andmatch": true when the title holds every searched word. */
export function titleHasAllWords(title: string, keywords: string): boolean {
  const present = new Set(words(title));
  return words(keywords).every((word) => present.has(word));
}

/** Public trackers for a release a public site identifies by hash alone (peers also come from DHT). */
const PUBLIC_TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://exodus.desync.com:6969/announce",
];

export function magnetFromHash(hash: string, title: string): string | null {
  const clean = hash.trim();
  if (!/^(?:[a-f0-9]{40}|[a-z2-7]{32})$/i.test(clean)) return null;
  const trackers = PUBLIC_TRACKERS.map((tracker) => `&tr=${encodeURIComponent(tracker)}`).join("");
  return `magnet:?xt=urn:btih:${clean.toLowerCase()}&dn=${encodeURIComponent(title)}${trackers}`;
}

import { BOOK_FORMATS } from "./book-format-policy.js";

/** Local canonical lookup contract. External metadata hits are not library target identities. */
export const PUBLIC_RESOURCE_DOMAINS = ["movie", "series", "album", "book", "audiobook", "comic", "podcast", "game", "creator"] as const;
export interface LibraryResourceHit {
  domain: (typeof PUBLIC_RESOURCE_DOMAINS)[number];
  id: string;
  title: string;
  subtitle: string | null;
  year: number | null;
  resourceRef: string | null;
  to: string;
  /** SN040: optional; only exact states are sent */
  state?: unknown;
  /** SN109: optional; the items this hit is linked to */
  related?: unknown;
}

/** SN044: the known library domains the search says did not answer (unknown names are dropped). */
export function unavailableResourceDomains(value: unknown): LibraryResourceHit["domain"][] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((domain): domain is LibraryResourceHit["domain"] =>
    (PUBLIC_RESOURCE_DOMAINS as readonly unknown[]).includes(domain)))];
}

export type PaletteHitState =
  | { kind: "downloading"; percent: number | null }
  | { kind: "available" | "wanted" | "unmonitored" };

/** SN040: a library hit's state as the palette shows it; anything malformed shows nothing. */
export function paletteHitState(state: unknown): PaletteHitState | null {
  if (!state || typeof state !== "object") return null;
  const value = state as { kind?: unknown; progress?: unknown };
  if (value.kind === "available" || value.kind === "wanted" || value.kind === "unmonitored") return { kind: value.kind };
  if (value.kind !== "downloading") return null;
  const progress = typeof value.progress === "number" && Number.isFinite(value.progress) && value.progress >= 0 && value.progress <= 1 ? value.progress : null;
  return { kind: "downloading", percent: progress === null ? null : Math.round(progress * 100) };
}

export function publicLibraryHits(hits: readonly LibraryResourceHit[]): LibraryResourceHit[] {
  return hits.filter(hit => PUBLIC_RESOURCE_DOMAINS.includes(hit.domain) &&
    typeof hit.id === "string" && hit.id.length > 0 && typeof hit.title === "string" &&
    typeof hit.to === "string" && hit.to.startsWith("/") && !hit.to.startsWith("//") &&
    !hit.to.startsWith("/adult")
  ).slice(0, 12);
}

export function isBookSearchTarget(resourceRef: string): boolean {
  return /^(book-work|book-edition):/.test(resourceRef.trim());
}

export function hasSupportedBookFormat(resourceRef: string, format: string): boolean {
  return !isBookSearchTarget(resourceRef) || BOOK_FORMATS.some(value => value === format);
}

/** SN109: the palette kind of a linked item, from its reference. */
const RELATED_KIND: Record<string, string> = {
  movie: "movie",
  series: "series",
  album: "album",
  artist: "artist",
  track: "track",
  "book-work": "book",
  "audiobook-edition": "audiobook",
  comic: "comic",
  game: "game",
  "creator-media": "creator",
};

export interface RelatedHit {
  kind: string;
  title: string;
  to: string;
}

/** SN109: a hit's linked items that can be opened; anything malformed or off-site is dropped. */
export function relatedHits(value: unknown): RelatedHit[] {
  if (!Array.isArray(value)) return [];
  const out: RelatedHit[] = [];
  for (const entry of value.slice(0, 3)) {
    const e = entry as { ref?: unknown; title?: unknown; route?: unknown } | null;
    if (!e || typeof e.ref !== "string" || typeof e.title !== "string" || !e.title.trim()) continue;
    const kind = RELATED_KIND[e.ref.slice(0, e.ref.lastIndexOf(":"))];
    if (!kind || typeof e.route !== "string" || !e.route.startsWith("/") || e.route.startsWith("//") || e.route.startsWith("/adult")) continue;
    out.push({ kind, title: e.title, to: e.route });
  }
  return out;
}

/** The distinct kinds for the second line ("+ book, soundtrack"), in first-seen order. */
export function relatedKinds(related: readonly RelatedHit[]): string[] {
  return [...new Set(related.map((item) => item.kind))];
}

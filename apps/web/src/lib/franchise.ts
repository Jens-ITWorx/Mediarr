/**
 * SN108: one franchise across media, read from curated related-media links and film collections.
 * The parser fails closed; titles are grouped by media kind in a fixed order.
 */
export interface FranchiseItem {
  ref: string;
  title: string;
  route: string | null;
}

export interface FranchiseCollection {
  id: string;
  title: string;
  domain: string;
  members: { title: string; year: number | null; route: string | null; inLibrary: boolean }[];
}

export interface Franchise {
  items: FranchiseItem[];
  collections: FranchiseCollection[];
  truncated: boolean;
}

const safeRoute = (value: unknown): string | null =>
  typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/adult") ? value : null;

export function parseFranchise(value: unknown): Franchise | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { items?: unknown; collections?: unknown; truncated?: unknown };
  if (!Array.isArray(v.items) || !Array.isArray(v.collections) || typeof v.truncated !== "boolean") return null;
  const items: FranchiseItem[] = [];
  for (const raw of v.items) {
    const e = raw as { ref?: unknown; title?: unknown; route?: unknown } | null;
    if (!e || typeof e.ref !== "string" || typeof e.title !== "string") return null;
    items.push({ ref: e.ref, title: e.title, route: safeRoute(e.route) });
  }
  const collections: FranchiseCollection[] = [];
  for (const raw of v.collections) {
    const c = raw as { id?: unknown; title?: unknown; members?: unknown } | null;
    if (!c || typeof c.id !== "string" || typeof c.title !== "string" || !Array.isArray(c.members)) return null;
    const members: FranchiseCollection["members"] = [];
    for (const m of c.members as Record<string, unknown>[]) {
      if (!m || typeof m.title !== "string" || typeof m.inLibrary !== "boolean") return null;
      members.push({ title: m.title, year: typeof m.year === "number" ? m.year : null, route: safeRoute(m.route), inLibrary: m.inLibrary });
    }
    collections.push({ id: c.id, title: c.title, domain: typeof (c as { domain?: unknown }).domain === "string" ? String((c as { domain?: unknown }).domain) : "movie", members });
  }
  return { items, collections, truncated: v.truncated };
}

/** The media kinds in the order a franchise page lists them, with their palette label kind. */
const KIND_ORDER: readonly [string, string][] = [
  ["movie", "movie"],
  ["series", "series"],
  ["book-work", "book"],
  ["audiobook-edition", "audiobook"],
  ["comic", "comic"],
  ["game", "game"],
  ["album", "album"],
  ["track", "track"],
  ["artist", "artist"],
  ["creator-media", "creator"],
];

export function groupFranchise(items: readonly FranchiseItem[]): { kind: string; items: FranchiseItem[] }[] {
  return KIND_ORDER.flatMap(([prefix, kind]) => {
    const group = items.filter((item) => item.ref.slice(0, item.ref.lastIndexOf(":")) === prefix);
    return group.length ? [{ kind, items: group }] : [];
  });
}

export function franchiseHref(ref: string): string {
  return `/franchise?ref=${encodeURIComponent(ref)}`;
}

/**
 * SN107: a missing part opens the normal add flow of its library with the title filled in
 * (`#add` opens the dialog; the list search carries the title into it).
 */
export function addMissingHref(domain: string, title: string): string {
  const list = domain === "series" || domain === "anime" ? "/series" : "/movies";
  return `${list}?q=${encodeURIComponent(title.trim().slice(0, 200))}#add`;
}

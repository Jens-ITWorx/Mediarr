/**
 * SN047 / SN110: people across the library (book authors, audiobook narrators, music artists).
 * Parsers fail closed; a person is addressed by name on /person?name=….
 */
export type PersonRole = "author" | "narrator" | "artist";

export interface PersonHit {
  name: string;
  roles: PersonRole[];
}

export interface PersonProfile {
  name: string;
  books: { id: string; title: string; year: number | null }[];
  audiobooks: { id: string; title: string; role: "author" | "narrator" }[];
  artists: { id: string; name: string }[];
  truncated: boolean;
}

const ROLES: readonly PersonRole[] = ["author", "narrator", "artist"];

export function parsePeople(value: unknown): PersonHit[] | null {
  const people = (value as { people?: unknown } | null)?.people;
  if (!Array.isArray(people)) return null;
  const hits: PersonHit[] = [];
  for (const entry of people) {
    const e = entry as { name?: unknown; roles?: unknown } | null;
    if (!e || typeof e.name !== "string" || !e.name.trim() || !Array.isArray(e.roles)) return null;
    const roles = e.roles.filter((role): role is PersonRole => ROLES.includes(role as PersonRole));
    if (roles.length === 0) return null;
    hits.push({ name: e.name, roles });
  }
  return hits;
}

const isString = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function parsePersonProfile(value: unknown): PersonProfile | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!isString(v.name) || typeof v.truncated !== "boolean") return null;
  if (!Array.isArray(v.books) || !Array.isArray(v.audiobooks) || !Array.isArray(v.artists)) return null;
  const books: PersonProfile["books"] = [];
  for (const b of v.books as Record<string, unknown>[]) {
    if (!b || !isString(b.id) || !isString(b.title)) return null;
    books.push({ id: b.id, title: b.title, year: typeof b.year === "number" ? b.year : null });
  }
  const audiobooks: PersonProfile["audiobooks"] = [];
  for (const a of v.audiobooks as Record<string, unknown>[]) {
    if (!a || !isString(a.id) || !isString(a.title) || (a.role !== "author" && a.role !== "narrator")) return null;
    audiobooks.push({ id: a.id, title: a.title, role: a.role });
  }
  const artists: PersonProfile["artists"] = [];
  for (const a of v.artists as Record<string, unknown>[]) {
    if (!a || !isString(a.id) || !isString(a.name)) return null;
    artists.push({ id: a.id, name: a.name });
  }
  return { name: v.name, books, audiobooks, artists, truncated: v.truncated };
}

/** The address of a person's page; names are carried as a search value, never as a path. */
export function personHref(name: string): string {
  return `/person?name=${encodeURIComponent(name.trim())}`;
}

/** A person name usable as a link target (bounded, not empty). */
export function linkablePersonName(name: string | null | undefined): string | null {
  const trimmed = name?.trim() ?? "";
  return trimmed.length > 0 && trimmed.length <= 200 ? trimmed : null;
}

/** The palette searches people once at least two characters are typed, outside narrowed scopes. */
export function paletteSearchesPeople(scope: string | null, text: string): boolean {
  return (scope === null || scope === "book" || scope === "music") && text.trim().length >= 2;
}

/** SN061: the maker's other titles of one kind for a breadcrumb menu, the current one marked. */
export function makerSiblings(
  profile: PersonProfile,
  kind: "book" | "audiobook",
  currentId: string
): { label: string; href: string; current: boolean }[] {
  const rows =
    kind === "book"
      ? profile.books.map((book) => ({ id: book.id, label: book.year ? `${book.title} (${book.year})` : book.title, href: `/books/${encodeURIComponent(book.id)}` }))
      : profile.audiobooks
          .filter((book) => book.role === "author")
          .map((book) => ({ id: book.id, label: book.title, href: `/audiobooks/${encodeURIComponent(book.id)}` }));
  return rows.map((row) => ({ label: row.label, href: row.href, current: row.id === currentId }));
}

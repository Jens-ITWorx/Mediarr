import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { sql } from "@mediarr/database";
import { z } from "zod";
import { WAVE1_ROUTE_AUTHORIZATION, authorizeAction } from "../plugins/auth.js";

/**
 * SN047 / SN110: people across the library. Mediarr keeps book authors, audiobook narrators and
 * music artists; it keeps no cast or directors for movies and series, so a person page says that
 * instead of pretending. A person is the name as the library stores it (case-insensitive); two
 * different people with the same name read as one, which the page states. Read-only.
 */
export type PersonRole = "author" | "narrator" | "artist";

const searchSchema = z.object({ q: z.string().trim().min(2).max(100) });
const profileSchema = z.object({ name: z.string().trim().min(1).max(200) });
const SEARCH_LIMIT = 10;
const PROFILE_LIMIT = 200;

/** `%` and `_` typed by a person are literal characters, not wildcards. */
export function likePattern(text: string): string {
  return `%${text.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export interface PersonHit {
  name: string;
  roles: PersonRole[];
}

/** Merge rows of (name, role) into people keyed by lowercased name, best match first. */
export function mergePeople(rows: readonly { name: string; role: PersonRole }[], query: string, limit = SEARCH_LIMIT): PersonHit[] {
  const byKey = new Map<string, PersonHit>();
  for (const row of rows) {
    const name = row.name.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const hit = byKey.get(key) ?? { name, roles: [] };
    if (!hit.roles.includes(row.role)) hit.roles.push(row.role);
    byKey.set(key, hit);
  }
  const needle = query.trim().toLowerCase();
  const rank = (name: string) => {
    const lower = name.toLowerCase();
    if (lower === needle) return 0;
    if (lower.startsWith(needle) || lower.split(/\s+/).some((part) => part.startsWith(needle))) return 1;
    return 2;
  };
  return [...byKey.values()]
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
    .slice(0, limit);
}

export async function searchPeople(db: Db, q: string): Promise<{ people: PersonHit[] }> {
  const pattern = likePattern(q);
  const like = (column: string) => sql<boolean>`lower(${sql.ref(column)}) like ${pattern} escape '\\'`;
  const [authors, narrators, artists] = await Promise.all([
    db.selectFrom("authors").select("name").where(like("authors.name")).limit(25).execute(),
    db.selectFrom("audiobook_narrators").select("name").distinct().where(like("audiobook_narrators.name")).limit(25).execute(),
    db.selectFrom("artists").select("name").where(like("artists.name")).limit(25).execute(),
  ]);
  return {
    people: mergePeople(
      [
        ...authors.map((row) => ({ name: row.name, role: "author" as const })),
        ...narrators.map((row) => ({ name: row.name, role: "narrator" as const })),
        ...artists.map((row) => ({ name: row.name, role: "artist" as const })),
      ],
      q
    ),
  };
}

export interface PersonProfile {
  name: string;
  books: { id: string; title: string; year: number | null }[];
  audiobooks: { id: string; title: string; role: "author" | "narrator" }[];
  artists: { id: string; name: string }[];
  /** more than the bounded number of works exist */
  truncated: boolean;
}

export async function personProfile(db: Db, name: string): Promise<PersonProfile> {
  const key = name.trim().toLowerCase();
  const sameName = (column: string) => sql<boolean>`lower(${sql.ref(column)}) = ${key}`;
  const [books, authored, narrated, artists] = await Promise.all([
    db
      .selectFrom("works")
      .innerJoin("authors", "authors.identity_id", "works.author_identity_id")
      .select(["works.identity_id as id", "works.title", "works.first_published_year as year"])
      .where(sameName("authors.name"))
      .orderBy("works.title")
      .limit(PROFILE_LIMIT + 1)
      .execute(),
    db
      .selectFrom("audiobook_editions")
      .innerJoin("works", "works.identity_id", "audiobook_editions.work_identity_id")
      .innerJoin("authors", "authors.identity_id", "works.author_identity_id")
      .select(["audiobook_editions.identity_id as id", "works.title"])
      .where(sameName("authors.name"))
      .orderBy("works.title")
      .limit(PROFILE_LIMIT + 1)
      .execute(),
    db
      .selectFrom("audiobook_narrators")
      .innerJoin("audiobook_editions", "audiobook_editions.identity_id", "audiobook_narrators.edition_identity_id")
      .innerJoin("works", "works.identity_id", "audiobook_editions.work_identity_id")
      .select(["audiobook_editions.identity_id as id", "works.title"])
      .where(sameName("audiobook_narrators.name"))
      .orderBy("works.title")
      .limit(PROFILE_LIMIT + 1)
      .execute(),
    db
      .selectFrom("artists")
      .select(["identity_id as id", "name"])
      .where(sameName("artists.name"))
      .limit(20)
      .execute(),
  ]);
  const truncated = [books, authored, narrated].some((rows) => rows.length > PROFILE_LIMIT);
  const audiobooks = new Map<string, { id: string; title: string; role: "author" | "narrator" }>();
  for (const row of authored.slice(0, PROFILE_LIMIT)) audiobooks.set(row.id, { id: row.id, title: row.title, role: "author" });
  for (const row of narrated.slice(0, PROFILE_LIMIT))
    if (!audiobooks.has(row.id)) audiobooks.set(row.id, { id: row.id, title: row.title, role: "narrator" });
  return {
    name: name.trim(),
    books: books.slice(0, PROFILE_LIMIT).map((row) => ({ id: row.id, title: row.title, year: row.year })),
    audiobooks: [...audiobooks.values()],
    artists: artists.map((row) => ({ id: row.id, name: row.name })),
    truncated,
  };
}

export function registerPeopleRoutes(app: FastifyInstance, db: Db): void {
  app.get("/people", { schema: { querystring: searchSchema, tags: ["library"] } }, async (req) => {
    authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
    return searchPeople(db, (req.query as z.infer<typeof searchSchema>).q);
  });
  app.get("/people/profile", { schema: { querystring: profileSchema, tags: ["library"] } }, async (req) => {
    authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
    return personProfile(db, (req.query as z.infer<typeof profileSchema>).name);
  });
}

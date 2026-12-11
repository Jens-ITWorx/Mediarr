import { sql, type Db } from "@mediarr/database";
import { ADULT_ROOT_ID, hideAdultRef } from "./adultScope.js";
import { activeTransfersByRef } from "./activeTransfers.js";
import { canonicalBookIsbn } from "@mediarr/contracts";

export const LIBRARY_RESOURCE_DOMAINS = [
  "movie",
  "series",
  "album",
  "book",
  "audiobook",
  "comic",
  "podcast",
  "game",
  "creator",
] as const;
export type LibraryResourceDomain = (typeof LIBRARY_RESOURCE_DOMAINS)[number];
export interface LibraryResourceItem {
  domain: LibraryResourceDomain;
  id: string;
  title: string;
  subtitle: string | null;
  year: number | null;
  resourceRef: string | null;
  to: string;
  /**
   * SN040: what the title is doing, only where it is known exactly: an active grab (with progress),
   * a present file, still wanted, or not monitored. Absent when it cannot be stated.
   */
  state?: { kind: "downloading"; progress: number | null } | { kind: "available" | "wanted" | "unmonitored" };
}
type Row = {
  id: string;
  title: string;
  subtitle: string | null;
  year: number | null;
  route_id: string;
};
// All SQL identifiers and joins below are server-owned constants. Request values are bound parameters.
const definitions = {
  movie: {
    from: "movies m",
    kind: "movie",
    title: "m.title",
    subtitle: "null",
    year: "m.year",
    route: "m.identity_id",
    parents: [],
    files: `select f.file_asset_id from movie_edition_files f join movie_editions e on e.id=f.edition_id where e.movie_identity_id=m.identity_id union select f.file_asset_id from movie_representation_files f join movie_representations r on r.id=f.representation_id join movie_editions e on e.id=r.edition_id where e.movie_identity_id=m.identity_id union select f.file_asset_id from movie_file_assignments f where f.movie_identity_id=m.identity_id`,
  },
  series: {
    from: "series m",
    kind: "series",
    title: "m.title",
    subtitle: "null",
    year: "m.year",
    route: "m.identity_id",
    parents: [],
    files: `select f.file_asset_id from episode_file_mappings f join episodes e on e.identity_id=f.episode_identity_id where e.series_identity_id=m.identity_id union select f.file_asset_id from episode_representation_files f join episode_representations r on r.id=f.representation_id join episodes e on e.identity_id=r.episode_identity_id where e.series_identity_id=m.identity_id union select f.file_asset_id from series_file_assignments f where f.series_identity_id=m.identity_id`,
  },
  album: {
    from: "album_groups m join artists a on a.identity_id=m.artist_identity_id",
    kind: "album",
    title: "m.title",
    subtitle: "a.name",
    year: "m.release_year",
    route: "a.identity_id",
    parents: [["a.identity_id", "artist"]],
    files: `select f.file_asset_id from track_file_mappings f join tracks t on t.id=f.track_id join album_editions e on e.id=t.album_edition_id where e.album_group_identity_id=m.identity_id union select f.file_asset_id from music_representation_files f join album_editions e on e.id=f.edition_id where e.album_group_identity_id=m.identity_id union select f.file_asset_id from music_file_assignments f where f.album_identity_id=m.identity_id`,
  },
  book: {
    from: "works m join authors a on a.identity_id=m.author_identity_id",
    kind: "work",
    title: "m.title",
    subtitle: "a.name",
    year: "m.first_published_year",
    route: "m.identity_id",
    parents: [["a.identity_id", "author"]],
    files: `select f.file_asset_id from edition_format_assets f join book_editions e on e.id=f.edition_id where e.work_identity_id=m.identity_id`,
  },
  audiobook: {
    from: "audiobook_editions m join works w on w.identity_id=m.work_identity_id join authors a on a.identity_id=w.author_identity_id",
    kind: "audiobook-edition",
    title: "w.title",
    subtitle: "a.name",
    year: "w.first_published_year",
    route: "m.identity_id",
    parents: [
      ["w.identity_id", "work"],
      ["a.identity_id", "author"],
    ],
    files: `select f.file_asset_id from audiobook_parts f join audiobook_representations r on r.id=f.representation_id where r.edition_identity_id=m.identity_id`,
  },
  comic: {
    from: "comic_series m",
    kind: "comic-series",
    title: "m.title",
    subtitle: "m.publisher",
    year: "m.start_year",
    route: "m.identity_id",
    parents: [],
    files: `select f.file_asset_id from comic_issues f where f.series_identity_id=m.identity_id`,
  },
  podcast: {
    from: "podcast_shows m",
    kind: "podcast-show",
    title: "m.title",
    subtitle: "m.author",
    year: "null",
    route: "m.identity_id",
    parents: [],
    files: `select f.file_asset_id from podcast_episodes f where f.show_identity_id=m.identity_id`,
  },
  game: {
    from: "games m join game_platforms p on p.id=m.platform_id",
    kind: "game",
    title: "m.title",
    subtitle: "p.name",
    year: "null",
    route: "m.identity_id",
    parents: [],
    files: `select f.file_asset_id from game_editions f where f.game_identity_id=m.identity_id`,
  },
  // Creator lookup covers canonical subscriptions only, never private extractor snapshots or media URLs.
  creator: {
    from: "creators m",
    kind: "creator",
    title: "m.name",
    subtitle: "null",
    year: "null",
    route: "m.identity_id",
    parents: [],
    files: `select f.file_asset_id from creator_media f where f.creator_identity_id=m.identity_id`,
  },
} as const;
const publicChildren = (domain: LibraryResourceDomain) => {
  switch (domain) {
    case "series":
      return sql`not exists(select 1 from episodes child join media_identities ci on ci.id=child.identity_id where child.series_identity_id=m.identity_id and ci.kind <> 'episode')`;
    case "comic":
      return sql`not exists(select 1 from comic_issues child join media_identities ci on ci.id=child.identity_id where child.series_identity_id=m.identity_id and ci.kind <> 'comic-issue')`;
    case "podcast":
      return sql`not exists(select 1 from podcast_episodes child join media_identities ci on ci.id=child.identity_id where child.show_identity_id=m.identity_id and ci.kind <> 'podcast-episode')`;
    case "creator":
      return sql`not exists(select 1 from creator_media child join media_identities ci on ci.id=child.identity_id where child.creator_identity_id=m.identity_id and ci.kind <> 'creator-media')`;
    default:
      return sql`true`;
  }
};
const publicIdentity = (column: string, kind: string) =>
  sql`(${hideAdultRef(column)} and exists (select 1 from media_identities public_identity where public_identity.id=${sql.ref(column)} and public_identity.kind=${kind}))`;

/**
 * The lookup for one domain. Title matches are found first, in a materialized CTE, and only those
 * rows get the privacy checks; checking every row of the library first froze the server (live,
 * 2026-11-06: one palette search held SQLite, and so the whole event loop, for minutes). The Adult
 * file check starts from `adult_scenes`, which is small, instead of probing `file_assets` per row.
 * All privacy filters still run before LIMIT, so no hidden match can consume the bound.
 */
export function libraryResourceQuery(
  domain: LibraryResourceDomain,
  pattern: string | { ids: readonly string[] },
  limit: number
) {
  const spec = definitions[domain];
  const parents = spec.parents.map(([column, kind]) => publicIdentity(column, kind));
  const publicParents = parents.length ? sql.join(parents, sql` and `) : sql`true`;
  const publicRoot =
    domain === "creator" || domain === "podcast" || domain === "comic"
      ? sql`coalesce(m.root_folder,'') <> ${ADULT_ROOT_ID} and ${hideAdultRef("m.root_folder")}`
      : sql`true`;
  const title = sql.raw(spec.title),
    subtitle = sql.raw(spec.subtitle);
  // OM125: an identifier lookup matches the item or one of its parents (an artist MBID lists the
  // artist's albums) by identity instead of by title; every privacy filter below still applies.
  const matches =
    typeof pattern === "string"
      ? sql`(lower(${title}) like ${pattern} escape ${"\\"} or lower(coalesce(${subtitle},'')) like ${pattern} escape ${"\\"})`
      : pattern.ids.length === 0
        ? sql`false`
        : sql`(${sql.join(
            ["m.identity_id", ...spec.parents.map(([column]) => column)].map(
              (column) => sql`${sql.ref(column)} in (${sql.join(pattern.ids)})`
            ),
            sql` or `
          )})`;
  // An item is hidden when any of its files is an Adult scene file. A scene pointing at a file
  // that no longer exists also hides the item, which errs on the private side.
  const filesPublic = sql`not exists(select 1 from adult_scenes adult_file where adult_file.file_asset_id is not null and adult_file.file_asset_id in (${sql.raw(spec.files)}))`;
  return sql<Row>`with hits as materialized (select m.identity_id as id from ${sql.raw(spec.from)} where ${matches})
    select m.identity_id as id,${title} as title,${subtitle} as subtitle,${sql.raw(spec.year)} as year,${sql.raw(spec.route)} as route_id
    from ${sql.raw(spec.from)} where m.identity_id in (select id from hits) and ${matches}
    and ${publicIdentity("m.identity_id", spec.kind)} and ${publicParents} and ${publicChildren(domain)} and ${publicRoot} and ${filesPublic}
    order by lower(${title}),m.identity_id limit ${limit}`;
}

/** At most nine bounded SQL reads and 108 candidate rows; no runtime/provider/filesystem dependency. */
/**
 * SN034: a query that is an external id (IMDb tt…, tmdb:123, tvdb:123) names a title directly.
 * Returns the provider and value to look up, or null for ordinary text.
 */
export function externalIdQuery(q: string): { provider: "imdb" | "tmdb" | "tvdb"; value: string } | null {
  const text = q.trim();
  const imdb = /^(?:imdb:)?(tt\d{6,10})$/i.exec(text);
  if (imdb) return { provider: "imdb", value: imdb[1]!.toLowerCase() };
  const keyed = /^(tmdb|tvdb):\s*(\d{1,10})$/i.exec(text);
  if (keyed) return { provider: keyed[1]!.toLowerCase() as "tmdb" | "tvdb", value: keyed[2]! };
  return null;
}

async function externalIdHits(
  db: Db,
  id: { provider: string; value: string },
  domains: readonly LibraryResourceDomain[]
): Promise<LibraryResourceItem[]> {
  const aliases = await db
    .selectFrom("external_aliases")
    .select(["identity_id"])
    .where("provider", "=", id.provider)
    .where("value", "=", id.value)
    .limit(20)
    .execute();
  const ids = [...new Set(aliases.map((alias) => alias.identity_id))];
  if (!ids.length) return [];
  const hits: LibraryResourceItem[] = [];
  if (domains.includes("movie")) {
    const movies = await db
      .selectFrom("movies")
      .select(["identity_id", "title", "year"])
      .where("identity_id", "in", ids)
      .execute();
    for (const m of movies)
      hits.push({
        domain: "movie",
        id: m.identity_id,
        title: m.title,
        subtitle: null,
        year: m.year === null ? null : Number(m.year),
        resourceRef: `movie:${m.identity_id}`,
        to: `/movie/${encodeURIComponent(m.identity_id)}`,
      });
  }
  if (domains.includes("series")) {
    const series = await db
      .selectFrom("series")
      .select(["identity_id", "title", "year"])
      .where("identity_id", "in", ids)
      .execute();
    for (const s of series)
      hits.push({
        domain: "series",
        id: s.identity_id,
        title: s.title,
        subtitle: null,
        year: s.year === null ? null : Number(s.year),
        resourceRef: `series:${s.identity_id}`,
        to: `/series/${encodeURIComponent(s.identity_id)}`,
      });
  }
  return hits;
}

/**
 * SN040: one bounded pair of reads for the returned movie and series hits (at most 12): their
 * monitored flag and present-file evidence, and active grabs. A series is only ever "unmonitored"
 * or unknown here, because whether every aired episode is present is not a one-row fact.
 */
export async function attachResourceStates(db: Db, items: LibraryResourceItem[]): Promise<LibraryResourceItem[]> {
  const movieIds = items.filter((item) => item.domain === "movie").map((item) => item.id);
  const seriesIds = items.filter((item) => item.domain === "series").map((item) => item.id);
  if (!movieIds.length && !seriesIds.length) return items;
  const transfers = await activeTransfersByRef(db, movieIds.map((id) => `movie:${id}`));
  const movies = movieIds.length
    ? (await sql<{ id: string; monitored: number; present: number }>`select m.identity_id as id, m.monitored as monitored,
        exists(select 1 from file_assets fa where fa.missing_since is null and fa.id in (${sql.raw(definitions.movie.files)})) as present
        from movies m where m.identity_id in (${sql.join(movieIds)})`.execute(db)).rows
    : [];
  const series = seriesIds.length
    ? await db.selectFrom("series").select(["identity_id", "monitored"]).where("identity_id", "in", seriesIds).execute()
    : [];
  const movieById = new Map(movies.map((row) => [row.id, row]));
  const seriesById = new Map(series.map((row) => [row.identity_id, row]));
  return items.map((item) => {
    if (item.domain === "movie") {
      const transfer = transfers.get(`movie:${item.id}`);
      if (transfer) return { ...item, state: { kind: "downloading" as const, progress: typeof transfer.progress === "number" ? transfer.progress : null } };
      const row = movieById.get(item.id);
      if (!row) return item;
      if (Number(row.present) === 1) return { ...item, state: { kind: "available" as const } };
      return { ...item, state: { kind: Number(row.monitored) === 1 ? ("wanted" as const) : ("unmonitored" as const) } };
    }
    if (item.domain === "series" && Number(seriesById.get(item.id)?.monitored) === 0)
      return { ...item, state: { kind: "unmonitored" as const } };
    return item;
  });
}

/**
 * OM125: an ISBN, Audible ASIN, MusicBrainz id or `igdb:<id>` typed in the library search names an
 * item directly. Returns the alias values to look up (and the provider when the value alone is not
 * unique), or null for ordinary text.
 */
export function identifierQuery(
  q: string
): { kind: "isbn" | "asin" | "mbid" | "igdb"; values: string[]; provider: string | null } | null {
  const text = q.trim();
  const isbnText = /^isbn(?:[\s-]?1[03])?[:\s]\s*(.+)$/i.exec(text)?.[1] ?? text;
  const bare = isbnText.replace(/[\s-]/g, "");
  if (/^(\d{9}[\dX]|97[89]\d{10})$/i.test(bare)) {
    const isbn13 = canonicalBookIsbn(bare);
    if (!isbn13) return null;
    const values = [isbn13];
    if (isbn13.startsWith("978")) {
      const body = isbn13.slice(3, 12);
      const sum = [...body].reduce((total, digit, index) => total + Number(digit) * (10 - index), 0);
      const check = (11 - (sum % 11)) % 11;
      values.push(`${body}${check === 10 ? "X" : String(check)}`);
    }
    return { kind: "isbn", values, provider: null };
  }
  const asin = /^(?:asin:\s*)?(B0[0-9A-Z]{8})$/i.exec(text);
  if (asin) return { kind: "asin", values: [asin[1]!.toUpperCase()], provider: null };
  const mbid = /^(?:mbid:\s*)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(text);
  if (mbid) return { kind: "mbid", values: [mbid[1]!.toLowerCase()], provider: "musicbrainz" };
  const igdb = /^igdb:\s*([1-9]\d{0,9})$/i.exec(text);
  if (igdb) return { kind: "igdb", values: [igdb[1]!], provider: "igdb" };
  return null;
}

async function identifierHits(
  db: Db,
  id: NonNullable<ReturnType<typeof identifierQuery>>,
  domains: readonly LibraryResourceDomain[],
  limit: number
): Promise<LibraryResourceItem[]> {
  let aliasQuery = db
    .selectFrom("external_aliases")
    .select("identity_id")
    .where("value", "in", id.values);
  if (id.provider) aliasQuery = aliasQuery.where("provider", "=", id.provider);
  const ids = new Set((await aliasQuery.limit(50).execute()).map((row) => row.identity_id));
  if (id.kind === "isbn") {
    for (const row of await db.selectFrom("book_editions").select("work_identity_id").where("isbn", "in", id.values).limit(50).execute())
      ids.add(row.work_identity_id);
    for (const row of await db.selectFrom("audiobook_editions").select("identity_id").where("isbn", "in", id.values).limit(50).execute())
      ids.add(row.identity_id);
  }
  if (!ids.size) return [];
  return lookupByPattern(db, { ids: [...ids] }, limit, domains);
}

export async function lookupLibraryResources(
  db: Db,
  input: { q: string; limit: number; domains: readonly LibraryResourceDomain[] }
): Promise<LibraryResourceItem[]> {
  return (await lookupLibraryResourcesPartial(db, input)).items;
}

/**
 * SN044: one domain that fails to answer no longer fails the whole search: its hits are left out
 * (never guessed) and it is named in `unavailable`, so the palette can say "Books: no answer" next
 * to the other results. A failing state read leaves the hits without a state.
 */
export async function lookupLibraryResourcesPartial(
  db: Db,
  input: { q: string; limit: number; domains: readonly LibraryResourceDomain[] },
  query: typeof libraryResourceQuery = libraryResourceQuery
): Promise<{ items: LibraryResourceItem[]; unavailable: LibraryResourceDomain[] }> {
  const unavailable: LibraryResourceDomain[] = [];
  const hits = await lookupLibraryResourceHits(db, input, unavailable, query);
  const items = await attachResourceStates(db, hits).catch(() => hits);
  return { items, unavailable };
}

async function lookupLibraryResourceHits(
  db: Db,
  input: { q: string; limit: number; domains: readonly LibraryResourceDomain[] },
  unavailable: LibraryResourceDomain[],
  query: typeof libraryResourceQuery
): Promise<LibraryResourceItem[]> {
  const external = externalIdQuery(input.q);
  if (external) return (await externalIdHits(db, external, input.domains)).slice(0, input.limit);
  const identifier = identifierQuery(input.q);
  if (identifier) return identifierHits(db, identifier, input.domains, input.limit);
  const pattern = `%${input.q.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
  return lookupByPattern(db, pattern, input.limit, input.domains, unavailable, query);
}

async function lookupByPattern(
  db: Db,
  pattern: string | { ids: readonly string[] },
  limit: number,
  domains: readonly LibraryResourceDomain[],
  // SN044: a domain whose read fails is named here and left out; callers that need no partial view pass nothing
  unavailable: LibraryResourceDomain[] = [],
  query: typeof libraryResourceQuery = libraryResourceQuery
): Promise<LibraryResourceItem[]> {
  const input = { limit, domains };
  const groups: LibraryResourceItem[][] = [];
  for (const domain of LIBRARY_RESOURCE_DOMAINS.filter((d) => input.domains.includes(d))) {
    let rows: Row[];
    try {
      rows = (await query(domain, pattern, input.limit).execute(db)).rows;
    } catch {
      unavailable.push(domain);
      continue;
    }
    groups.push(
      rows.map((row) => {
        const id = encodeURIComponent(row.id),
          route = encodeURIComponent(row.route_id);
        const to =
          domain === "movie"
            ? `/movie/${id}`
            : domain === "album"
              ? `/music/artists/${route}`
              : domain === "book"
                ? `/books/${id}`
                : domain === "audiobook"
                  ? `/audiobooks/${id}`
                  : domain === "comic"
                    ? `/comics/${id}`
                    : domain === "podcast"
                      ? `/podcasts/${id}`
                      : domain === "game"
                        ? `/games/${id}`
                        : domain === "creator"
                          ? `/creators/${id}`
                          : `/series/${id}`;
        const ref =
          domain === "book"
            ? "book-work"
            : domain === "audiobook"
              ? "audiobook-edition"
              : domain === "comic"
                ? "comic"
                : domain === "podcast" || domain === "creator"
                  ? null
                  : domain;
        return {
          domain,
          id: row.id,
          title: row.title,
          subtitle: row.subtitle,
          year: row.year === null ? null : Number(row.year),
          resourceRef: ref ? `${ref}:${row.id}` : null,
          to,
        };
      })
    );
  }
  const result: LibraryResourceItem[] = [];
  // Deterministic round-robin: a large catalogue cannot monopolize a multi-domain result page.
  for (let rank = 0; result.length < input.limit; rank++) {
    let found = false;
    for (const group of groups) {
      if (group[rank]) {
        result.push(group[rank]!);
        found = true;
        if (result.length === input.limit) break;
      }
    }
    if (!found) break;
  }
  return result;
}

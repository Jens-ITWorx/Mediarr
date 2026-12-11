import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { loadMovieAvailability } from "@mediarr/domain";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";
import { playedEpisodeIds } from "./watchState.js";
import { DEFAULT_TRIAL_THRESHOLD, trialProgress, type TrialProgress } from "./seriesTrialFollow.js";

/**
 * Insights and suggestions from the operator's own library (FE008, FE018, FE044, FE045, FE050,
 * FE058). Consumer discovery ("continue watching", "more like this") belongs to the media server
 * or Seerr, not to this management interface (confirmed owner boundary). Everything here is
 * read-only and local: library rows, stored metadata and the play states an enabled media server
 * reported (TODO 334). Nothing calls an external service
 * and nothing changes; every suggested action goes through the existing guarded route. Where a
 * fact is not stored, the response says so instead of guessing.
 */

const DAY = 24 * 60 * 60 * 1000;
/** FE008: a series nobody watched for this long while new episodes kept arriving. */
export const ABANDONED_AFTER_DAYS = 180;
/** FE018: a gap between seasons at least this long makes the new season a comeback. */
export const COMEBACK_GAP_DAYS = 365;
/** FE018: a comeback season that started longer ago than this is no longer news. */
export const COMEBACK_RECENT_DAYS = 120;

const PLAYED_FILE = sql<boolean>`ws.played = 1 and wi.enabled = 1 and fa.missing_since is null
  and ws.file_size_bytes = fa.size_bytes
  and (ws.file_mtime = fa.mtime or (ws.file_mtime is null and fa.mtime is null))`;

const truthy = (value: unknown) => value === true || value === 1 || value === "1" || value === "t";
const day = (value: string | null | undefined) => (value ? value.slice(0, 10) : null);
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / DAY);

async function visibleIds(db: Db, kind: "movie" | "series", ids: string[], adult: boolean) {
  const out = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    if (!chunk.length) continue;
    const rows =
      kind === "movie"
        ? await db
            .selectFrom("movies")
            .select("identity_id")
            .where("identity_id", "in", chunk)
            .where(videoLibraryVisibilityPredicate("movie", adult))
            .execute()
        : await db
            .selectFrom("series")
            .select("identity_id")
            .where("identity_id", "in", chunk)
            .where(videoLibraryVisibilityPredicate("series", adult))
            .execute();
    for (const row of rows) out.add(row.identity_id);
  }
  return out;
}

export interface SeriesPlayRow {
  seriesId: string;
  lastPlayedAt: string | null;
}

/** Latest reported play per series (regular episodes, current bytes, enabled servers only). */
export async function seriesLastPlayed(db: Db): Promise<SeriesPlayRow[]> {
  const rows = await sql<{ series_id: string; last_played: string | null }>`
    select ep.series_identity_id series_id, max(ws.last_played_at) last_played
    from media_server_play_states ws
    join integrations wi on wi.id = ws.integration_id
    join file_assets fa on fa.id = ws.file_asset_id
    join episode_file_mappings m on m.file_asset_id = fa.id
    join episodes ep on ep.identity_id = m.episode_identity_id
    where ${PLAYED_FILE} and ep.season_number > 0
    group by ep.series_identity_id`.execute(db);
  return rows.rows.map((row) => ({ seriesId: row.series_id, lastPlayedAt: row.last_played }));
}

export interface AbandonedRow {
  seriesId: string;
  title: string;
  lastPlayedAt: string;
  /** unplayed episode files that arrived after the last play */
  unwatchedSince: number;
}

/** FE008: whether a followed, still running series looks abandoned. */
export function looksAbandoned(
  input: { monitored: boolean; status: string; lastPlayedAt: string | null; arrivedSince: number },
  now: Date
): boolean {
  if (!input.monitored || !input.lastPlayedAt) return false;
  if (input.status !== "continuing" && input.status !== "upcoming") return false;
  const idle = now.getTime() - Date.parse(input.lastPlayedAt);
  return Number.isFinite(idle) && idle >= ABANDONED_AFTER_DAYS * DAY && input.arrivedSince > 0;
}

/** FE008: followed series nobody watched for half a year while new episodes kept arriving. */
export async function abandonedSeries(
  db: Db,
  adult: boolean,
  now: Date,
  plays?: SeriesPlayRow[],
  limit = 10
): Promise<AbandonedRow[]> {
  // bounded: the 200 longest-idle series are inspected
  const all = (plays ?? (await seriesLastPlayed(db)))
    .filter(
      (row) => row.lastPlayedAt && now.getTime() - Date.parse(row.lastPlayedAt) >= ABANDONED_AFTER_DAYS * DAY
    )
    .sort((a, b) => a.lastPlayedAt!.localeCompare(b.lastPlayedAt!))
    .slice(0, 200);
  if (!all.length) return [];
  const visible = await visibleIds(
    db,
    "series",
    all.map((row) => row.seriesId),
    adult
  );
  // AU perf (P1): the candidates' series rows and arrived episodes in bounded batches, not three
  // queries per series. Each series still only counts files that arrived after its own last play.
  const candidates = all.filter((row) => visible.has(row.seriesId));
  const seriesRows = new Map<string, { title: string; monitored: number | boolean; status: string }>();
  const arrivedBySeries = new Map<string, Set<string>>();
  for (let i = 0; i < candidates.length; i += 200) {
    const chunk = candidates.slice(i, i + 200);
    const ids = chunk.map((row) => row.seriesId);
    const threshold = new Map(chunk.map((row) => [row.seriesId, row.lastPlayedAt!]));
    const earliest = chunk.reduce((min, row) => (row.lastPlayedAt! < min ? row.lastPlayedAt! : min), chunk[0]!.lastPlayedAt!);
    for (const series of await db
      .selectFrom("series")
      .select(["identity_id", "title", "monitored", "status"])
      .where("identity_id", "in", ids)
      .execute())
      seriesRows.set(series.identity_id, series);
    const arrivedRows = await db
      .selectFrom("episodes as e")
      .innerJoin("episode_file_mappings as m", "m.episode_identity_id", "e.identity_id")
      .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
      .select(["e.identity_id", "e.series_identity_id", "f.created_at"])
      .where("e.series_identity_id", "in", ids)
      .where("e.season_number", ">", 0)
      .where("f.missing_since", "is", null)
      .where("f.created_at", ">", earliest)
      .execute();
    for (const episode of arrivedRows) {
      if (!(episode.created_at > threshold.get(episode.series_identity_id)!)) continue;
      const set = arrivedBySeries.get(episode.series_identity_id) ?? new Set<string>();
      set.add(episode.identity_id);
      arrivedBySeries.set(episode.series_identity_id, set);
    }
  }
  const played = await playedEpisodeIds(db, [...arrivedBySeries.values()].flatMap((set) => [...set]));
  const out: AbandonedRow[] = [];
  for (const row of candidates) {
    const series = seriesRows.get(row.seriesId);
    if (!series) continue;
    const arrivedSince = [...(arrivedBySeries.get(row.seriesId) ?? [])].filter((id) => !played.has(id)).length;
    if (
      looksAbandoned(
        {
          monitored: Number(series.monitored) === 1,
          status: series.status,
          lastPlayedAt: row.lastPlayedAt,
          arrivedSince,
        },
        now
      )
    )
      out.push({ seriesId: row.seriesId, title: series.title, lastPlayedAt: row.lastPlayedAt!, unwatchedSince: arrivedSince });
  }
  return out
    .sort((a, b) => a.lastPlayedAt.localeCompare(b.lastPlayedAt))
    .slice(0, limit);
}

export interface SeasonSpan {
  season: number;
  firstAir: string | null;
  lastAir: string | null;
  monitored: boolean;
}

/**
 * FE018: the comeback season, when the newest regular season starts recently (or is announced)
 * after a long break and is not followed yet. Null otherwise.
 */
export function detectComeback(
  seasons: readonly SeasonSpan[],
  seriesMonitored: boolean,
  today: string
): { season: number; firstAir: string | null; gapDays: number } | null {
  const regular = seasons.filter((s) => s.season > 0).sort((a, b) => a.season - b.season);
  if (regular.length < 2) return null;
  const latest = regular[regular.length - 1]!;
  const previous = [...regular.slice(0, -1)].reverse().find((s) => s.lastAir !== null);
  if (!previous?.lastAir) return null;
  if (latest.firstAir !== null && daysBetween(latest.firstAir, today) > COMEBACK_RECENT_DAYS) return null;
  const start = latest.firstAir ?? today;
  const gapDays = daysBetween(previous.lastAir, start);
  if (gapDays < COMEBACK_GAP_DAYS) return null;
  if (seriesMonitored && latest.monitored) return null;
  return { season: latest.season, firstAir: latest.firstAir, gapDays };
}

export interface ComebackRow {
  seriesId: string;
  title: string;
  season: number;
  firstAir: string | null;
  gapDays: number;
  seriesMonitored: boolean;
}

/** FE018: series in the library (with at least one file) whose new season follows a long break. */
export async function comebacks(db: Db, adult: boolean, today: string, limit = 10): Promise<ComebackRow[]> {
  const spans = await sql<{
    series_id: string;
    season_number: number;
    first_air: string | null;
    last_air: string | null;
  }>`select e.series_identity_id series_id, e.season_number, min(e.air_date) first_air, max(e.air_date) last_air
     from episodes e
     where e.season_number > 0
       -- one set of series with a present file, built once: correlated per episode it re-read the
       -- whole series for each episode of a series whose files are all missing
       and e.series_identity_id in (select owned.series_identity_id from episode_file_mappings m
         join file_assets f on f.id = m.file_asset_id and f.missing_since is null
         join episodes owned on owned.identity_id = m.episode_identity_id)
     group by e.series_identity_id, e.season_number`.execute(db);
  const bySeries = new Map<string, { season: number; firstAir: string | null; lastAir: string | null }[]>();
  for (const row of spans.rows) {
    const list = bySeries.get(row.series_id) ?? [];
    list.push({ season: Number(row.season_number), firstAir: day(row.first_air), lastAir: day(row.last_air) });
    bySeries.set(row.series_id, list);
  }
  // only series whose seasons could be a comeback at all are looked up further
  const ids = [...bySeries.keys()].filter(
    (id) =>
      detectComeback(
        bySeries.get(id)!.map((s) => ({ ...s, monitored: false })),
        false,
        today
      ) !== null
  );
  const visible = await visibleIds(db, "series", ids, adult);
  const out: ComebackRow[] = [];
  for (const id of ids) {
    if (!visible.has(id)) continue;
    const list = bySeries.get(id)!;
    const latestNumber = Math.max(...list.map((s) => s.season));
    const [series, seasonRow] = await Promise.all([
      db.selectFrom("series").select(["title", "monitored"]).where("identity_id", "=", id).executeTakeFirst(),
      db
        .selectFrom("seasons")
        .select("monitored")
        .where("series_identity_id", "=", id)
        .where("season_number", "=", latestNumber)
        .executeTakeFirst(),
    ]);
    if (!series) continue;
    const seasons: SeasonSpan[] = list.map((s) => ({
      ...s,
      monitored: s.season === latestNumber ? Number(seasonRow?.monitored ?? 0) === 1 : true,
    }));
    const hit = detectComeback(seasons, Number(series.monitored) === 1, today);
    if (hit)
      out.push({ seriesId: id, title: series.title, ...hit, seriesMonitored: Number(series.monitored) === 1 });
    if (out.length >= limit) break;
  }
  return out;
}

export interface NearlyCompleteRow {
  kind: "movie-collection" | "book-series";
  id: string;
  title: string;
  href: string;
  owned: number;
  total: number;
  missing: { title: string; year: number | null; href: string | null }[];
}

/** FE044: a set is nearly complete when at least one part is owned and one or two are missing. */
export function nearlyComplete(owned: number, total: number): boolean {
  const missing = total - owned;
  return total >= 2 && owned >= 1 && missing >= 1 && missing <= 2;
}

/** FE044: movie collections and book series with one or two parts missing. */
export async function nearlyCompleteSets(db: Db, adult: boolean, limit = 10): Promise<NearlyCompleteRow[]> {
  const members = await sql<{
    collection_id: string;
    collection_title: string;
    member_id: string | null;
    title: string;
    year: number | null;
    owned: number | boolean;
  }>`select c.identity_id collection_id, c.title collection_title, mm.member_identity_id member_id, mm.title, mm.year,
       case when mm.member_identity_id is not null and exists (
         select 1 from movie_editions me join movie_edition_files mf on mf.edition_id = me.id
         join file_assets f on f.id = mf.file_asset_id
         where me.movie_identity_id = mm.member_identity_id and f.missing_since is null
       ) then 1 else 0 end owned
     from media_collections c join media_collection_members mm on mm.collection_identity_id = c.identity_id
     where c.deleted_at is null and c.domain = 'movie'
     order by c.sort_title, mm.position`.execute(db);
  const visible = await visibleIds(
    db,
    "movie",
    [...new Set(members.rows.flatMap((row) => (row.member_id ? [row.member_id] : [])))],
    adult
  );
  const collections = new Map<string, { title: string; rows: typeof members.rows }>();
  // a member that is a hidden (private) library title keeps the whole collection out of the list
  const hidden = new Set<string>();
  for (const row of members.rows) {
    if (row.member_id && !visible.has(row.member_id)) hidden.add(row.collection_id);
    const entry = collections.get(row.collection_id) ?? { title: row.collection_title, rows: [] };
    entry.rows.push(row);
    collections.set(row.collection_id, entry);
  }
  const out: NearlyCompleteRow[] = [];
  for (const [id, entry] of collections) {
    if (hidden.has(id)) continue;
    const owned = entry.rows.filter((row) => truthy(row.owned)).length;
    if (!nearlyComplete(owned, entry.rows.length)) continue;
    out.push({
      kind: "movie-collection",
      id,
      title: entry.title,
      href: "/collections",
      owned,
      total: entry.rows.length,
      missing: entry.rows
        .filter((row) => !truthy(row.owned))
        .map((row) => ({ title: row.title, year: row.year === null ? null : Number(row.year), href: row.member_id ? `/movie/${row.member_id}` : null })),
    });
  }
  const works = await sql<{
    author_id: string;
    series_name: string;
    work_id: string;
    title: string;
    year: number | null;
    owned: number | boolean;
  }>`select w.author_identity_id author_id, w.series_name, w.identity_id work_id, w.title, w.first_published_year year,
       case when exists (
         select 1 from book_editions be join edition_format_assets ef on ef.edition_id = be.id
         join file_assets f on f.id = ef.file_asset_id
         where be.work_identity_id = w.identity_id and f.missing_since is null
       ) then 1 else 0 end owned
     from works w where w.series_name is not null and w.series_name <> ''
     order by w.author_identity_id, w.series_name, w.series_position`.execute(db);
  const series = new Map<string, typeof works.rows>();
  for (const row of works.rows) {
    const key = `${row.author_id}|${row.series_name}`;
    series.set(key, [...(series.get(key) ?? []), row]);
  }
  for (const rows of series.values()) {
    const owned = rows.filter((row) => truthy(row.owned)).length;
    if (!nearlyComplete(owned, rows.length)) continue;
    const firstOwned = rows.find((row) => truthy(row.owned))!;
    out.push({
      kind: "book-series",
      id: `${firstOwned.author_id}:${firstOwned.series_name}`,
      title: firstOwned.series_name,
      href: `/books/${firstOwned.work_id}`,
      owned,
      total: rows.length,
      missing: rows
        .filter((row) => !truthy(row.owned))
        .map((row) => ({ title: row.title, year: row.year === null ? null : Number(row.year), href: `/books/${row.work_id}` })),
    });
  }
  return out.slice(0, limit);
}

export interface CreatorReleaseRow {
  kind: "album" | "book";
  creatorId: string;
  creator: string;
  title: string;
  date: string | null;
  href: string;
}

/**
 * FE045: new work by artists and authors you follow that you do not follow yet, from the catalogue
 * Mediarr already stored. Directors are not stored, so movies are not covered.
 */
export async function newFromCreators(db: Db, now: Date, limit = 12): Promise<CreatorReleaseRow[]> {
  const since = new Date(now.getTime() - 180 * DAY).toISOString().slice(0, 10);
  const albums = await db
    .selectFrom("album_groups as g")
    .innerJoin("artists as a", "a.identity_id", "g.artist_identity_id")
    .select(["g.identity_id", "g.title", "g.first_release_date", "g.release_year", "a.identity_id as artist_id", "a.name"])
    .where("a.monitored", "=", 1)
    .where("g.monitored", "=", 0)
    .where("g.album_type", "in", ["album", "ep"])
    .where("g.first_release_date", ">=", since)
    .orderBy("g.first_release_date", "desc")
    .limit(limit)
    .execute();
  const year = now.getUTCFullYear();
  const books = await db
    .selectFrom("works as w")
    .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
    .select(["w.identity_id", "w.title", "w.first_published_year", "a.identity_id as author_id", "a.name"])
    .where("a.monitored", "=", 1)
    .where("w.monitored", "=", 0)
    .where("w.first_published_year", ">=", year - 1)
    .orderBy("w.first_published_year", "desc")
    .limit(limit)
    .execute();
  return [
    ...albums.map((row) => ({
      kind: "album" as const,
      creatorId: row.artist_id,
      creator: row.name,
      title: row.title,
      date: row.first_release_date ?? (row.release_year ? String(row.release_year) : null),
      href: `/music/artists/${row.artist_id}`,
    })),
    ...books.map((row) => ({
      kind: "book" as const,
      creatorId: row.author_id,
      creator: row.name,
      title: row.title,
      date: row.first_published_year ? String(row.first_published_year) : null,
      href: `/books/${row.identity_id}`,
    })),
  ]
    .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
    .slice(0, limit);
}

export interface BacklogRow {
  kind: "movie" | "episode";
  title: string;
  href: string;
  /** the later of release and the day it was added: how long it has really been missing */
  missingSince: string;
}

/** FE058: missing since = the later of its release and the day the title was added. */
export function missingSince(released: string, added: string): string {
  const a = released.slice(0, 10);
  const b = added.slice(0, 10);
  return a > b ? a : b;
}

/**
 * FE058: the real backlog — released, followed and still without a file, longest missing first.
 * Bounded: counts are exact, the list shows the oldest items only.
 */
export async function realBacklog(db: Db, adult: boolean, now: Date, limit = 10) {
  const today = now.toISOString().slice(0, 10);
  const later = (a: string, b: string) =>
    isPostgresDb(db) ? sql<string>`greatest(${sql.raw(a)}, ${sql.raw(b)})` : sql<string>`max(${sql.raw(a)}, ${sql.raw(b)})`;
  const episodeWhere = sql`e.monitored = 1 and series.monitored = 1 and e.season_number > 0 and e.air_date is not null
    and substr(e.air_date, 1, 10) <= ${today}
    and not exists (select 1 from seasons sn where sn.series_identity_id = series.identity_id and sn.season_number = e.season_number and sn.monitored = 0)
    and not exists (select 1 from episode_file_mappings m join file_assets f on f.id = m.file_asset_id where m.episode_identity_id = e.identity_id and f.missing_since is null)
    and not exists (select 1 from episode_representations r join episode_representation_files rf on rf.representation_id = r.id join file_assets f2 on f2.id = rf.file_asset_id where r.episode_identity_id = e.identity_id and f2.missing_since is null)
    and ${videoLibraryVisibilityPredicate("series", adult)}`;
  // AU perf (P1): the window count carries the exact total on each listed row, so the heavy episode
  // filter is evaluated once; an empty list means a total of zero.
  const episodes = await sql<{
    id: string;
    series_id: string;
    title: string;
    season_number: number;
    episode_number: number;
    since: string;
    total: number | string;
  }>`select e.identity_id id, series.identity_id series_id, series.title, e.season_number, e.episode_number,
       ${later("substr(e.air_date, 1, 10)", "substr(series.added_at, 1, 10)")} since, count(*) over () total
     from episodes e join series on series.identity_id = e.series_identity_id
     where ${episodeWhere}
     order by since, series.sort_title, e.season_number, e.episode_number limit ${limit}`.execute(db);
  const episodeCount = { rows: [{ n: episodes.rows[0]?.total ?? 0 }] };
  // Movies: monitored, without a present file; availability decides "released" (bounded scan).
  const movieRows = await db
    .selectFrom("movies")
    .select(["identity_id", "title", "added_at"])
    .where("monitored", "=", 1)
    .where(videoLibraryVisibilityPredicate("movie", adult))
    .where(
      sql<boolean>`not exists (select 1 from movie_editions me join movie_edition_files mf on mf.edition_id = me.id join file_assets f on f.id = mf.file_asset_id where me.movie_identity_id = movies.identity_id and f.missing_since is null)
        and not exists (select 1 from movie_editions me2 join movie_representations r on r.edition_id = me2.id join movie_representation_files rf on rf.representation_id = r.id join file_assets f2 on f2.id = rf.file_asset_id where me2.movie_identity_id = movies.identity_id and f2.missing_since is null)`
    )
    .limit(5000)
    .execute();
  const availability = await loadMovieAvailability(
    db,
    movieRows.map((row) => row.identity_id),
    now
  );
  const movies = movieRows
    .filter((row) => availability.get(row.identity_id)?.available === true)
    .map((row) => ({
      kind: "movie" as const,
      title: row.title,
      href: `/movie/${row.identity_id}`,
      missingSince: missingSince(availability.get(row.identity_id)?.availableFrom ?? row.added_at, row.added_at),
    }));
  const items: BacklogRow[] = [
    ...movies,
    ...episodes.rows.map((row) => ({
      kind: "episode" as const,
      title: `${row.title} · S${String(row.season_number).padStart(2, "0")}E${String(row.episode_number).padStart(2, "0")}`,
      href: `/series/${row.series_id}`,
      missingSince: String(row.since).slice(0, 10),
    })),
  ]
    .sort((a, b) => a.missingSince.localeCompare(b.missingSince) || a.title.localeCompare(b.title))
    .slice(0, limit);
  return {
    movies: movies.length,
    moviesTruncated: movieRows.length >= 5000,
    episodes: Number(episodeCount.rows[0]?.n ?? 0),
    items,
  };
}

export async function homeInsights(db: Db, adult: boolean, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const plays = await seriesLastPlayed(db);
  const [abandoned, comeback, sets, creators, backlog] = await Promise.all([
    abandonedSeries(db, adult, now, plays),
    comebacks(db, adult, today),
    nearlyCompleteSets(db, adult),
    newFromCreators(db, now),
    realBacklog(db, adult, now),
  ]);
  return {
    version: 1 as const,
    generatedAt: now.toISOString(),
    abandoned,
    comebacks: comeback,
    nearlyComplete: sets,
    newFromCreators: creators,
    backlog,
  };
}

// -- title detail (FE050 watch history, FE007 trial) ---------------------------------------------

async function genresOf(db: Db, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    if (!chunk.length) continue;
    const rows = await db
      .selectFrom("metadata_fields")
      .select(["identity_id", "value"])
      .where("field", "=", "genres")
      .where("identity_id", "in", chunk)
      .execute();
    for (const row of rows) {
      try {
        const value = JSON.parse(row.value) as unknown;
        if (Array.isArray(value))
          out.set(
            row.identity_id,
            value.filter((g): g is string => typeof g === "string" && g.trim().length > 0 && g.length <= 120)
          );
      } catch {
        // invalid stored genres are unknown, never guessed
      }
    }
  }
  return out;
}

export interface WatchHistoryEntry {
  server: string;
  serverKind: string;
  /** what was watched: the movie, or an episode code */
  label: string;
  played: boolean;
  lastPlayedAt: string | null;
  observedAt: string;
  /** false when the file changed since the server reported it: the evidence no longer counts */
  current: boolean;
}

/** FE050: what the media servers reported for this title's files, newest first. Admin only. */
export async function watchHistory(db: Db, kind: "movie" | "series", id: string, limit = 50) {
  const base = db
    .selectFrom("media_server_play_states as ws")
    .innerJoin("integrations as wi", "wi.id", "ws.integration_id")
    .innerJoin("file_assets as fa", "fa.id", "ws.file_asset_id")
    .select([
      "wi.name as server",
      "wi.kind as server_kind",
      "wi.enabled",
      "ws.played",
      "ws.last_played_at",
      "ws.observed_at",
      "ws.file_size_bytes",
      "ws.file_mtime",
      "fa.size_bytes",
      "fa.mtime",
      "fa.missing_since",
    ]);
  const rows =
    kind === "movie"
      ? (
          await base
            .innerJoin("movie_edition_files as mf", "mf.file_asset_id", "fa.id")
            .innerJoin("movie_editions as me", "me.id", "mf.edition_id")
            .select(sql<string>`'movie'`.as("label"))
            .where("me.movie_identity_id", "=", id)
            .execute()
        ).map((row) => ({ ...row, season: null as number | null, episode: null as number | null }))
      : (
          await base
            .innerJoin("episode_file_mappings as m", "m.file_asset_id", "fa.id")
            .innerJoin("episodes as ep", "ep.identity_id", "m.episode_identity_id")
            .select(["ep.season_number as season", "ep.episode_number as episode", sql<string>`'episode'`.as("label")])
            .where("ep.series_identity_id", "=", id)
            .execute()
        ).map((row) => ({ ...row, season: Number(row.season), episode: Number(row.episode) }));
  const entries: WatchHistoryEntry[] = rows.map((row) => ({
    server: row.server,
    serverKind: row.server_kind,
    label:
      row.season === null
        ? ""
        : `S${String(row.season).padStart(2, "0")}E${String(row.episode).padStart(2, "0")}`,
    played: Number(row.played) === 1,
    lastPlayedAt: row.last_played_at,
    observedAt: row.observed_at,
    current:
      Number(row.enabled) === 1 &&
      row.missing_since === null &&
      row.file_size_bytes !== null &&
      String(row.file_size_bytes) === String(row.size_bytes) &&
      row.file_mtime === row.mtime,
  }));
  entries.sort(
    (a, b) =>
      (b.lastPlayedAt ?? "").localeCompare(a.lastPlayedAt ?? "") || a.label.localeCompare(b.label)
  );
  return {
    servers: [...new Set(entries.map((entry) => entry.server))],
    playedCount: entries.filter((entry) => entry.played && entry.current).length,
    lastPlayedAt: entries.find((entry) => entry.played && entry.lastPlayedAt)?.lastPlayedAt ?? null,
    entries: entries.slice(0, limit),
    total: entries.length,
  };
}

export interface TrialState {
  enabled: boolean;
  state: "trial" | "followed" | null;
  threshold: number;
  followedAt: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  progress: TrialProgress;
}

export async function trialState(db: Db, seriesId: string): Promise<TrialState> {
  const row = await db
    .selectFrom("series_trial_follows")
    .selectAll()
    .where("series_identity_id", "=", seriesId)
    .executeTakeFirst();
  return {
    enabled: row?.state === "trial",
    state: row?.state ?? null,
    threshold: row ? Number(row.watched_threshold) : DEFAULT_TRIAL_THRESHOLD,
    followedAt: row?.followed_at ?? null,
    lastCheckedAt: row?.last_checked_at ?? null,
    lastError: row?.last_error ?? null,
    progress: await trialProgress(db, seriesId),
  };
}

// -- FE019 profile suggestion -----------------------------------------------------------------

/**
 * FE019: the profile chosen most often for similar titles. Similar = shares a genre (when genres
 * are given) and is from the same decade (when a year is given). At least three similar titles
 * and a strict majority over the runner-up are required; otherwise there is no suggestion.
 */
export function pickProfile(
  rows: readonly { profileId: string; genres: readonly string[]; year: number | null }[],
  target: { genres: readonly string[]; year: number | null }
): { profileId: string; matches: number; sample: number } | null {
  const wanted = new Set(target.genres.map((g) => g.toLowerCase()));
  const decade = target.year !== null ? Math.floor(target.year / 10) : null;
  const similar = rows.filter(
    (row) =>
      (wanted.size === 0 || row.genres.some((g) => wanted.has(g.toLowerCase()))) &&
      (decade === null || (row.year !== null && Math.floor(row.year / 10) === decade))
  );
  if (similar.length < 3) return null;
  const tally = new Map<string, number>();
  for (const row of similar) tally.set(row.profileId, (tally.get(row.profileId) ?? 0) + 1);
  const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const [best, runnerUp] = ranked;
  if (!best || (runnerUp && runnerUp[1] === best[1])) return null;
  return { profileId: best[0], matches: best[1], sample: similar.length };
}

export async function suggestProfile(
  db: Db,
  domain: "movie" | "series",
  target: { genres: string[]; year: number | null },
  adult: boolean
) {
  const rows =
    domain === "movie"
      ? await db
          .selectFrom("movies")
          .select(["identity_id", "year", "representation_profile_id"])
          .where("representation_profile_id", "is not", null)
          .where(videoLibraryVisibilityPredicate("movie", adult))
          .limit(10000)
          .execute()
      : await db
          .selectFrom("series")
          .select(["identity_id", "year", "representation_profile_id"])
          .where("representation_profile_id", "is not", null)
          .where(videoLibraryVisibilityPredicate("series", adult))
          .limit(10000)
          .execute();
  const genres = target.genres.length
    ? await genresOf(
        db,
        rows.map((row) => row.identity_id)
      )
    : new Map<string, string[]>();
  const pick = pickProfile(
    rows.map((row) => ({
      profileId: row.representation_profile_id!,
      genres: genres.get(row.identity_id) ?? [],
      year: row.year === null ? null : Number(row.year),
    })),
    target
  );
  if (!pick) return { suggestion: null, basis: { genres: target.genres, year: target.year } };
  const profile = await db
    .selectFrom("representation_profiles")
    .select(["id", "name"])
    .where("id", "=", pick.profileId)
    .where("domain", "=", domain)
    .executeTakeFirst();
  return {
    suggestion: profile ? { profileId: profile.id, profileName: profile.name, matches: pick.matches, sample: pick.sample } : null,
    basis: { genres: target.genres, year: target.year },
  };
}

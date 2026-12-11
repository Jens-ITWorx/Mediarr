import type { WantedSource } from "@mediarr/contracts/requests/wanted";
import { sql, type Db } from "@mediarr/database";
import { protectedVideoItems,
  AcquisitionExclusionRepository,
  loadMovieAvailability,
  RepresentationProfileRepository,
  readEpisodeSlotMonitoring,
  readEpisodeSlotSeasonGates,
  type MovieSearchWindow,
} from "@mediarr/domain";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { evaluateVideoWantedEvidence } from "./videoWantedEvidence.js";
import { evaluateEditionCutoff } from "./audiobookRepresentationWishes.js";
import { readOpenAudiobookRepresentationWish } from "@mediarr/audiobooks";
import { musicRenditionUpgradeReasons } from "./musicRenditionSlot.js";
import { artworkPresence, selectedArtworkUrls } from "../routes/artwork.js";
import { parseIgdbGameInfo } from "./igdb.js";
import { readVideoUpgradeBudget } from "@mediarr/acquisition";

export const WANTED_DOMAINS = [
  "movie",
  "series",
  "music",
  "book",
  "audiobook",
  "comic",
  "podcast",
  "creator",
  "game",
] as const;
export type WantedDomain = (typeof WANTED_DOMAINS)[number];
export interface WantedInput {
  state: "missing" | "cutoff";
  domain?: WantedDomain | undefined;
  q?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
  /**
   * FS117: `domain` (default) pages by category then id; `missingSince` pages by the derived
   * missing-since date, oldest first (Missing state only — cutoff rows are not "missing").
   */
  sort?: WantedSort | undefined;
}
export const WANTED_SORTS = ["domain", "missingSince"] as const;
export type WantedSort = (typeof WANTED_SORTS)[number];
/**
 * FS117 — "missing since" per domain. There is no recorded "became missing" event, so each domain
 * uses the most defensible date it stores, normalised to YYYY-MM-DD (a date, never a guessed time):
 * - movie: `movies.added_at` (the release date lives in provider JSON and is not compared here);
 * - series episode: the later of the episode's registration (`media_identities.created_at`) and its air date;
 * - music album: the later of the album's registration and `first_release_date`;
 * - book: the work's registration (`media_identities.created_at`);
 * - audiobook: the later of the edition's `created_at` and its publication date;
 * - comic issue / podcast episode / web media: the date the registered file went missing
 *   (`file_assets.missing_since`), else the later of `created_at` and the store/publish date;
 * - game: the game's registration (`media_identities.created_at`).
 * Items migrated from another app count from when Mediarr registered them, unless the source kept
 * an added date. Rows without any date sort last.
 */
const MISSING_SINCE_LAST = "9999-12-31";
interface Candidate {
  id: string;
  domain: WantedDomain;
  title: string;
  parent_id: string | null;
  profile_id: string | null;
  missing_since: string | null;
  cursor_key: string;
}
export interface WantedItem {
  sources?: WantedSource[];
  upgradeBudgetHold?: { reason: "weekly-limit" | "legacy-active" | "invalid-budget"; resetsAt: string };
  searchWindow?: MovieSearchWindow;
  id: string;
  domain: WantedDomain;
  title: string;
  href: string;
  resourceRef: string | null;
  /** Exact title owner for reviewed video search aliases; a series row itself is an episode. */
  searchTitlesTarget?: { kind: "movie" | "series"; id: string };
  reasons: string[];
  /** The most recent search for this item, so a reader sees "never searched" or what came back. */
  lastSearch?: { at: string; results: number; outcome: string } | null;
  /** VI081: the first recorded search for this item (null when never searched), so long-missing titles stand out. */
  firstSearchAt?: string | null;
  /** VI083: per slot below its quality cutoff, the best current quality and the cutoff it aims for. */
  upgrades?: { slot: string; current: string; target: string; currentScore?: number; targetScore?: number | null }[];
  /** MA121: approved poster for the row's title, or null when none is stored (the client shows the kind icon). */
  posterUrl?: string | null;
  /** FS117: the derived missing-since date (YYYY-MM-DD) this page sorts on; only with sort=missingSince. */
  missingSince?: string | null;
  /** AU-F02: a film's release year, so remakes and same-named titles can be told apart. */
  year?: number | null;
  /** OM100: reviewed IGDB release evidence, never an acquisition capability. */
  gameRelease?: { date: string | null; status: "upcoming" | "released" | "unknown" };
}

async function attachGameReleases(db: Db, items: WantedItem[], now: Date): Promise<void> {
  const games = items.filter(item => item.domain === "game"), ids = games.map(item => item.id);
  if (!ids.length) return;
  for (const item of games) item.gameRelease = { date: null, status: "unknown" };
  const rows = await db.selectFrom("metadata_fields as m")
    .innerJoin("external_aliases as a", join => join.onRef("a.identity_id", "=", "m.identity_id").onRef("a.value", "=", "m.source_id").on("a.provider", "=", "igdb").on("a.namespace", "=", "game"))
    .select(["m.identity_id", sql<string | null>`case when length(m.value) <= 65536 then m.value else null end`.as("value")])
    .where("m.identity_id", "in", ids).where("m.field", "=", "igdbInfo").where("m.source_provider", "=", "igdb").where("m.stale", "=", 0).where("a.verified_at", "is not", null)
    .limit(ids.length + 1).execute();
  if (rows.length > ids.length) return;
  for (const item of games) {
    const matches = rows.filter(row => row.identity_id === item.id);
    const date = matches.length === 1 ? parseIgdbGameInfo(matches[0]!.value)?.releaseDate ?? null : null;
    if (date) item.gameRelease = { date, status: Date.parse(date) > now.getTime() ? "upcoming" : "released" };
  }
}

/** AU-F02: one bounded read for the films on the returned page. */
async function attachYears(db: Db, items: WantedItem[]): Promise<void> {
  const ids = [...new Set(items.filter((item) => item.domain === "movie").map((item) => item.id))];
  if (!ids.length) return;
  const rows = await db.selectFrom("movies").select(["identity_id", "year"]).where("identity_id", "in", ids).execute();
  const years = new Map(rows.map((row) => [row.identity_id, row.year]));
  for (const item of items) if (item.domain === "movie") item.year = years.get(item.id) ?? null;
}

/** One bounded pair of reads for the returned page, never one per row. */
async function attachPosters(db: Db, items: WantedItem[], identities: Map<WantedItem, string>): Promise<void> {
  const ids = [...new Set(identities.values())];
  if (!ids.length) return;
  const [present, selected] = await Promise.all([artworkPresence(db, ids, "poster"), selectedArtworkUrls(db, ids, "poster")]);
  for (const item of items) {
    const id = identities.get(item);
    if (!id) continue;
    item.posterUrl = selected.get(id) ?? (present.has(id) ? `/api/v1/artwork/poster/${id}` : null);
  }
}
interface FileRow {
  item_id: string;
  representation_id: string | null;
  path: string;
  import_quality: string | null;
  size_bytes: number;
}
interface RepRow {
  item_id: string;
  id: string;
  slot_key: string;
  monitored: number;
  quality_profile_id: string | null;
}

/** Bounded keyset scan: file evidence is fetched in batches, never once per library item. */
export async function listWanted(db: Db, input: WantedInput, now = new Date()) {
  const upgradeBudget = input.state === "cutoff" ? await readVideoUpgradeBudget(db, now) : null;
  const limit = Math.max(1, Math.min(100, input.limit ?? 50));
  const scanLimit = Math.min(400, limit * 4);
  const today = now.toISOString().slice(0, 10);
  const fragments: { domain: WantedDomain; query: ReturnType<typeof sql> }[] = [
    {
      domain: "movie",
      query: sql`select m.identity_id id, 'movie' domain, m.title, m.identity_id parent_id, m.representation_profile_id profile_id, substr(m.added_at, 1, 10) missing_since from movies m where m.monitored = 1`,
    },
    {
      domain: "series",
      query: sql`select e.identity_id id, 'series' domain, s.title || ' · S' || cast(e.season_number as text) || ' E' || cast(e.episode_number as text) || ' · ' || coalesce(e.title, 'Untitled episode') title, s.identity_id parent_id, s.representation_profile_id profile_id, case when coalesce(substr(e.air_date, 1, 10), '') > coalesce(substr((select i.created_at from media_identities i where i.id = e.identity_id), 1, 10), '') then substr(e.air_date, 1, 10) else coalesce(substr((select i.created_at from media_identities i where i.id = e.identity_id), 1, 10), substr(e.air_date, 1, 10)) end missing_since from episodes e join series s on s.identity_id = e.series_identity_id where e.monitored = 1 and s.monitored = 1 and e.air_date is not null and ((length(e.air_date) <= 10 and e.air_date <= ${today}) or (length(e.air_date) > 10 and e.air_date <= ${now.toISOString()})) and not exists (select 1 from seasons sn where sn.series_identity_id = s.identity_id and sn.season_number = e.season_number and sn.monitored = 0)`,
    },
  ];
  if (input.state === "cutoff")
    // ledger #279: an album whose rendition slots hold registered track files is evaluated
    // against each slot's quality goal (audio target + optional upgrade cutoff)
    fragments.push({
      domain: "music",
      query: sql`select a.identity_id id, 'music' domain, ar.name || ' · ' || a.title title, ar.identity_id parent_id, cast(null as text) profile_id, case when coalesce(substr(a.first_release_date, 1, 10), '') > coalesce(substr((select i.created_at from media_identities i where i.id = a.identity_id), 1, 10), '') then substr(a.first_release_date, 1, 10) else coalesce(substr((select i.created_at from media_identities i where i.id = a.identity_id), 1, 10), substr(a.first_release_date, 1, 10)) end missing_since from album_groups a join artists ar on ar.identity_id = a.artist_identity_id where a.monitored = 1 and ar.monitored = 1 and exists(select 1 from music_representations r join album_editions e on e.id = r.edition_id join music_representation_files m on m.representation_id = r.id where e.album_group_identity_id = a.identity_id)`,
    });
  if (input.state === "cutoff")
    // ledger #286: an audiobook edition with a complete copy is cutoff-unmet when every copy is
    // below its Audio policy target, or while a representation wish (alternative/upgrade) is wanted
    fragments.push({
      domain: "audiobook",
      query: sql`select a.identity_id id, 'audiobook' domain, w.title, w.identity_id parent_id, cast(null as text) profile_id, case when coalesce(substr(a.publication_date, 1, 10), '') > coalesce(substr(a.created_at, 1, 10), '') then substr(a.publication_date, 1, 10) else coalesce(substr(a.created_at, 1, 10), substr(a.publication_date, 1, 10)) end missing_since from audiobook_editions a join works w on w.identity_id = a.work_identity_id join authors au on au.identity_id = w.author_identity_id where a.monitored = 1 and w.monitored = 1 and au.monitored = 1 and exists(select 1 from audiobook_representations r where r.edition_identity_id = a.identity_id and r.status = 'filled')`,
    });
  if (input.state === "missing")
    fragments.push(
      {
        domain: "music",
        query: sql`select a.identity_id id, 'music' domain, ar.name || ' · ' || a.title title, ar.identity_id parent_id, cast(null as text) profile_id, case when coalesce(substr(a.first_release_date, 1, 10), '') > coalesce(substr((select i.created_at from media_identities i where i.id = a.identity_id), 1, 10), '') then substr(a.first_release_date, 1, 10) else coalesce(substr((select i.created_at from media_identities i where i.id = a.identity_id), 1, 10), substr(a.first_release_date, 1, 10)) end missing_since from album_groups a join artists ar on ar.identity_id = a.artist_identity_id where a.monitored = 1 and ar.monitored = 1 and (a.release_year is null or a.release_year <= ${now.getUTCFullYear()}) and (not exists(select 1 from tracks t join album_editions ae on ae.id = t.album_edition_id where ae.id = (select chosen.id from album_editions chosen where chosen.album_group_identity_id = a.identity_id order by chosen.is_default desc, chosen.id limit 1)) or exists(select 1 from tracks t join album_editions ae on ae.id = t.album_edition_id where ae.id = (select chosen.id from album_editions chosen where chosen.album_group_identity_id = a.identity_id order by chosen.is_default desc, chosen.id limit 1) and t.monitored = 1 and not exists(select 1 from track_file_mappings tf join file_assets f on f.id = tf.file_asset_id where tf.track_id = t.id and f.missing_since is null)))`,
      },
      {
        domain: "book",
        query: sql`select w.identity_id id, 'book' domain, w.title, w.identity_id parent_id, cast(null as text) profile_id, substr((select i.created_at from media_identities i where i.id = w.identity_id), 1, 10) missing_since from works w join authors a on a.identity_id = w.author_identity_id where w.monitored = 1 and a.monitored = 1 and (w.first_published_year is null or w.first_published_year <= ${now.getUTCFullYear()}) and (exists(select 1 from book_format_targets t where t.work_identity_id = w.identity_id and t.monitored = 1 and t.requirement = 'required' and (t.edition_id is null or exists(select 1 from book_editions selected where selected.id = t.edition_id and selected.work_identity_id = t.work_identity_id and selected.monitored = 1)) and not exists(select 1 from edition_format_assets ef join book_editions be on be.id = ef.edition_id join file_assets f on f.id = ef.file_asset_id where be.work_identity_id = t.work_identity_id and (t.edition_id is null or ef.edition_id = t.edition_id) and lower(ef.format) = lower(t.format) and f.missing_since is null)) or (not exists(select 1 from book_format_targets t where t.work_identity_id = w.identity_id) and exists(select 1 from book_editions b where b.work_identity_id = w.identity_id and b.kind = 'ebook' and b.monitored = 1 and not exists(select 1 from edition_format_assets ef join file_assets f on f.id = ef.file_asset_id where ef.edition_id = b.id and f.missing_since is null))))`,
      },
      {
        domain: "audiobook",
        query: sql`select a.identity_id id, 'audiobook' domain, w.title, w.identity_id parent_id, cast(null as text) profile_id, case when coalesce(substr(a.publication_date, 1, 10), '') > coalesce(substr(a.created_at, 1, 10), '') then substr(a.publication_date, 1, 10) else coalesce(substr(a.created_at, 1, 10), substr(a.publication_date, 1, 10)) end missing_since from audiobook_editions a join works w on w.identity_id = a.work_identity_id join authors au on au.identity_id = w.author_identity_id where a.monitored = 1 and w.monitored = 1 and au.monitored = 1 and (a.publication_date is null or substr(a.publication_date, 1, 10) <= ${today}) and not exists(select 1 from audiobook_representations r where r.edition_identity_id = a.identity_id and r.status = 'filled' and (select count(*) from audiobook_parts p join file_assets f on f.id = p.file_asset_id where p.representation_id = r.id and p.status = 'present' and f.missing_since is null) >= coalesce(a.expected_part_count, nullif(r.part_count, 0), 1) and not exists(select 1 from audiobook_parts p left join file_assets f on f.id = p.file_asset_id where p.representation_id = r.id and p.status <> 'duplicate' and (p.status <> 'present' or f.id is null or f.missing_since is not null)))`,
      },
      {
        domain: "comic",
        query: sql`select c.identity_id id, 'comic' domain, s.title || ' #' || c.issue_identifier title, s.identity_id parent_id, cast(null as text) profile_id, coalesce(substr(f.missing_since, 1, 10), case when coalesce(substr(c.store_date, 1, 10), '') > coalesce(substr(c.created_at, 1, 10), '') then substr(c.store_date, 1, 10) else coalesce(substr(c.created_at, 1, 10), substr(c.store_date, 1, 10)) end) missing_since from comic_issues c join comic_series s on s.identity_id = c.series_identity_id left join file_assets f on f.id = c.file_asset_id where c.monitored = 1 and s.monitored = 1 and (c.store_date is null or substr(c.store_date, 1, 10) <= ${today}) and (c.file_asset_id is null or (c.wanted = 1 and f.missing_since is not null))`,
      },
      {
        domain: "podcast",
        query: sql`select p.identity_id id, 'podcast' domain, s.title || ' · ' || p.title title, s.identity_id parent_id, cast(null as text) profile_id, coalesce(substr(f.missing_since, 1, 10), case when coalesce(substr(p.published_at, 1, 10), '') > coalesce(substr(p.created_at, 1, 10), '') then substr(p.published_at, 1, 10) else coalesce(substr(p.created_at, 1, 10), substr(p.published_at, 1, 10)) end) missing_since from podcast_episodes p join podcast_shows s on s.identity_id = p.show_identity_id left join file_assets f on f.id = p.file_asset_id where p.monitored = 1 and p.wanted = 1 and s.monitored = 1 and (p.published_at is null or ((p.published_at <= ${today} and length(p.published_at) <= 10) or (length(p.published_at) > 10 and p.published_at <= ${now.toISOString()}))) and (f.id is null or f.missing_since is not null)`,
      },
      {
        domain: "creator",
        query: sql`select c.identity_id id, 'creator' domain, c.title, c.creator_identity_id parent_id, cast(null as text) profile_id, coalesce(substr(f.missing_since, 1, 10), case when coalesce(substr(c.published_at, 1, 10), '') > coalesce(substr(c.created_at, 1, 10), '') then substr(c.published_at, 1, 10) else coalesce(substr(c.created_at, 1, 10), substr(c.published_at, 1, 10)) end) missing_since from creator_media c left join creators p on p.identity_id = c.creator_identity_id left join file_assets f on f.id = c.file_asset_id where c.monitored = 1 and c.wanted = 1 and (c.creator_identity_id is null or p.monitored = 1) and (c.published_at is null or ((c.published_at <= ${today} and length(c.published_at) <= 10) or (length(c.published_at) > 10 and c.published_at <= ${now.toISOString()}))) and (f.id is null or f.missing_since is not null)`,
      },
      {
        domain: "game",
        query: sql`select g.identity_id id, 'game' domain, g.title, g.identity_id parent_id, cast(null as text) profile_id, substr((select i.created_at from media_identities i where i.id = g.identity_id), 1, 10) missing_since from games g where g.monitored = 1 and not exists(select 1 from game_editions ge left join file_assets f on f.id = ge.file_asset_id where ge.game_identity_id = g.identity_id and ((f.id is not null and f.missing_since is null) or ge.directory_path is not null))`,
      }
    );
  const queryText = (input.q ?? "")
    .trim()
    .toLocaleLowerCase()
    .replace(/[!%_]/g, (c) => `!${c}`);
  // D10: the cursor, domain and title filters are pushed into EACH domain fragment and every
  // fragment is limited to `scanLimit`, so a page reads at most `scanLimit` rows per domain instead
  // of materialising the whole library's wanted union. Cursor keys are `domain:id`; domain names are
  // never prefixes of one another, so comparing the key equals comparing (domain, id).
  const cursor = input.cursor ?? "";
  const separator = cursor.indexOf(":");
  const cursorDomain = separator >= 0 ? cursor.slice(0, separator) : cursor;
  const cursorId = separator >= 0 ? cursor.slice(separator + 1) : null;
  const titleFilter = sql`lower(f.title) like ${`%${queryText}%`} escape '!'`;
  const bySince = input.sort === "missingSince" && input.state === "missing";
  // FS117: keyset on (missing-since date, domain, id) packed into one comparable string — the date is
  // fixed-width YYYY-MM-DD and `domain:id` breaks ties exactly like the default order. Each fragment
  // is still bounded to `scanLimit` rows before the union is merged.
  const sinceKey = sql`coalesce(f.missing_since, ${MISSING_SINCE_LAST}) || '|' || f.domain || ':' || f.id`;
  const bySinceFragments = fragments
    .filter((fragment) => !input.domain || fragment.domain === input.domain)
    .map(
      (fragment, index) =>
        sql`select * from (select g.* from (select f.*, ${sinceKey} sort_key from (${fragment.query}) f where ${titleFilter}) g${cursor ? sql` where g.sort_key > ${cursor}` : sql``} order by g.sort_key limit ${scanLimit}) ${sql.raw(`w${index}`)}`
    );
  const bounded = bySince ? [] : fragments
    .filter((fragment) => !input.domain || fragment.domain === input.domain)
    .filter((fragment) => !cursor || fragment.domain >= cursorDomain)
    .map((fragment, index) => {
      const after =
        cursor && fragment.domain === cursorDomain
          ? cursorId === null
            ? sql` and 1 = 0`
            : sql` and f.id > ${cursorId}`
          : sql``;
      return sql`select * from (select f.* from (${fragment.query}) f where ${titleFilter}${after} order by f.id limit ${scanLimit}) ${sql.raw(`w${index}`)}`;
    });
  const result = bySince
    ? bySinceFragments.length
      ? await sql<Candidate>`select *, sort_key cursor_key from (${sql.join(bySinceFragments, sql` union all `)}) candidates order by sort_key limit ${scanLimit}`.execute(db)
      : { rows: [] as Candidate[] }
    : bounded.length
    ? await sql<Candidate>`select *, domain || ':' || id cursor_key from (${sql.join(bounded, sql` union all `)}) candidates order by domain, id limit ${scanLimit}`.execute(
        db
      )
    : { rows: [] as Candidate[] };
  const rows = result.rows;
  const bookIds = rows.filter((r) => r.domain === "book").map((r) => r.id);
  const missingBookFormats = bookIds.length
    ? (
        await sql<{
          work_identity_id: string;
          format: string;
        }>`select t.work_identity_id, t.format from book_format_targets t where t.work_identity_id in (${sql.join(bookIds)}) and t.monitored = 1 and t.requirement = 'required' and (t.edition_id is null or exists(select 1 from book_editions selected where selected.id = t.edition_id and selected.work_identity_id = t.work_identity_id and selected.monitored = 1)) and not exists(select 1 from edition_format_assets ef join book_editions be on be.id = ef.edition_id join file_assets f on f.id = ef.file_asset_id where be.work_identity_id = t.work_identity_id and (t.edition_id is null or ef.edition_id = t.edition_id) and lower(ef.format) = lower(t.format) and f.missing_since is null)`.execute(
          db
        )
      ).rows
    : [];
  const movieIds = rows.filter((r) => r.domain === "movie").map((r) => r.id);
  // Minimum availability (announced / in cinemas / released) gates movies before file evidence.
  const movieAvailability = await loadMovieAvailability(db, movieIds, now);
  const episodeIds = rows.filter((r) => r.domain === "series").map((r) => r.id);
  const reps: RepRow[] = [];
  const files: FileRow[] = [];
  if (movieIds.length) {
    reps.push(
      ...(
        await sql<RepRow>`select e.movie_identity_id item_id, r.id, r.slot_key, r.monitored, r.quality_profile_id from movie_representations r join movie_editions e on e.id = r.edition_id where e.movie_identity_id in (${sql.join(movieIds)}) and e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1)`.execute(
          db
        )
      ).rows
    );
    files.push(
      ...(
        await sql<FileRow>`select e.movie_identity_id item_id, r.id representation_id, f.path, f.import_quality, f.size_bytes from movie_representations r join movie_editions e on e.id = r.edition_id join movie_representation_files mf on mf.representation_id = r.id join file_assets f on f.id = mf.file_asset_id where e.movie_identity_id in (${sql.join(movieIds)}) and e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1) and f.missing_since is null union all select e.movie_identity_id item_id, cast(null as text) representation_id, f.path, f.import_quality, f.size_bytes from movie_editions e join movie_edition_files mf on mf.edition_id = e.id join file_assets f on f.id = mf.file_asset_id where e.movie_identity_id in (${sql.join(movieIds)}) and e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1) and f.missing_since is null`.execute(
          db
        )
      ).rows
    );
  }
  if (episodeIds.length) {
    reps.push(
      ...(
        await sql<RepRow>`select episode_identity_id item_id, id, slot_key, monitored, quality_profile_id from episode_representations where episode_identity_id in (${sql.join(episodeIds)})`.execute(
          db
        )
      ).rows
    );
    files.push(
      ...(
        await sql<FileRow>`select r.episode_identity_id item_id, r.id representation_id, f.path, f.import_quality, f.size_bytes from episode_representations r join episode_representation_files ef on ef.representation_id = r.id join file_assets f on f.id = ef.file_asset_id where r.episode_identity_id in (${sql.join(episodeIds)}) and f.missing_since is null union all select ef.episode_identity_id item_id, cast(null as text) representation_id, f.path, f.import_quality, f.size_bytes from episode_file_mappings ef join file_assets f on f.id = ef.file_asset_id where ef.episode_identity_id in (${sql.join(episodeIds)}) and f.missing_since is null`.execute(
          db
        )
      ).rows
    );
  }
  const upgradeProtectedItems = await protectedVideoItems(db, movieIds, episodeIds);
  const profiles = new RepresentationProfileRepository(db);
  const monitorIntents = await readEpisodeSlotMonitoring(db, episodeIds);
  const seasonGates = await readEpisodeSlotSeasonGates(db, episodeIds);
  const acquisitionBlocks = await new AcquisitionExclusionRepository(db).matcher();
  const profileCache = new Map<string, Awaited<ReturnType<typeof profiles.resolveForItem>>>();
  const policyCache = new Map<string, DecisionPolicy>();
  const limitations = new Set<string>([
    "Missing reflects registered file evidence; it does not scan your storage. Episodes without a known past air date are excluded.",
    "Cutoff evaluation covers movies, TV episodes and Music rendition slots (from recorded audio analysis; unanalyzed tracks are not counted). Other media use their own acquisition policies and are not declared cutoff-complete here.",
  ]);
  if (input.state === "cutoff")
    limitations.add(
      "Audiobook cutoff compares each complete copy's measured codec with its Audio policy tier/codec target and lists wanted alternative or upgrade representations."
    );
  if (input.state === "missing")
    limitations.add(
      "Books follow monitored required format targets, or monitored ebook editions when no targets exist. Games with a registered folder require a storage scan to confirm folder presence. Podcast and web-media entries follow their explicit Wanted selection."
    );
  const items: WantedItem[] = [];
  /** MA121: the identity whose poster stands for each returned row (an episode shows its series). */
  const posterIdentity = new Map<WantedItem, string>();
  let consumed = 0;
  let excludedCount = 0;
  let notAvailableCount = 0;
  for (const row of rows) {
    consumed++;
    if (row.domain === "movie" && movieAvailability.get(row.id)?.available !== true && movieAvailability.get(row.id)?.searchWindow?.state !== "scheduled") {
      notAvailableCount++;
      continue;
    }
    const resourceRef = candidateResourceRef(row);
    const itemBlock = acquisitionBlocks.match({
      domain: row.domain,
      resourceRef,
      title: row.title,
    });
    if (itemBlock && itemBlock.scopeType !== "representation") {
      excludedCount++;
      continue;
    }
    const reasons: string[] = [];
    const upgrades: NonNullable<WantedItem["upgrades"]> = [];
    if (row.domain === "movie" || row.domain === "series") {
      const evidence = await evaluateVideoWantedEvidence(db, { id: row.id, domain: row.domain, profile_id: row.profile_id }, resourceRef, input.state,
        { profiles, profileCache, policyCache, reps, files, seasonGates, monitorIntents, acquisitionBlocks, limitations, upgradeProtectedItems });
      reasons.push(...evidence.reasons); upgrades.push(...evidence.upgrades); excludedCount += evidence.excludedCount;
    } else if (input.state === "cutoff" && row.domain === "audiobook") {
      let wish = null;
      try {
        wish = await readOpenAudiobookRepresentationWish(db, row.id);
      } catch {
        limitations.add(
          "Some audiobook representation wishes could not be read; those editions are omitted."
        );
        continue;
      }
      if (wish)
        reasons.push(
          wish.purpose === "upgrade"
            ? `Upgrade wanted: ${wish.label} (${wish.reason ?? "below cutoff"})`
            : `Alternative representation wanted: ${wish.label}`
        );
      else {
        const cutoff = await evaluateEditionCutoff(db, row.id);
        if (cutoff.state === "unmet") reasons.push(`Upgrade wanted: ${cutoff.reason}`);
        else if (cutoff.state === "unknown")
          limitations.add(
            "Some audiobook copies have unknown measured codecs; their cutoff is not evaluated."
          );
        else if (cutoff.state === "unavailable")
          limitations.add(
            "Some audiobook Audio policies could not be read; those editions' cutoff is not evaluated."
          );
      }
    } else if (input.state === "cutoff" && row.domain === "music")
      // evaluated lazily, only for rows this page actually reaches (stops once the page is full)
      reasons.push(...((await musicRenditionUpgradeReasons(db, [row.id])).get(row.id) ?? []));
    else
      reasons.push(
        row.domain === "book" &&
          missingBookFormats.some((target) => target.work_identity_id === row.id)
          ? `Required formats missing: ${[...new Set(missingBookFormats.filter((target) => target.work_identity_id === row.id).map((target) => target.format.toUpperCase()))].join(", ")}`
          : row.domain === "music"
            ? "Monitored tracks missing or track list not yet registered"
            : row.domain === "audiobook"
              ? "No complete registered file evidence"
              : "No present registered file"
      );
    if (reasons.length) {
      const item: WantedItem = {
        id: row.id,
        domain: row.domain,
        title: row.title,
        ...destination(row),
        ...(row.domain === "movie" ? { searchTitlesTarget: { kind: "movie" as const, id: row.id } }
          : row.domain === "series" && row.parent_id ? { searchTitlesTarget: { kind: "series" as const, id: row.parent_id } } : {}),
        reasons: [...new Set(reasons)],
        ...((row.domain === "movie" || row.domain === "series") && upgradeBudget?.enabled &&
          (!upgradeBudget.valid || upgradeBudget.legacyActiveUnaccounted || upgradeBudget.exhausted) ? {
            upgradeBudgetHold: { reason: !upgradeBudget.valid ? "invalid-budget" as const : upgradeBudget.legacyActiveUnaccounted ? "legacy-active" as const : "weekly-limit" as const,
              resetsAt: upgradeBudget.resetsAt },
          } : {}),
        ...(row.domain === "movie" && movieAvailability.get(row.id)?.searchWindow ? { searchWindow: movieAvailability.get(row.id)!.searchWindow! } : {}),
        ...(upgrades.length ? { upgrades } : {}),
        ...(bySince ? { missingSince: row.missing_since ?? null } : {}),
      };
      items.push(item);
      posterIdentity.set(item, (row.domain === "series" || row.domain === "comic") && row.parent_id ? row.parent_id : row.id);
    }
    if (items.length >= limit) break;
  }
  if (notAvailableCount > 0)
    limitations.add(
      `${notAvailableCount} monitored movie(s) have not reached their minimum availability yet and are not wanted.`
    );
  if (excludedCount > 0)
    limitations.add(
      `${excludedCount} wanted target(s) are hidden by an active acquisition exclusion or deletion tombstone.`
    );
  await attachLastSearch(db, items);
  await attachPosters(db, items, posterIdentity);
  await attachYears(db, items);
  await attachGameReleases(db, items, now);
  return {
    items,
    nextCursor:
      consumed && (consumed < rows.length || rows.length === scanLimit)
        ? rows[consumed - 1]!.cursor_key
        : null,
    scanned: consumed,
    limitations: [...limitations],
    excludedCount,
    state: input.state,
    domain: input.domain ?? "all",
    sort: bySince ? ("missingSince" as const) : ("domain" as const),
  };
}
/**
 * One bounded read for the page: the latest search attempt per item. Items whose domain has no
 * search resource stay without the field; items never searched get null.
 */
async function attachLastSearch(db: Db, items: WantedItem[]): Promise<void> {
  const refs = [
    ...new Set(items.map((item) => item.resourceRef).filter((ref): ref is string => !!ref)),
  ];
  if (refs.length === 0) return;
  const rows = await db
    .selectFrom("search_attempts as sa")
    .innerJoin(
      (eb) =>
        eb
          .selectFrom("search_attempts")
          .select(["resource_ref", (inner) => inner.fn.max("started_at").as("latest"), (inner) => inner.fn.min("started_at").as("first")])
          .where("resource_ref", "in", refs)
          .groupBy("resource_ref")
          .as("latest"),
      (join) =>
        join
          .onRef("latest.resource_ref", "=", "sa.resource_ref")
          .onRef("latest.latest", "=", "sa.started_at")
    )
    .select(["sa.resource_ref", "sa.started_at", "sa.result_count", "sa.outcome", "latest.first"])
    .execute();
  const latest = new Map(rows.map((row) => [row.resource_ref, row]));
  for (const item of items) {
    if (!item.resourceRef) continue;
    const row = latest.get(item.resourceRef);
    item.lastSearch = row
      ? { at: row.started_at, results: Number(row.result_count), outcome: row.outcome }
      : null;
    item.firstSearchAt = row ? String(row.first) : null;
  }
}

function candidateResourceRef(row: Candidate): string {
  switch (row.domain) {
    case "movie":
      return `movie:${row.id}`;
    case "series":
      return `episode:${row.id}`;
    case "music":
      return `album:${row.id}`;
    case "book":
      return `book-work:${row.id}`;
    case "audiobook":
      return `audiobook-edition:${row.id}`;
    case "comic":
      return `comic-issue:${row.id}`;
    case "podcast":
      return `podcast-episode:${row.id}`;
    case "creator":
      return `creator-media:${row.id}`;
    case "game":
      return `game:${row.id}`;
  }
}
function destination(row: Candidate): { href: string; resourceRef: string | null } {
  const id = encodeURIComponent(row.id);
  const parent = encodeURIComponent(row.parent_id ?? row.id);
  switch (row.domain) {
    case "movie":
      return { href: `/movie/${id}`, resourceRef: `movie:${row.id}` };
    case "series":
      return { href: `/series/${parent}`, resourceRef: `episode:${row.id}` };
    case "music":
      return { href: `/music/artists/${parent}`, resourceRef: null };
    case "book":
      return { href: `/books/${parent}`, resourceRef: null };
    case "audiobook":
      return { href: `/audiobooks/${id}`, resourceRef: null };
    case "comic":
      return { href: `/comics/${parent}`, resourceRef: `comic-issue:${row.id}` };
    case "podcast":
      return { href: `/podcasts/${parent}`, resourceRef: null };
    case "creator":
      return { href: `/creator-media/${id}`, resourceRef: null };
    case "game":
      return { href: `/games/${id}`, resourceRef: null };
  }
}

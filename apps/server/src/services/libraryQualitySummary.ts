import { sql, type Db } from "@mediarr/database";
import { listWanted } from "./wanted.js";

/**
 * SN009: where the library lags behind, per video kind: how many titles that have a file are below
 * their quality cutoff, have no Dutch subtitle and have no artwork. Bounded and cached: the cutoff
 * count walks at most CUTOFF_SCAN_CAP rows of the Wanted cutoff list (the same evaluation Wanted
 * uses) and says when it stopped; the result is kept for CACHE_MS. Read-only.
 */
export const CUTOFF_SCAN_CAP = 500;
export const CACHE_MS = 10 * 60 * 1000;
const CUTOFF_SCAN_PAGES = 20;

export interface QualityKindSummary {
  kind: "movie" | "series";
  /** movies with a present file, or episodes with a present file */
  withFile: number;
  belowCutoff: number;
  /** true when the cutoff walk stopped at the cap ("500 or more") */
  belowCutoffCapped: boolean;
  withoutDutchSubtitles: number;
  /** titles (movies or series) without poster artwork */
  withoutArtwork: number;
  /** all titles of this kind, the denominator for artwork */
  titles: number;
}

export interface QualitySummary {
  computedAt: string;
  kinds: QualityKindSummary[];
}

const DUTCH = sql`(lower(sa.language) in ('nl', 'nld', 'dut') or lower(sa.language) like 'nl-%')`;

async function count(db: Db, query: ReturnType<typeof sql>): Promise<number> {
  const result = await sql<{ n: number | string }>`select count(*) as n from (${query}) counted`.execute(db);
  return Number(result.rows[0]?.n ?? 0);
}

async function belowCutoff(db: Db, domain: "movie" | "series"): Promise<{ count: number; capped: boolean }> {
  let total = 0;
  let cursor: string | undefined;
  // a page may hold no rows (all skipped) and still go on; the page count bounds the walk as well
  for (let pages = 0; pages < CUTOFF_SCAN_PAGES; pages++) {
    const page = await listWanted(db, { state: "cutoff", domain, limit: 100, ...(cursor ? { cursor } : {}) });
    total += page.items.length;
    if (!page.nextCursor) return { count: total, capped: false };
    if (total >= CUTOFF_SCAN_CAP) return { count: total, capped: true };
    cursor = page.nextCursor;
  }
  return { count: total, capped: true };
}

export async function computeQualitySummary(db: Db, now = new Date()): Promise<QualitySummary> {
  const movieWithFile = sql`select m.identity_id from movies m where exists (select 1 from movie_editions me join movie_edition_files mef on mef.edition_id = me.id join file_assets f on f.id = mef.file_asset_id where me.movie_identity_id = m.identity_id and f.missing_since is null)`;
  const movieNoDutch = sql`select m.identity_id from movies m where exists (select 1 from movie_editions me join movie_edition_files mef on mef.edition_id = me.id join file_assets f on f.id = mef.file_asset_id where me.movie_identity_id = m.identity_id and f.missing_since is null) and not exists (select 1 from movie_editions me join movie_edition_files mef on mef.edition_id = me.id join subtitle_artifacts sa on sa.media_file_asset_id = mef.file_asset_id where me.movie_identity_id = m.identity_id and sa.superseded_at is null and ${DUTCH})`;
  const episodeWithFile = sql`select e.identity_id from episodes e where exists (select 1 from episode_file_mappings ef join file_assets f on f.id = ef.file_asset_id where ef.episode_identity_id = e.identity_id and f.missing_since is null)`;
  const episodeNoDutch = sql`select e.identity_id from episodes e where exists (select 1 from episode_file_mappings ef join file_assets f on f.id = ef.file_asset_id where ef.episode_identity_id = e.identity_id and f.missing_since is null) and not exists (select 1 from episode_file_mappings ef join subtitle_artifacts sa on sa.media_file_asset_id = ef.file_asset_id where ef.episode_identity_id = e.identity_id and sa.superseded_at is null and ${DUTCH})`;
  const noArtwork = (table: "movies" | "series") =>
    sql`select t.identity_id from ${sql.table(table)} t where not exists (select 1 from metadata_fields mf where mf.identity_id = t.identity_id and mf.field in ('poster', 'cover'))`;
  const titles = (table: "movies" | "series") => sql`select identity_id from ${sql.table(table)}`;

  const [movieCutoff, seriesCutoff] = [await belowCutoff(db, "movie"), await belowCutoff(db, "series")];
  const kinds: QualityKindSummary[] = [
    {
      kind: "movie",
      withFile: await count(db, movieWithFile),
      belowCutoff: movieCutoff.count,
      belowCutoffCapped: movieCutoff.capped,
      withoutDutchSubtitles: await count(db, movieNoDutch),
      withoutArtwork: await count(db, noArtwork("movies")),
      titles: await count(db, titles("movies")),
    },
    {
      kind: "series",
      withFile: await count(db, episodeWithFile),
      belowCutoff: seriesCutoff.count,
      belowCutoffCapped: seriesCutoff.capped,
      withoutDutchSubtitles: await count(db, episodeNoDutch),
      withoutArtwork: await count(db, noArtwork("series")),
      titles: await count(db, titles("series")),
    },
  ];
  return { computedAt: now.toISOString(), kinds };
}

const cache = new WeakMap<Db, { at: number; value: QualitySummary }>();

/** The cached summary (recomputed after CACHE_MS, or when `refresh` asks for it). */
export async function qualitySummary(db: Db, options: { refresh?: boolean; now?: number } = {}): Promise<QualitySummary> {
  const now = options.now ?? Date.now();
  const hit = cache.get(db);
  if (hit && !options.refresh && now - hit.at < CACHE_MS) return hit.value;
  const value = await computeQualitySummary(db, new Date(now));
  cache.set(db, { at: now, value });
  return value;
}

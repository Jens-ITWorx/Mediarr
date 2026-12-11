import type { Db } from "@mediarr/database";

/**
 * ST033/ST034 — the real sizes of the video files in the library, per recorded quality, so size
 * limits are set on data and a change can say which existing files it would put outside its range.
 *
 * Only present movie and episode files count. The quality is the operator's correction when there
 * is one, else the quality recorded at import; a file without either is left out (never guessed).
 * MiB per minute needs a measured duration (Media Truth); files without one count only in GiB.
 */
export const QUALITY_SIZE_SAMPLE_LIMIT = 4000;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

interface SizedFile {
  id: string;
  bytes: number;
  quality: string;
  minutes: number | null;
  owner: { kind: "movie"; id: string } | { kind: "episode"; id: string };
}

const durationRe = /"durationSeconds"\s*:\s*(\d+(?:\.\d+)?)/;
function minutesOf(mediaInfo: string | null): number | null {
  if (!mediaInfo) return null;
  const match = durationRe.exec(mediaInfo);
  const seconds = match ? Number(match[1]) : Number.NaN;
  return Number.isFinite(seconds) && seconds >= 60 ? seconds / 60 : null;
}

async function videoFiles(db: Db, quality?: string): Promise<SizedFile[]> {
  const movieRows = await db
    .selectFrom("movie_edition_files")
    .innerJoin("movie_editions", "movie_editions.id", "movie_edition_files.edition_id")
    .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
    .leftJoin("file_quality_overrides", "file_quality_overrides.file_asset_id", "file_assets.id")
    .select([
      "file_assets.id as id",
      "file_assets.size_bytes as bytes",
      "file_assets.media_info as mediaInfo",
      "file_assets.import_quality as imported",
      "file_quality_overrides.quality as corrected",
      "movie_editions.movie_identity_id as owner",
    ])
    .where("file_assets.missing_since", "is", null)
    .execute();
  const episodeRows = await db
    .selectFrom("episode_file_mappings")
    .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
    .leftJoin("file_quality_overrides", "file_quality_overrides.file_asset_id", "file_assets.id")
    .select([
      "file_assets.id as id",
      "file_assets.size_bytes as bytes",
      "file_assets.media_info as mediaInfo",
      "file_assets.import_quality as imported",
      "file_quality_overrides.quality as corrected",
      "episode_file_mappings.episode_identity_id as owner",
    ])
    .where("file_assets.missing_since", "is", null)
    .execute();
  const seen = new Set<string>();
  const files: SizedFile[] = [];
  const add = (row: (typeof movieRows)[number], kind: "movie" | "episode") => {
    const recorded = row.corrected ?? row.imported;
    const bytes = Number(row.bytes);
    if (!recorded || seen.has(row.id) || !Number.isFinite(bytes) || bytes <= 0) return;
    if (quality && recorded !== quality) return;
    seen.add(row.id);
    files.push({ id: row.id, bytes, quality: recorded, minutes: minutesOf(row.mediaInfo), owner: { kind, id: row.owner } });
  };
  for (const row of movieRows) add(row, "movie");
  for (const row of episodeRows) add(row, "episode");
  return files;
}

/** Evenly spaced picks from a sorted list, so a huge library still shows its true shape. */
function sample(values: number[]): number[] {
  if (values.length <= QUALITY_SIZE_SAMPLE_LIMIT) return values;
  const step = values.length / QUALITY_SIZE_SAMPLE_LIMIT;
  return Array.from({ length: QUALITY_SIZE_SAMPLE_LIMIT }, (_, index) => values[Math.floor(index * step)]!);
}

export interface QualitySizeSummary {
  files: number;
  /** sorted ascending, GiB with two decimals */
  gib: number[];
  /** sorted ascending, MiB per minute with one decimal; only files with a measured duration */
  mibPerMinute: number[];
  withoutDuration: number;
  /** true when the arrays are an even sample of more files than the limit */
  sampled: boolean;
}

export async function readQualitySizes(db: Db): Promise<Record<string, QualitySizeSummary>> {
  const byQuality = new Map<string, SizedFile[]>();
  for (const file of await videoFiles(db)) {
    const list = byQuality.get(file.quality) ?? [];
    list.push(file);
    byQuality.set(file.quality, list);
  }
  const result: Record<string, QualitySizeSummary> = {};
  for (const [quality, files] of byQuality) {
    const gib = files.map((file) => Math.round((file.bytes / GIB) * 100) / 100).sort((a, b) => a - b);
    const rates = files
      .filter((file) => file.minutes !== null)
      .map((file) => Math.round((file.bytes / MIB / file.minutes!) * 10) / 10)
      .sort((a, b) => a - b);
    result[quality] = {
      files: files.length,
      gib: sample(gib),
      mibPerMinute: sample(rates),
      withoutDuration: files.length - rates.length,
      sampled: gib.length > QUALITY_SIZE_SAMPLE_LIMIT || rates.length > QUALITY_SIZE_SAMPLE_LIMIT,
    };
  }
  return result;
}

export interface OutsideRangeQuery {
  quality: string;
  unit: "GiB" | "MiB/min";
  min: number | null;
  max: number | null;
}

export interface OutsideRangeItem {
  kind: "movie" | "episode";
  /** movie identity, or the series identity for an episode */
  titleId: string;
  title: string;
  /** S01E02 for an episode */
  episode: string | null;
  value: number;
  side: "below" | "above";
}

/** ST034: the existing files of one quality that fall outside a proposed range (first 50). */
export async function readOutsideRange(
  db: Db,
  query: OutsideRangeQuery
): Promise<{ total: number; withoutDuration: number; items: OutsideRangeItem[] }> {
  const files = await videoFiles(db, query.quality);
  let withoutDuration = 0;
  const outside: { file: SizedFile; value: number; side: "below" | "above" }[] = [];
  for (const file of files) {
    let value: number;
    if (query.unit === "GiB") value = file.bytes / GIB;
    else if (file.minutes === null) {
      withoutDuration++;
      continue;
    } else value = file.bytes / MIB / file.minutes;
    if (query.max !== null && value > query.max) outside.push({ file, value, side: "above" });
    else if (query.min !== null && value < query.min) outside.push({ file, value, side: "below" });
  }
  outside.sort((a, b) => b.value - a.value);
  const first = outside.slice(0, 50);
  const movieIds = [...new Set(first.filter((entry) => entry.file.owner.kind === "movie").map((entry) => entry.file.owner.id))];
  const episodeIds = [...new Set(first.filter((entry) => entry.file.owner.kind === "episode").map((entry) => entry.file.owner.id))];
  const movies = movieIds.length
    ? await db.selectFrom("movies").select(["identity_id", "title", "year"]).where("identity_id", "in", movieIds).execute()
    : [];
  const episodes = episodeIds.length
    ? await db
        .selectFrom("episodes")
        .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
        .select([
          "episodes.identity_id as id",
          "episodes.season_number as season",
          "episodes.episode_number as number",
          "series.identity_id as seriesId",
          "series.title as title",
        ])
        .where("episodes.identity_id", "in", episodeIds)
        .execute()
    : [];
  const movieById = new Map(movies.map((movie) => [movie.identity_id, movie]));
  const episodeById = new Map(episodes.map((episode) => [episode.id, episode]));
  const pad = (value: number) => String(value).padStart(2, "0");
  const items: OutsideRangeItem[] = [];
  for (const entry of first) {
    const rounded = Math.round(entry.value * 100) / 100;
    if (entry.file.owner.kind === "movie") {
      const movie = movieById.get(entry.file.owner.id);
      if (!movie) continue;
      items.push({ kind: "movie", titleId: movie.identity_id, title: movie.year ? `${movie.title} (${movie.year})` : movie.title, episode: null, value: rounded, side: entry.side });
    } else {
      const episode = episodeById.get(entry.file.owner.id);
      if (!episode) continue;
      items.push({ kind: "episode", titleId: episode.seriesId, title: episode.title, episode: `S${pad(episode.season)}E${pad(episode.number)}`, value: rounded, side: entry.side });
    }
  }
  return { total: outside.length, withoutDuration, items };
}

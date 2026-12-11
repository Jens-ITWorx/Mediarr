import { sql, type Db } from "@mediarr/database";

/**
 * VI042 — the resolution tier of a recorded import quality ("Bluray-1080p", "WEBDL-2160p",
 * "DVD"), for the distribution bar above the movie grid and its click-to-filter. The SQL predicate
 * below applies exactly the same patterns so a bar count and its filter always agree.
 */
export const QUALITY_BUCKETS = ["2160p", "1080p", "720p", "sd"] as const;
export type QualityBucket = (typeof QUALITY_BUCKETS)[number];

export function qualityBucket(quality: string | null | undefined): QualityBucket | null {
  if (!quality) return null;
  const q = quality.toLowerCase();
  if (q.includes("2160") || q.includes("4k") || q.includes("uhd")) return "2160p";
  if (q.includes("1080")) return "1080p";
  if (q.includes("720")) return "720p";
  return "sd";
}

/** SQL twin of {@link qualityBucket} over `file_assets.import_quality`. */
export function qualityBucketPredicate(bucket: QualityBucket) {
  const column = sql.ref("file_assets.import_quality");
  const q = sql`lower(${column})`;
  const uhd = sql`(${q} like '%2160%' or ${q} like '%4k%' or ${q} like '%uhd%')`;
  if (bucket === "2160p") return sql<boolean>`${uhd}`;
  if (bucket === "1080p") return sql<boolean>`(not ${uhd} and ${q} like '%1080%')`;
  if (bucket === "720p") return sql<boolean>`(not ${uhd} and ${q} not like '%1080%' and ${q} like '%720%')`;
  return sql<boolean>`(${column} is not null and not ${uhd} and ${q} not like '%1080%' and ${q} not like '%720%')`;
}

/**
 * Movies per tier, counting a movie once in each tier it has a present file in (a movie with a
 * 1080p and a 2160p edition counts in both, exactly as each tier's filter would list it).
 */
export async function movieQualityBuckets(db: Db): Promise<Record<QualityBucket, number>> {
  const rows = await db
    .selectFrom("movie_editions")
    .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
    .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
    .select(["movie_editions.movie_identity_id as id", "file_assets.import_quality as quality"])
    .where("file_assets.missing_since", "is", null)
    .execute();
  const seen: Record<QualityBucket, Set<string>> = {
    "2160p": new Set(),
    "1080p": new Set(),
    "720p": new Set(),
    sd: new Set(),
  };
  for (const row of rows) {
    const bucket = qualityBucket(row.quality);
    if (bucket) seen[bucket].add(row.id);
  }
  return {
    "2160p": seen["2160p"].size,
    "1080p": seen["1080p"].size,
    "720p": seen["720p"].size,
    sd: seen.sd.size,
  };
}

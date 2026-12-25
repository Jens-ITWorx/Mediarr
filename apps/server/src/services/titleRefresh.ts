import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import type { Runtime } from "./runtime.js";
import { hiddenVideoTitles } from "./videoLibraryFilters.js";

export type TitleRefreshKind = "movie" | "series";
type Disposition = "queued" | "reused" | "skipped" | "failed";

export interface TitleRefreshResult {
  metadata: Disposition;
  /** series only: the episode list from TMDB */
  episodes: Disposition;
  /** files whose media facts are read again from disk */
  filesQueued: number;
}

/** Cap on files re-read in one refresh; a larger title is covered by the periodic analysis sweep. */
const MAX_SCAN_FILES = 500;

/** Present files of one movie or series, from every edition/episode and representation mapping. */
export async function titleFilePaths(db: Db, kind: TitleRefreshKind, identityId: string): Promise<string[]> {
  const mappings =
    kind === "movie"
      ? sql`(
          select f.file_asset_id from movie_editions e join movie_edition_files f on f.edition_id = e.id
            where e.movie_identity_id = ${identityId}
          union select f.file_asset_id from movie_editions e join movie_representations r on r.edition_id = e.id
            join movie_representation_files f on f.representation_id = r.id where e.movie_identity_id = ${identityId}
        )`
      : sql`(
          select f.file_asset_id from episodes e join episode_file_mappings f on f.episode_identity_id = e.identity_id
            where e.series_identity_id = ${identityId}
          union select f.file_asset_id from episodes e join episode_representations r on r.episode_identity_id = e.identity_id
            join episode_representation_files f on f.representation_id = r.id where e.series_identity_id = ${identityId}
        )`;
  const rows = await sql<{ path: string }>`select fa.path from ${mappings} m join file_assets fa on fa.id = m.file_asset_id
    where fa.missing_since is null order by fa.path limit ${MAX_SCAN_FILES}`.execute(db);
  return rows.rows.map((row) => row.path);
}

/**
 * "Refresh & Scan" for one movie or series: fetch its metadata again (and, for a series, its
 * episode list), and read its present files' media facts again from disk. Every step is an existing
 * background job; a job already queued or running for the title is reused, not duplicated.
 */
export async function refreshTitle(
  db: Db,
  runtime: Pick<Runtime, "engine" | "mutationGuard">,
  kind: TitleRefreshKind,
  identityId: string,
  scope: { adult: boolean },
  correlationId: string
): Promise<TitleRefreshResult> {
  const title =
    kind === "movie"
      ? await db.selectFrom("movies").select(["identity_id", "title", "year"]).where("identity_id", "=", identityId).executeTakeFirst()
      : await db.selectFrom("series").select(["identity_id", "title", "year"]).where("identity_id", "=", identityId).executeTakeFirst();
  // A title the public lists hide (it owns a present private file) is not found here either.
  const hidden = !scope.adult && (await hiddenVideoTitles(db, kind, [identityId])).has(identityId);
  if (!title || hidden) throw new AppError(ErrorCode.NOT_FOUND, kind === "movie" ? "Movie not found" : "Series not found", 404);
  const decision = await runtime.mutationGuard.authorize(`library.${kind}.refresh`, "mutate");
  if (!decision.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, decision.reason, 503);

  // The same governed enrichment job the library add and backfill use, keyed per title.
  const metadata: Disposition = await runtime.engine
    .enqueueWithOutcome(
      "library.enrich",
      { identityId, kind, title: title.title, year: title.year },
      {
        idempotencyKey: `library-enrich:${identityId}`,
        correlationId,
        resourceRef: `${kind}:${identityId}`,
        workload: "enrichment",
        maxAttempts: 5,
      }
    )
    .then((registration) => registration.disposition)
    .catch(() => "failed" as const);
  let episodes: Disposition = "skipped";
  if (kind === "series") {
    const alias = await db
      .selectFrom("external_aliases")
      .select("value")
      .where("identity_id", "=", identityId)
      .where("provider", "=", "tmdb")
      .where("namespace", "=", "series")
      .executeTakeFirst();
    if (alias)
      episodes = await runtime.engine
        .enqueueWithOutcome(
          "series.sync-episodes",
          { seriesId: identityId, tmdbId: alias.value },
          {
            idempotencyKey: `series.sync-episodes:${identityId}`,
            correlationId,
            resourceRef: `series:${identityId}`,
            workload: "enrichment",
            maxAttempts: 5,
          }
        )
        .then((registration) => registration.disposition)
        .catch(() => "failed" as const);
  }
  const paths = await titleFilePaths(db, kind, identityId);
  if (paths.length > 0)
    await runtime.engine.enqueue("media.analyze", { paths }, {
      correlationId,
      resourceRef: `${kind}:${identityId}`,
      idempotencyKey: `title-refresh-analyze:${kind}:${identityId}`,
    });
  return { metadata, episodes, filesQueued: paths.length };
}

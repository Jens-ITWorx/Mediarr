import { localMovieExtras } from "../services/localMovieExtras.js";
import { readSeriesNetworkLogo } from "../services/seriesNetworkLogo.js";
import { anchoredOffset } from "../services/listAnchor.js";
import {
  AppError,
  ErrorCode,
  reapplySeriesMonitorModeSchema,
  seriesSpecialsMonitoringSchema,
  storedSeriesMonitorModeSchema,
} from "@mediarr/contracts";
import { videoUpgradeCandidatesQuerySchema, videoUpgradeCandidatesPageSchema } from "@mediarr/contracts";
import { readVideoUpgradeCandidates } from "../services/videoUpgradeCandidates.js";
import { projectVideoLibraryCards } from "../services/videoLibraryCards.js";
import { readVideoLibraryJumpIndex, resolveVideoLibraryJump } from "../services/videoLibraryJump.js";
import { hiddenVideoTitles, videoLibraryFilterPredicate, videoLibraryVisibilityPredicate, readVideoLibraryFacet, readVideoLibraryFacets, withVideoLibraryRead, type VideoLibraryFacetFamily } from "../services/videoLibraryFilters.js";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  getAddFolderEvidenceQuerySchema,
  postMoviesBodySchema,
  requestSchema_2a3c27514a,
  requestSchema_2add62fb0b,
  getRelationsQuerySchema,
  postMoviesBodySchema_31d4,
  postSeriesByIdMonitoringApplyQuerySchema,
  patchSeriesByIdSeasonsBySeasonParamsSchema,
  requestSchema_522cdbcd94,
  postSeriesBodySchema_cd70,
  patchSeriesByIdEpisodesByEpisodeIdParamsSchema,
  requestSchema_7fc1021668,
  postSeriesBodySchema_e7c0,
  requestSchema_98d9c4f2cd,
  requestSchema_9e6f9e229d,
  postMoviesBodySchema_e4a2,
  getExplainQuerySchema,
  requestSchema_c04fa05173,
  getRelationsCandidatesQuerySchema,
  getLibrarySearchQuerySchema,
  getSeriesSeasonPreviewParamsSchema,
  postSeriesBodySchema,
  getSeriesByIdParamsSchema,
  postMoviesBodySchema_3760,
  requestSchema_e5e352c442,
  deleteRelationsByIdParamsSchema,
  requestSchema_ef32df5004,
  postSeriesBodySchema_d6ed,
  requestSchema_f727b5bc95,
} from "@mediarr/contracts/requests/library";
import type { Database, Db, ExpressionBuilder, MovieMinimumAvailability } from "@mediarr/database";
import { isPostgresDb, nowIso, sql } from "@mediarr/database";
import {
  IdentityRepository,
  loadMovieAvailability,
  MetadataRepository,
  MOVIE_MINIMUM_AVAILABILITIES,
  MovieRepository,
  SeriesRepository,
  withRepresentationWrite,
  setNativeEpisodeMonitoring,
  setNativeSeriesMonitoring,
} from "@mediarr/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { createHash } from "node:crypto";
import path from "node:path";
import { realpath } from "node:fs/promises";
import { EffectDeniedError } from "../effects/broker.js";
import {
  authorizeAction,
  isRoleAuthorized,
  requireAdmin,
  WAVE1_ROUTE_AUTHORIZATION,
} from "../plugins/auth.js";
import { addMovieInTransaction } from "../services/movieAdd.js";
import { assertFileVisible, assertRefVisible, privacyScope } from "../services/adultScope.js";
import { franchiseFor } from "../services/franchise.js";
import {
  CALENDAR_DOMAINS,
  CALENDAR_STATUSES,
  CalendarService,
  calendarPosterRef,
  parseList,
  renderIcs,
} from "../services/calendar.js";
import { setTags } from "../services/compat.js";
import { confirmCorruptionRepair, reviewCorruptionRepair } from "../services/corruptionRepair.js";
import {
  clearFileCustomFormats,
  readFileCustomFormats,
  setFileCustomFormats,
} from "../services/fileCustomFormatOverride.js";
import {
  clearFileLanguages,
  readFileLanguages,
  setFileLanguages,
} from "../services/fileLanguageOverride.js";
import {
  clearFileQuality,
  readFileQuality,
  setFileQuality,
} from "../services/fileQualityOverride.js";
import {
  clearFileReleaseGroup,
  readFileReleaseGroup,
  setFileReleaseGroup,
} from "../services/fileReleaseGroupOverride.js";
import {
  addLibraryTagsFields,
  hasReviewedAddTags,
  validateReviewedAddTags,
  type AddLibraryTagsSelection,
} from "../services/library-tags.js";
import { confirmLibraryDeletion, reviewLibraryDeletion } from "../services/libraryDeletion.js";
import {
  createRelation,
  deleteRelation,
  listRelations,
  searchRelationCandidates,
  suggestRelations,
} from "../services/mediaRelations.js";
import {
  hasReviewedRepresentationSelection,
  representationSelectionFields,
  validateReviewedRepresentationSelection,
  type RepresentationSelection,
} from "../services/representationSelection.js";
import { explainResource } from "../services/resourceExplanation.js";
import type { Runtime, SeriesMonitorMode } from "../services/runtime.js";
import {
  episodeDesiredState,
  seriesCompletePredicate,
  seriesDesiredCounts,
  seriesHasDesiredPredicate,
  seriesMissingPredicate,
} from "../services/seriesDesiredState.js";
import { parseExternalTitleRef } from "@mediarr/metadata";
import { seriesDiskSizes } from "../services/seriesDiskSizes.js";
import { fileOwnershipSummaries } from "../services/fileOwnershipSummary.js";
import { movieEditionMonitoring } from "../services/movieEditionMonitoring.js";
import { librarySearchStates } from "../services/librarySearchState.js";
import { movieCollectionMemberships } from "../services/movieCollectionMembership.js";
import { inspectAddFolder } from "../services/add-folder-evidence.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { audioLanguageClaimForAsset } from "../services/videoAudioLanguageClaim.js";
import {
  qualityBucketPredicate,
  type QualityBucket,
} from "../services/qualityBuckets.js";
import { endedSeriesIds } from "../services/seriesEnded.js";
import { episodeActiveTransfers } from "../services/activeTransfers.js";
import { heldAcquisitionsFor } from "../services/acquisitionHolds.js";
import {
  applyMonitoringReapply,
  applySeasonPass,
  reviewMonitoringReapply,
  reviewSeasonPass,
  type ReapplyMode,
  type SpecialsMonitoring,
} from "../services/seriesMonitoringReapply.js";
import {
  parseSeriesSearchRequest,
  registerSeriesSearchIntent,
  seriesSearchRequestColumns,
} from "../services/seriesSearch.js";
import { issueToken, validateToken } from "../services/tokens.js";
import {
  lastPlayedAt,
  movieWatchPredicate,
  movieWatchStates,
  playedEpisodeIds,
  seriesWatchFields,
  seriesWatchCountColumns,
  seriesWatchPredicate,
  seriesWatchStates,
} from "../services/watchState.js";
import { posterUrlsForRefs, searchArtworkUrl, selectedArtworkUrls } from "./artwork.js";
import { registerSeriesSearchRoutes } from "./seriesSearch.js";
import { cachedListSummary } from "../services/listSummaryCache.js";

/** Above this many matching series the state filter stays a predicate (SQLite binds at most 32,766 values). */
const SERIES_STATE_ID_LIMIT = 20_000;
/** List query parameters that only position or order a page; the first-page summary ignores them. */
const LIST_PAGE_PARAMS = new Set(["offset", "limit", "afterId", "sort", "order", "jumpLetter", "jumpDecade", "includeJumpIndex"]);

// Aggregate FileAssets, not link rows: editions, representations and multi-episode
// mappings can reference the same asset. Any unknown present size makes the total unknown.
const totalPresentBytes = sql<number | null>`case
  when count(case when f.size_bytes is null or f.size_bytes < 0 then 1 end) > 0 then null
  else coalesce(sum(f.size_bytes), 0)
end`;

const movieSizeBytes = sql<number | null>`(
  select ${totalPresentBytes} from file_assets f
  where f.missing_since is null and f.id in (
    select mf.file_asset_id from movie_editions e
    join movie_edition_files mf on mf.edition_id = e.id
    where e.movie_identity_id = movies.identity_id
    union
    select rf.file_asset_id from movie_editions e
    join movie_representations r on r.edition_id = e.id
    join movie_representation_files rf on rf.representation_id = r.id
    where e.movie_identity_id = movies.identity_id
  )
)`;

/**
 * FS003: a file's quality as one sortable number — resolution first (2160 > 1080 > 720 > other),
 * then source (remux > bluray > web > hdtv > dvd). Unknown quality ranks below every known one.
 */
const fileQualityRank = sql<number>`(case
  when lower(f.import_quality) like '%2160%' or lower(f.import_quality) like '%4k%' or lower(f.import_quality) like '%uhd%' then 40
  when lower(f.import_quality) like '%1080%' then 30
  when lower(f.import_quality) like '%720%' then 20
  when f.import_quality is not null then 10
  else 0 end
  + case
  when lower(f.import_quality) like '%remux%' then 5
  when lower(f.import_quality) like '%bluray%' or lower(f.import_quality) like '%blu-ray%' then 4
  when lower(f.import_quality) like '%web%' then 3
  when lower(f.import_quality) like '%hdtv%' then 2
  when lower(f.import_quality) like '%dvd%' then 1
  else 0 end)`;

const movieFileIds = sql`(
    select mf.file_asset_id from movie_editions e
    join movie_edition_files mf on mf.edition_id = e.id
    where e.movie_identity_id = movies.identity_id
  )`;
const movieQualityRank = sql<number | null>`(select max(${fileQualityRank}) from file_assets f where f.missing_since is null and f.import_quality is not null and f.id in ${movieFileIds})`;
const movieImportedAt = sql<string | null>`(select max(f.discovered_at) from file_assets f where f.missing_since is null and f.id in ${movieFileIds})`;
const seriesFileIds = sql`(
    select ef.file_asset_id from episodes e
    join episode_file_mappings ef on ef.episode_identity_id = e.identity_id
    where e.series_identity_id = series.identity_id
  )`;
const seriesQualityRank = sql<number | null>`(select max(${fileQualityRank}) from file_assets f where f.missing_since is null and f.import_quality is not null and f.id in ${seriesFileIds})`;
const seriesImportedAt = sql<string | null>`(select max(f.discovered_at) from file_assets f where f.missing_since is null and f.id in ${seriesFileIds})`;

const seriesSizeBytes = sql<number | null>`(
  select ${totalPresentBytes} from file_assets f
  where f.missing_since is null and f.id in (
    select ef.file_asset_id from episodes e
    join episode_file_mappings ef on ef.episode_identity_id = e.identity_id
    where e.series_identity_id = series.identity_id
    union
    select rf.file_asset_id from episodes e
    join episode_representations r on r.episode_identity_id = e.identity_id
    join episode_representation_files rf on rf.representation_id = r.id
    where e.series_identity_id = series.identity_id
  )
)`;

/** FS016: a summed byte total as a safe integer, or null when the database could not give one. */
async function filteredBytes(query: { executeTakeFirst: () => Promise<{ bytes: number | null } | undefined>;
}): Promise<number | null> {
  const value = Number((await query.executeTakeFirst())?.bytes ?? 0);
  return Number.isSafeInteger(Math.round(value)) && value >= 0 ? Math.round(value) : null;
}

/** The configured root folder that holds a file (longest matching prefix), or null. */
export function containingRoot(filePath: string | null, roots: readonly string[]): string | null {
  if (!filePath) return null;
  const norm = (p: string) => { const slash=p.replace(/\\/g,"/"); return slash==="/"?"/":slash.replace(/\/+$/, ""); };
  const file = norm(filePath);
  let best: string | null = null;
  for (const root of roots) {
    const r = norm(root);
    if (r && (file === r || file.startsWith(r==="/"?"/":`${r}/`)) && (!best || r.length > norm(best).length))
      best = root;
  }
  return best;
}

/** FS001: the wanted-without-file movies that have not reached their minimum availability yet. */
/** FS008: the enriched runtime (whole minutes) of the titles on one page, in one bounded read. */
export async function pageRuntimes(db: Db, ids: readonly string[]): Promise<Map<string, number>> {
  const runtimes = new Map<string, number>();
  if (ids.length === 0) return runtimes;
  const rows = await db
    .selectFrom("metadata_fields")
    .select(["identity_id", "value"])
    .where("field", "=", "runtime")
    .where("identity_id", "in", [...ids])
    .execute();
  for (const row of rows) {
    let value: unknown = null;
    try {
      value = JSON.parse(row.value);
    } catch {
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value) && value > 0) runtimes.set(row.identity_id, Math.round(value));
  }
  return runtimes;
}

async function notYetAvailableMovieIds(db: Db, candidateIds: readonly string[]): Promise<string[]> {
  if (candidateIds.length === 0) return [];
  const availability = await loadMovieAvailability(db, candidateIds);
  return candidateIds.filter((id) => availability.get(id)?.available === false);
}

export const addSeriesBodySchema = z
  .object({
    title: postMoviesBodySchema,
    year: postMoviesBodySchema_31d4,
    monitored: postMoviesBodySchema_e4a2,
    tmdbId: postMoviesBodySchema_3760,
    /** which episodes to monitor once the structure is known (master TODO 083) */
    monitorMode: storedSeriesMonitorModeSchema.default("all"),
    /** Sonarr "Monitor Specials": season 0 is unmonitored unless asked (ledger #269 G4) */
    monitorSpecials: postSeriesBodySchema,
    seasonNumbers: z.array(z.number().int().min(0).max(999)).max(100).optional(),
    /** standard | daily | anime (master TODO 078) — stored on the series' monitor policy */
    seriesType: postSeriesBodySchema_cd70,
    searchRequestId: postSeriesBodySchema_e7c0,
    ...representationSelectionFields,
    ...addLibraryTagsFields,
    episodes: postSeriesBodySchema_d6ed,
  })
  .refine(hasReviewedRepresentationSelection, {
    message: "Review the current representation setup before adding",
    path: ["expectedRepresentationProfileUpdatedAt"],
  })
  .refine(hasReviewedAddTags, {
    message: "Review the current tag catalog before adding",
    path: ["expectedTagCatalogRevision"],
  })
  // A new series has no files yet: "existing" would monitor nothing (ledger #269 G4).
  .refine((body) => body.monitorMode !== "existing", {
    message:
      "Existing episodes cannot be chosen when adding: no files are bound yet. Add the series, import its files, then use Reapply monitoring with Existing episodes",
    path: ["monitorMode"],
  })
  .refine(
    (body) =>
      body.seasonNumbers === undefined ||
      new Set(body.seasonNumbers).size === body.seasonNumbers.length,
    {
      message: "Selected seasons must be unique",
      path: ["seasonNumbers"],
    }
  );

/** Schedule one durable, de-duplicated metadata enrichment (artwork + overview) for an item. */
export async function enqueueLibraryEnrichment(
  runtime: Runtime | undefined,
  identityId: string,
  kind: "movie" | "series",
  title: string,
  year: number | null
): Promise<"queued" | "reused" | "skipped" | "failed"> {
  if (!runtime) return "skipped";
  try {
    const registration = await runtime.engine.enqueueWithOutcome(
      "library.enrich",
      { identityId, kind, title, year },
      {
        idempotencyKey: `library-enrich:${identityId}`,
        resourceRef: `${kind}:${identityId}`,
        workload: "enrichment",
        maxAttempts: 5,
      }
    );
    return registration.disposition;
  } catch {
    // Enrichment is best-effort presentation, never a precondition for adding an item. A failed
    // enqueue must not fail the create; the backfill sweep can pick it up later.
    return "failed";
  }
}

/**
 * The one Add Series path (POST /series). Library import reuses it so a series taken over from a
 * folder on disk is created by the same reviewed, configuration-fenced transaction.
 */
export async function addSeriesToLibrary(
  db: Db,
  runtime: Runtime | undefined,
  actor: { id: string },
  input: z.infer<typeof addSeriesBodySchema>,
  correlationId: string
) {
    const body = input as RepresentationSelection &
      AddLibraryTagsSelection & {
        title: string;
        year?: number;
        monitored: boolean;
        tmdbId?: string;
        monitorMode: SeriesMonitorMode;
        monitorSpecials: boolean;
        seasonNumbers?: number[];
        seriesType: "standard" | "daily" | "anime";
        searchRequestId?: string;
        episodes: {
          season: number;
          episode: number;
          title?: string;
          airDate?: string;
          absoluteNumber?: number;
        }[];
      };
    const searchDecision =
      body.searchRequestId && runtime
        ? await runtime.mutationGuard.authorize("series.search", "acquire")
        : null;
    let selectedSeasons: Set<number> | null = null;
    if (body.seasonNumbers !== undefined) {
      if (!body.tmdbId || !runtime || !(await runtime.tmdb.isConfigured()))
        throw new AppError(
          ErrorCode.CONFLICT,
          "Current season metadata is unavailable; retry the preview",
          409
        );
      const structure = await runtime.metadataGovernor.schedule("tmdb", "foreground", () =>
        runtime.tmdb.seriesStructure(body.tmdbId!)
      ).catch(() => {throw new AppError(ErrorCode.CONFLICT,"Current season metadata is unavailable; refresh the preview before adding",409);});
      const available = new Set(structure.seasons.map((season) => season.seasonNumber));
      if (
        structure.tmdbId !== body.tmdbId ||
        body.seasonNumbers.some((season) => !available.has(season))
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          "Selected seasons changed; refresh season metadata and review again",
          409
        );
      selectedSeasons = new Set(body.seasonNumbers);
    }
    const authorizeAdd = async (trx: Db) => {
      let query = trx
        .selectFrom("users")
        .select(["role", "disabled_at"])
        .where("id", "=", actor.id);
      if (isPostgresDb(trx)) query = query.forShare();
      const verify = async () => {
        const user = await query.executeTakeFirst();
        if (!user || user.role !== "admin" || user.disabled_at)
          throw new AppError(
            ErrorCode.FORBIDDEN,
            applicationMessage("apiMessage.administrator_access_is_required_2066937118"),
            403
          );
      };
      await verify();
      const allowed = runtime
        ? !!(await runtime.authorizeDatabaseMutation(trx, "library.series.add"))
        : (
            await trx
              .selectFrom("app_settings")
              .select("value")
              .where("key", "=", "runtime.denyAllSideEffects")
              .executeTakeFirst()
          )?.value !== "1";
      if (!allowed)
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.adding_series_is_disabled_in_f4ab437018"),
          503
        );
      await verify();
    };
    const registerSearch = async (trx: Db, id: string) => {
      if (!body.searchRequestId) return null;
      let admissionError = !searchDecision?.allowed
        ? (searchDecision?.reason ?? "Search runtime is unavailable")
        : undefined;
      if (runtime) {
        try {
          await runtime.seriesSearch.authorize(trx);
        } catch (error) {
          if (!(error instanceof EffectDeniedError)) throw error;
          admissionError = error.reason;
        }
      }
      return registerSeriesSearchIntent(trx, {
        id: body.searchRequestId,
        seriesIdentityId: id,
        tmdbId: body.tmdbId ?? null,
        correlationId: correlationId,
        ...(admissionError ? { admissionError } : {}),
      });
    };
    const added = await withRepresentationWrite(db, async (trx) => {
      await authorizeAdd(trx);
      const result = await (async () => {
        const transactionIdentities = new IdentityRepository(trx);
        if (body.searchRequestId) {
          const prior = await trx
            .selectFrom("series_search_requests")
            .select(seriesSearchRequestColumns(trx))
            .where("id", "=", body.searchRequestId)
            .executeTakeFirst();
          if (prior) {
            if (body.seasonNumbers !== undefined)
              throw new AppError(
                ErrorCode.CONFLICT,
                "This series already exists; season selection was not applied",
                409
              );
            const request = parseSeriesSearchRequest(prior);
            if (request.tmdb_id !== (body.tmdbId ?? null))
              throw new AppError(
                ErrorCode.CONFLICT,
                applicationMessage("apiMessage.search_request_belongs_to_another_6e8367b13c"),
                409
              );
            return { id: request.series_identity_id, existed: true, searchRequest: request };
          }
        }
        if (body.tmdbId) {
          const known = await transactionIdentities.findByExternalAlias(
            "tmdb",
            "series",
            body.tmdbId
          );
          if (known.length > 1)
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.this_provider_identity_maps_to_5bf355b413"),
              409
            );
          if (known[0]) {
            if (body.seasonNumbers !== undefined)
              throw new AppError(
                ErrorCode.CONFLICT,
                "This series already exists; season selection was not applied",
                409
              );
            const current = await trx
              .selectFrom("series")
              .select("identity_id")
              .where("identity_id", "=", known[0])
              .executeTakeFirst();
            if (!current)
              throw new AppError(
                ErrorCode.CONFLICT,
                applicationMessage("apiMessage.the_provider_alias_does_not_f8126c8c84"),
                409
              );
            return {
              id: current.identity_id,
              existed: true,
              searchRequest: await registerSearch(trx, current.identity_id),
            };
          }
        }
        await validateReviewedRepresentationSelection(trx, "series", body);
        await validateReviewedAddTags(trx, body);
        const transactionSeries = new SeriesRepository(trx);
        const id = await transactionSeries.create({
          title: body.title,
          ...(body.year !== undefined ? { year: body.year } : {}),
          monitored: body.monitored,
          representationProfileId: body.representationProfileId ?? null,
        });
        await trx
          .updateTable("series")
          .set({
            monitor_policy: JSON.stringify({
              seriesType: body.seriesType,
              monitorMode: body.monitorMode,
              ...(body.seasonNumbers !== undefined ? { seasonNumbers: body.seasonNumbers } : {}),
              ...(body.monitorSpecials ? { monitorSpecials: true } : {}),
            }),
          })
          .where("identity_id", "=", id)
          .execute();
        if (body.tmdbId)
          await transactionIdentities.setExternalAlias(id, {
            provider: "tmdb",
            namespace: "series",
            value: body.tmdbId,
          });
        const seasons = new Set(body.episodes.map((e) => e.season));
        for (const season of seasons) await transactionSeries.addSeason(id, season);
        for (const e of body.episodes) {
          await transactionSeries.addEpisode(id, {
            seasonNumber: e.season,
            episodeNumber: e.episode,
            ...(e.title !== undefined ? { title: e.title } : {}),
            ...(e.airDate !== undefined ? { airDate: e.airDate } : {}),
            ...(e.absoluteNumber !== undefined ? { absoluteNumber: e.absoluteNumber } : {}),
          });
        }
        if (body.tagIds !== undefined) await setTags(trx, `series:${id}`, body.tagIds);
        return { id, existed: false, searchRequest: await registerSearch(trx, id) };
      })();
      await authorizeAdd(trx);
      if (
        result.searchRequest &&
        ["pending", "syncing", "ready", "searching"].includes(result.searchRequest.status) &&
        runtime
      ) {
        try {
          await runtime.seriesSearch.authorize(trx);
        } catch (error) {
          if (!(error instanceof EffectDeniedError)) throw error;
          const held = await trx
            .updateTable("series_search_requests")
            .set({ status: "failed", error: error.reason, updated_at: nowIso() })
            .where("id", "=", result.searchRequest.id)
            .where("series_identity_id", "=", result.id)
            .returning(seriesSearchRequestColumns(trx))
            .executeTakeFirstOrThrow();
          result.searchRequest = parseSeriesSearchRequest(held);
        }
      }
      await authorizeAdd(trx);
      return result;
    });
    const { id } = added;
    const seriesSearch = added.searchRequest
      ? {
          status:
            added.searchRequest.status === "failed"
              ? ("failed" as const)
              : ("scheduled" as const),
          requestId: added.searchRequest.id,
          state: added.searchRequest.status,
          ...(added.searchRequest.error ? { reason: added.searchRequest.error } : {}),
        }
      : body.searchRequestId
        ? {
            status: runtime ? ("denied" as const) : ("failed" as const),
            reason: searchDecision?.reason ?? "Search runtime is unavailable",
          }
        : undefined;
    if (
      added.searchRequest &&
      ["pending", "syncing", "ready", "searching"].includes(added.searchRequest.status) &&
      runtime
    ) {
      try {
        await runtime.engine.enqueue("series.search-recover", null, {
          idempotencyKey: `series-search-recover:${added.searchRequest.id}`,
          resourceRef: `series:${id}`,
          correlationId: correlationId,
        });
      } catch {
        // Add and intent are durable; the existing scheduled recovery retries job admission.
      }
    }
    if (added.existed) {
      if (body.seasonNumbers !== undefined)
        throw new AppError(
          ErrorCode.CONFLICT,
          "This series already exists; season selection was not applied",
          409
        );
      return { statusCode: 200 as const, payload: {
        id,
        resourceRef: `series:${id}`,
        existed: true,
        ...(seriesSearch ? { seriesSearch } : {}),
        ...(body.tagIds !== undefined ? { tagsApplied: false } : {}),
      } };
    }
    let episodeSyncStatus: "queued" | "reused" | "skipped" | "failed" = "skipped";
    if (
      body.tmdbId &&
      runtime &&
      (!added.searchRequest || added.searchRequest.status === "failed")
    ) {
      try {
        const registration = await runtime.engine.enqueueWithOutcome(
          "series.sync-episodes",
          {
            seriesId: id,
            tmdbId: body.tmdbId,
            monitorMode: body.monitorMode,
            ...(selectedSeasons ? { seasonNumbers: [...selectedSeasons] } : {}),
            ...(body.monitorSpecials ? { monitorSpecials: true } : {}),
          },
          {
            idempotencyKey: `series.sync-episodes:${id}`,
            correlationId: correlationId,
            resourceRef: `series:${id}`,
            workload: "enrichment",
            maxAttempts: 5,
          }
        );
        episodeSyncStatus = registration.disposition;
      } catch {
        // The item is already committed. Report failed admission honestly; the existing bounded
        // series.refresh-sweep can recover missing sync jobs without re-adding or overwriting it.
        episodeSyncStatus = "failed";
      }
    }
    const enrichmentStatus = await enqueueLibraryEnrichment(runtime, id, "series", body.title, body.year ?? null);
    return { statusCode: 201 as const, payload: {
      id,
      resourceRef: `series:${id}`,
      existed: false,
      ...(seriesSearch ? { seriesSearch } : {}),
      episodeSync: episodeSyncStatus === "queued" || episodeSyncStatus === "reused",
      episodeSyncStatus,
      enrichmentStatus,
      ...(body.tagIds !== undefined ? { tagsApplied: true } : {}),
    } };
}

/**
 * Minimal library management API (M08): add/list monitored movies & series with episodes.
 * Metadata-provider-driven add flows arrive in M09; this surface powers automation + calendar
 * now and is what the Seerr gateway (M13) fulfils against.
 */
export function registerLibraryRoutes(app: FastifyInstance, db: Db, runtime?: Runtime): void {
  /** Identifies this registration's database for the list-summary cache (handlers see a transaction). */
  const registeredDb: object = db;
  registerSeriesSearchRoutes(app, db, runtime);
  const metadata = new MetadataRepository(db);

  /** FS052: read-only evidence for the operator's proposed stored Add intent and declared root. */
  app.get(
    "/library/add-folder-evidence",
    { schema: { querystring: getAddFolderEvidenceQuerySchema, tags: ["library"] } },
    async (req) => {
      requireAdmin(req);
      const q = req.query as z.infer<typeof getAddFolderEvidenceQuerySchema>;
      const before = await currentVideoComparisonScope(req, db);
      const assertFresh = async () => {
        if ((await currentVideoComparisonScope(req, db)).key !== before.key)
          throw new AppError(ErrorCode.FORBIDDEN, "Add folder evidence scope changed", 403);
      };
      const root = await db
        .selectFrom("root_folders")
        .selectAll()
        .where("id", "=", q.rootFolderId)
        .executeTakeFirst();
      let representation: string | null = null;
      if (!root || root.domain !== q.domain) {
        await assertFresh();
        return { state: "unknown" as const, reason: "stale_selection" as const };
      }
      if (q.representationProfileId) {
        const profile = await db
          .selectFrom("representation_profiles")
          .select(["domain", "slots"])
          .where("id", "=", q.representationProfileId)
          .executeTakeFirst();
        if (!profile || profile.domain !== q.domain) {
          await assertFresh();
          return { state: "unknown" as const, reason: "stale_selection" as const };
        }
        try {
          const slots = JSON.parse(profile.slots) as unknown;
          if (!Array.isArray(slots) || slots.length > 100) throw new Error("invalid slots");
          const matching = slots.filter(
            (slot): slot is { rootFolderId: string; label: string } =>
              !!slot &&
              typeof slot === "object" &&
              typeof (slot as { rootFolderId?: unknown }).rootFolderId === "string" &&
              typeof (slot as { label?: unknown }).label === "string" &&
              (slot as { rootFolderId: string }).rootFolderId === root.id
          );
          if (
            matching.length !== 1 ||
            !matching[0]!.label.trim() ||
            matching[0]!.label.length > 200
          ) {
            await assertFresh();
            return { state: "unknown" as const, reason: "stale_selection" as const };
          }
          representation = matching[0]!.label;
        } catch {
          await assertFresh();
          return { state: "unknown" as const, reason: "stale_selection" as const };
        }
      }
      const relativeFolder = runtime?.orchestrator.previewLibraryFolder({
        domain: q.domain,
        title: q.title,
        year: q.year ?? null,
        tmdbId: q.tmdbId ?? null,
        representation,
      });
      if (!relativeFolder) {
        await assertFresh();
        return { state: "unknown" as const, reason: "unknown_template" as const };
      }
      const fileEvidence = await inspectAddFolder(root.path, relativeFolder);
      await assertFresh();
      if (fileEvidence.state === "unknown" || fileEvidence.state === "missing") return fileEvidence;
      const registeredRoots =
        runtime?.workbench
          .roots()
          .filter((candidate) => candidate.kind === "library" && candidate.domain === q.domain) ??
        [];
      let registered = false;
      let readOnlyRegistered = false;
      let workbenchRootId: string | null = null;
      let workbenchRelativeFolder: string | null = null;
      try {
        const targetReal = await realpath(path.resolve(root.path, relativeFolder));
        const matches = await Promise.all(
          registeredRoots.map(async (candidate) => {
            try {
              const candidateReal = await realpath(candidate.path);
              const relative = path.relative(candidateReal, targetReal);
              return relative !== ".." &&
                !relative.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relative)
                ? { candidate, relative }
                : null;
            } catch {
              return null;
            }
          })
        );
        const matched = matches
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
          .sort((a, b) => a.relative.length - b.relative.length)[0];
        workbenchRootId = matched?.candidate.id ?? null;
        workbenchRelativeFolder =
          matched?.relative.split(path.sep).join("/") || (matched ? "." : null);
        registered = matched?.candidate.writable === true;
        readOnlyRegistered = matched !== undefined && !matched.candidate.writable;
      } catch {
        /* Unavailable declared roots cannot receive a Workbench handoff. */
      }
      const intentFingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            q.domain,
            q.tmdbId ?? null,
            q.title,
            q.year ?? null,
            q.rootFolderId,
            q.representationProfileId ?? null,
            relativeFolder,
          ])
        )
        .digest("hex");
      return {
        state: "known" as const,
        domain: q.domain,
        tmdbId: q.tmdbId ?? null,
        title: q.title,
        year: q.year ?? null,
        rootFolderId: q.rootFolderId,
        relativeFolder,
        intentFingerprint,
        fileEvidence,
        workbenchHandoff: {
          eligible: registered,
          reason: registered
            ? ("registered_library_root" as const)
            : readOnlyRegistered
              ? ("read_only_root" as const)
              : ("unregistered_root" as const),
          rootId: workbenchRootId,
          relativeFolder: workbenchRelativeFolder,
        },
      };
    }
  );

  /** Schedule one durable, de-duplicated metadata enrichment (artwork + overview) for an item. */
  function enqueueEnrichment(
    identityId: string,
    kind: "movie" | "series",
    title: string,
    year: number | null
  ): Promise<"queued" | "reused" | "skipped" | "failed"> {
    return enqueueLibraryEnrichment(runtime, identityId, kind, title, year);
  }

  /**
   * ST066: the import lists that brought this title in (lists whose items resolved to it). Shown to
   * administrators only — list names are configuration.
   */
  async function listOrigins(identityId: string): Promise<{ id: string; name: string }[]> {
    const rows = await db
      .selectFrom("list_items")
      .innerJoin("list_sources", "list_sources.id", "list_items.source_id")
      .select(["list_sources.id as id", "list_sources.name as name"])
      .where("list_items.resolved_identity_id", "=", identityId)
      .distinct()
      .orderBy("list_sources.name")
      .limit(10)
      .execute();
    return rows.map((row) => ({ id: row.id, name: row.name }));
  }

  /** Read the presentation fields (artwork proxy paths + overview) enrichment stored for one item. */
  async function presentation(identityId: string, admin = false): Promise<{
    posterUrl: string | null;
    backdropUrl: string | null;
    overview: string | null;
    /** What a viewer looks for first. Each value is null when enrichment did not provide it. */
    facts: {
      genres: string[];
      runtimeMinutes: number | null;
      tagline: string | null;
      providerStatus: string | null;
      /** FS104: the broadcaster (series) */
      network: string | null;
      networkLogoUrl?: string | null;
      /** VI034: the original-language title when it differs from the title */
      originalTitle: string | null;
      /** ST066: the import lists it came from (administrators only) */
      lists?: { id: string; name: string }[];
    };
    overviewNl: string | null;
  }> {
    const [
      poster,
      backdrop,
      overview,
      overviewNl,
      selectedPosters,
      selectedBackdrops,
      genres,
      runtime,
      tagline,
      status,
      network,
      originalTitle,
    ] = await Promise.all([
      metadata.getField<string>(identityId, "poster"),
      metadata.getField<string>(identityId, "backdrop"),
      metadata.getField<string>(identityId, "overview"),
      metadata.getField<string>(identityId, "overviewNl"),
      selectedArtworkUrls(db, [identityId], "poster"),
      selectedArtworkUrls(db, [identityId], "backdrop"),
      metadata.getField<unknown>(identityId, "genres"),
      metadata.getField<unknown>(identityId, "runtime"),
      metadata.getField<unknown>(identityId, "tagline"),
      metadata.getField<unknown>(identityId, "status"),
      metadata.getField<unknown>(identityId, "network"),
      metadata.getField<unknown>(identityId, "originalTitle"),
    ]);
    const text = (value: unknown) =>
      typeof value === "string" && value.trim() ? value.trim() : null;
    return {
      posterUrl:
        selectedPosters.get(identityId) ?? (poster ? `/api/v1/artwork/poster/${identityId}` : null),
      backdropUrl:
        selectedBackdrops.get(identityId) ??
        (backdrop ? `/api/v1/artwork/backdrop/${identityId}` : null),
      overview: typeof overview?.value === "string" ? overview.value : null,
      facts: {
        genres: Array.isArray(genres?.value)
          ? genres.value.filter((g): g is string => typeof g === "string" && g.trim() !== "").slice(0, 3)
          : [],
        runtimeMinutes:
          typeof runtime?.value === "number" && Number.isFinite(runtime.value) && runtime.value > 0
            ? Math.round(runtime.value)
            : null,
        tagline: text(tagline?.value),
        providerStatus: text(status?.value),
        network: text(network?.value),
        ...(network ? { networkLogoUrl: (await readSeriesNetworkLogo(db, identityId))?.url ?? null } : {}),
        originalTitle: text(originalTitle?.value),
        ...(admin ? { lists: await listOrigins(identityId) } : {}),
      },
      // FS022 — TMDB's Dutch summary, when enrichment found one
      overviewNl: typeof overviewNl?.value === "string" ? overviewNl.value : null,
    };
  }

  const isAdminRequest = (req: { sessionUser: { role: Parameters<typeof isRoleAuthorized>[0] } | null }) =>
    req.sessionUser ? isRoleAuthorized(req.sessionUser.role, "ADMIN_CONFIGURATION") : false;
  const movies = new MovieRepository(db);
  const series = new SeriesRepository(db);
  const identities = new IdentityRepository(db);

  /**
   * Search-driven add (master TODO 076/077): candidates with artwork and disambiguation from TMDB,
   * paced by the provider governor. Without a TMDB credential the answer says so (configured:false)
   * instead of failing — the plain title add still works.
   */
  // FS034: featurettes, making-ofs and trailers in the movie's own folder, apart from the feature.
  // Read-only listing inside registered roots; nothing is registered, moved or deleted.
  app.get(
    "/library/movie/:id/local-extras",
    { schema: { params: getSeriesByIdParamsSchema, tags: ["library"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      // AU-B6: a movie the list hides (it owns a present private file) is not found here either
      const hidden =
        !(await privacyScope(req, db)).adult && (await hiddenVideoTitles(db, "movie", [id])).has(id);
      const aggregate = hidden ? null : await movies.get(id);
      if (!aggregate)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.movie_not_found_4732a35ccf", { apiValue0: `${id}` }),
          404
        );
      const files = aggregate.editions.flatMap((edition) =>
        edition.files.filter((file) => !file.missing_since).map((file) => file.path)
      );
      if (!runtime || files.length === 0) return { folders: 0, extras: [], truncated: false };
      return localMovieExtras(files, runtime.workbench.roots());
    }
  );

  app.get(
    "/library/search",
    {
      schema: {
        querystring: getLibrarySearchQuerySchema,
        tags: ["library"],
      },
    },
    async (req) => {
      const { domain, q, year } = req.query as {
        domain: "movie" | "series";
        q: string;
        year?: number;
      };
      if (!runtime) return { configured: false, provider: "tmdb", results: [] };
      if (!(await runtime.tmdb.isConfigured())) {
        return {
          configured: false,
          provider: "tmdb",
          results: [],
          hint: "Add a TMDB API key under Integrations → Metadata providers to search by title with artwork.",
        };
      }
      // FS054: a pasted IMDb/TMDB/TVDB link or id resolves straight to that one title
      const externalRef = parseExternalTitleRef(q);
      const hits = await runtime.metadataGovernor.schedule("tmdb", "foreground", () =>
        externalRef
          ? runtime.tmdb.lookupExternal(externalRef, domain)
          : domain === "movie"
            ? runtime.tmdb.searchMovies(q, year ?? null)
            : runtime.tmdb.searchSeries(q, year ?? null)
      );
      const results = [];
      for (const h of hits) {
        const known = await identities.findByExternalAlias("tmdb", domain, h.tmdbId);
        results.push({
          ...h,
          posterUrl: searchArtworkUrl(db, h.posterUrl),
          libraryId: known[0] ?? null,
        });
      }
      // FS055 / VI063: a hit already in the library says whether it is followed and what is on disk
      const states = await librarySearchStates(
        db,
        domain,
        results.flatMap((result) => (result.libraryId ? [result.libraryId] : []))
      );
      for (const result of results) {
        const state = result.libraryId ? states.get(result.libraryId) : undefined;
        if (state) Object.assign(result, { libraryState: state });
      }
      return {
        configured: true,
        provider: "tmdb",
        results,
        ...(externalRef ? { matchedBy: externalRef.provider } : {}),
      };
    }
  );

  app.get(
    "/library/series-season-preview/:tmdbId",
    {
      schema: { params: getSeriesSeasonPreviewParamsSchema, tags: ["library"] },
    },
    async (req) => {
      if (!runtime || !(await runtime.tmdb.isConfigured()))
        return { configured: false, seasons: [] };
      const { tmdbId } = req.params as { tmdbId: string };
      const structure = await runtime.metadataGovernor.schedule("tmdb", "foreground", () =>
        runtime.tmdb.seriesStructure(tmdbId)
      );
      return { configured: true, tmdbId: structure.tmdbId, seasons: structure.seasons };
    }
  );

  app.post(
    "/movies",
    {
      schema: {
        body: z
          .object({
            title: postMoviesBodySchema,
            year: postMoviesBodySchema_31d4,
            monitored: postMoviesBodySchema_e4a2,
            minimumAvailability: z.enum(MOVIE_MINIMUM_AVAILABILITIES).optional(),
            /** TMDB id from /library/search — recorded as an alias, never as the identity */
            tmdbId: postMoviesBodySchema_3760,
            ...representationSelectionFields,
            ...addLibraryTagsFields,
          })
          .refine(hasReviewedRepresentationSelection, {
            message: "Review the current representation setup before adding",
            path: ["expectedRepresentationProfileUpdatedAt"],
          })
          .refine(hasReviewedAddTags, {
            message: "Review the current tag catalog before adding",
            path: ["expectedTagCatalogRevision"],
          }),
        tags: ["library"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as RepresentationSelection &
        AddLibraryTagsSelection & {
          title: string;
          year?: number;
          monitored: boolean;
          minimumAvailability?: MovieMinimumAvailability;
          tmdbId?: string;
        };
      const added = await withRepresentationWrite(db, (trx) => addMovieInTransaction(trx, body));
      const { id } = added;
      if (added.existed) {
        reply.code(200);
        return {
          id,
          resourceRef: `movie:${id}`,
          existed: true,
          ...(body.tagIds !== undefined ? { tagsApplied: false } : {}),
        };
      }
      const enrichmentStatus = await enqueueEnrichment(id, "movie", body.title, body.year ?? null);
      reply.code(201);
      return {
        id,
        resourceRef: `movie:${id}`,
        existed: false,
        enrichmentStatus,
        ...(body.tagIds !== undefined ? { tagsApplied: true } : {}),
      };
    }
  );

  /**
   * P0D — server-side library listing contract shared by every domain stack. The page size default
   * is deliberately small (100) so a first paint never waits on a whole library, and the maximum is
   * bounded (500) so no client can ask for "everything" in one response. Search, filter and sort are
   * applied in SQL: the browser only ever sees pages of the already-narrowed set, and `filteredTotal`
   * tells it — and the operator — exactly how many items the current view holds versus `total`.
   */
  app.get("/library/upgrade-candidates",{schema:{querystring:videoUpgradeCandidatesQuerySchema,response:{200:videoUpgradeCandidatesPageSchema},tags:["library"]}},async (req,reply)=>{
    const controller=new AbortController(),abort=()=>controller.abort(new Error("Upgrade scan request aborted"));
    const disconnected=()=>{if(!reply.raw.writableEnded)abort();};
    req.raw.once("aborted",abort);reply.raw.once("close",disconnected);if(req.raw.aborted)abort();
    const query=videoUpgradeCandidatesQuerySchema.parse(req.query);
    try{return await readVideoUpgradeCandidates(db,{kind:query.kind,q:query.q,limit:query.limit,...(query.cursor!==undefined?{cursor:query.cursor}:{})},controller.signal);}
    finally{req.raw.off("aborted",abort);reply.raw.off("close",disconnected);}
  });
  const listQuerySchema = requestSchema_2add62fb0b;
  /** SN009: a title without poster/cover artwork from enrichment or a manual choice. */
  const noPosterArtwork = (table: "movies" | "series") =>
    sql<boolean>`not exists (select 1 from metadata_fields mf where mf.identity_id = ${sql.ref(`${table}.identity_id`)} and mf.field in ('poster', 'cover'))`;
  const MOVIE_STATE_FILTERS = ["monitored", "missing", "notyet", "available", "unmonitored", "unwatched", "watched"] as const;
  const SERIES_STATE_FILTERS = ["monitored", "missing", "available", "unmonitored", "unwatched", "partial", "watched"] as const;
  type ListQuery = z.infer<typeof listQuerySchema>;
  const likePattern = (q: string): string =>
    `%${q.toLowerCase().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  // D11: case-insensitive on BOTH dialects (Postgres LIKE is case sensitive) and an explicit ESCAPE
  // so `%`, `_` and `\` in the query match literally on SQLite as well (SQLite has no default escape).
  // FS023: a title also matches on its Dutch, original or alternative titles from enrichment
  const titleMatches = (q: string, table: "movies" | "series") =>
    sql<boolean>`(lower(${sql.ref(`${table}.sort_title`)}) like ${likePattern(q)} escape '\\' or exists (select 1 from metadata_fields mf where mf.identity_id = ${sql.ref(`${table}.identity_id`)} and mf.field in ('titleNl', 'originalTitle', 'alternateTitles') and length(mf.value) <= 8192 and lower(mf.value) like ${likePattern(q)} escape '\\'))`;

  app.get(
    "/movies",
    {
      schema: {
        querystring: listQuerySchema,
        tags: ["library"],
      },
    },
    async (req,reply) => withVideoLibraryRead(req,reply,db,(req.query as ListQuery).publicOnly,async (db,adult) => {
      const params=req.query as ListQuery;
      const { limit, q, filter, sort, order } = params;
      const requestedOffset=params.offset;
      // R15 — paginate at the DB, never in memory. Size sorting evaluates totals before paging;
      // presentation queries below remain bounded to the returned page's identities.
      // A movie "has a file" when its default edition links a present (not missing) file asset —
      // the same rule the page uses for the WANTED/AVAILABLE chip, applied in SQL for the filter.
      const hasFileExists = (eb: ExpressionBuilder<Database, "movies">) =>
        eb.exists(
          eb
            .selectFrom("movie_editions")
            .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
            .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
            .select("movie_editions.id")
            .whereRef("movie_editions.movie_identity_id", "=", "movies.identity_id")
            .where("file_assets.missing_since", "is", null)
        );
      let searched = db.selectFrom("movies");
      if (q) searched = searched.where(titleMatches(q, "movies"));
      const facetSearched=searched;
      searched=searched.where(videoLibraryFilterPredicate(db,"movie",params,adult));
      // FS001: Missing is the real gaps only; a monitored movie that has not reached its minimum
      // availability (a 2027 release) is "not yet out". Availability is evaluated in the domain
      // rule (dates + clock), so the not-yet set is resolved once and then narrows the SQL.
      let notYetCache: Promise<string[]> | null = null;
      const notYetMovieIds = () =>
        (notYetCache ??= (async () =>
          notYetAvailableMovieIds(
            db,
            (
              await db
                .selectFrom("movies")
                .select("identity_id")
                .where("monitored", "=", 1)
                .where((eb) => eb.not(hasFileExists(eb)))
                .execute()
            ).map((r) => r.identity_id)
          ))());
      const applyStateFilter = async (query: typeof searched, f: string): Promise<typeof searched> => {
        let next = query;
        if (f === "monitored") next = next.where("monitored", "=", 1);
        if (f === "unmonitored") next = next.where("monitored", "=", 0);
        if (f === "missing" || f === "notyet") {
          const notYetIds = await notYetMovieIds();
          next = next.where("monitored", "=", 1).where((eb) => eb.not(hasFileExists(eb)));
          if (f === "missing" && notYetIds.length > 0) next = next.where("identity_id", "not in", notYetIds);
          if (f === "notyet")
            next = notYetIds.length > 0 ? next.where("identity_id", "in", notYetIds) : next.where(sql<boolean>`1 = 0`);
        }
        if (f === "available") next = next.where((eb) => hasFileExists(eb));
        // SN009: titles without poster artwork (the Start quality card links here)
        if (f === "noartwork") next = next.where(noPosterArtwork("movies"));
        if (f === "unwatched" || f === "partial" || f === "watched")
          next = next.where(movieWatchPredicate(f));
        if (f.startsWith("quality-")) {
          const bucket = f.slice("quality-".length) as QualityBucket;
          next = next.where((eb) =>
            eb.exists(
              eb
                .selectFrom("movie_editions")
                .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
                .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
                .select("movie_editions.id")
                .whereRef("movie_editions.movie_identity_id", "=", "movies.identity_id")
                .where("file_assets.missing_since", "is", null)
                .where(qualityBucketPredicate(bucket))
            )
          );
        }
        return next;
      };
      const facetParents=async(family:VideoLibraryFacetFamily)=>sql<{identity_id:string;
            }>`${(await applyStateFilter(facetSearched,filter)).where(videoLibraryFilterPredicate(db,"movie",params,adult,family)).select("identity_id")}`;
      if(params.facetFamily)return readVideoLibraryFacet(db,"movie",params.facetFamily,await facetParents(params.facetFamily),params,adult);
      const facets=params.includeFacets&&requestedOffset===0?await readVideoLibraryFacets(db,"movie",facetParents,adult):undefined;
      const base = await applyStateFilter(searched, filter);
      const jumpKind=params.jumpLetter!==undefined?"letter":params.jumpDecade!==undefined?"decade":undefined;
      const indexKind=jumpKind??(sort==="year"?"decade":"letter");
      const wantsJumpMetadata=params.includeJumpIndex||jumpKind!==undefined;
      const jumpIndex=wantsJumpMetadata
        ? sort==="title"||sort==="year"
          ? await readVideoLibraryJumpIndex(db,sql`${base.select(["identity_id","sort_title","year"])}`,indexKind,sort,order)
          : {state:"unsupported" as const,sort,order}
        : undefined;
      const jump=jumpKind?resolveVideoLibraryJump(jumpIndex,jumpKind,jumpKind==="letter"?params.jumpLetter!:String(params.jumpDecade),limit):undefined;
      const offset=jump?.state==="positioned"?jump.offset:jump?0:requestedOffset;
      const sortColumn = sort === "year" ? "year" : sort === "added" ? "added_at" : "sort_title";
      const sized = base
        .select([
          "identity_id",
          "title",
          "year",
          "monitored",
          "sort_title",
          "added_at",
          "representation_profile_id",
        ])
        .select(movieSizeBytes.as("size_bytes"))
        .select(movieQualityRank.as("quality_rank"))
        .select(movieImportedAt.as("imported_at"));
      // FS016: the disk size of everything the current filter holds, with the first page only
      const filteredSizeBytes =
        offset === 0 && params.summary
          ? await filteredBytes(db.selectFrom(sized.as("sized_movies_total")).select(sql<number | null>`sum(size_bytes)`.as("bytes")))
          : undefined;
      let listing = db.selectFrom(sized.as("sized_movies")).selectAll();
      listing =
        sort === "size" || sort === "quality" || sort === "imported"
          ? (() => {
              const column = sort === "size" ? "size_bytes" : sort === "quality" ? "quality_rank" : "imported_at";
              // a title without that fact sorts after every title that has it, in both directions
              const ordered = listing.orderBy(sql`${sql.ref(column)} is null`, "asc").orderBy(column, order);
              // equal sizes keep the reviewed id tie-break; quality and import time fall back to the title
              return sort === "size" ? ordered : ordered.orderBy("sort_title");
            })()
          : listing.orderBy(sortColumn, order).orderBy("sort_title");
      // MA052: page on from the last card the browser holds, so imports never double or skip a card
      const pageOffset = jump
        ? offset
        : await anchoredOffset(offset, params.afterId, async (start, count) =>
            (await listing.clearSelect().select("identity_id").orderBy("identity_id").limit(count).offset(start).execute()).map(
              (row) => row.identity_id
            )
          );
      const page = await listing.orderBy("identity_id").limit(limit).offset(pageOffset).execute();
      const totalRow = await db
        .selectFrom("movies")
        .where(videoLibraryVisibilityPredicate("movie",adult))
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      const filteredRow = await base
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      const ids = page.map((m) => m.identity_id);
      const fileByIdentity = new Map<string, string>();
      const qualityByIdentity = new Map<string, string>();
      if (ids.length > 0) {
        const fileRows = await db
          .selectFrom("movie_editions")
          .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
          .innerJoin("file_assets", (join) =>
            join
              .onRef("file_assets.id", "=", "movie_edition_files.file_asset_id")
              .on("file_assets.missing_since", "is", null)
          )
          .select([
            "movie_editions.movie_identity_id as identity_id",
            "file_assets.path as path",
            "file_assets.import_quality as import_quality",
          ])
          .where("movie_editions.movie_identity_id", "in", ids)
          .orderBy("movie_editions.is_default", "desc")
          .execute();
        for (const f of fileRows) {
          if (!fileByIdentity.has(f.identity_id)) fileByIdentity.set(f.identity_id, f.path);
          if (f.import_quality && !qualityByIdentity.has(f.identity_id))
            qualityByIdentity.set(f.identity_id, f.import_quality);
        }
      }
      // FS014 — the table's Quality, Setup and Root folder columns, bounded to this page
      const profileIds = [
        ...new Set(page.map((m) => m.representation_profile_id).filter((v): v is string => !!v)),
      ];
      const [profileRows, defaultProfile, movieRoots] = await Promise.all([
        profileIds.length
          ? db
              .selectFrom("representation_profiles")
              .select(["id", "name"])
              .where("id", "in", profileIds)
              .execute()
          : Promise.resolve([]),
        db
          .selectFrom("representation_profiles")
          .select("name")
          .where("domain", "=", "movie")
          .where("is_default", "=", 1)
          .limit(2)
          .execute(),
        db.selectFrom("root_folders").select("path").where("domain", "=", "movie").execute(),
      ]);
      const profileNames = new Map(profileRows.map((p) => [p.id, p.name]));
      const fileless = page
        .filter((m) => m.monitored === 1 && !fileByIdentity.has(m.identity_id))
        .map((m) => m.identity_id);
      const [cards, watch, pageAvailability, runtimes] = await Promise.all([
        projectVideoLibraryCards(db,page),
        movieWatchStates(db, ids),
        fileless.length ? loadMovieAvailability(db, fileless) : Promise.resolve(undefined),
        pageRuntimes(db, ids),
      ]);
      const movies = page.map((m,index) => ({
        ...cards[index]!,
        sizeBytes: m.size_bytes === null ? null : Number(m.size_bytes),
        hasFile: fileByIdentity.has(m.identity_id),
        path: fileByIdentity.get(m.identity_id) ?? null,
        ...(watch.has(m.identity_id) ? { watchState: watch.get(m.identity_id) } : {}),
        // FS001: a wanted movie that is not out yet says so (and from when) instead of "Wanted"
        ...(pageAvailability?.get(m.identity_id)?.available === false
          ? { notYetAvailable: { availableFrom: pageAvailability.get(m.identity_id)!.availableFrom } }
          : {}),
        quality: qualityByIdentity.get(m.identity_id) ?? null,
        profileName: m.representation_profile_id
          ? (profileNames.get(m.representation_profile_id) ?? null)
          : defaultProfile.length===1?defaultProfile[0]!.name:null,
        rootFolder: containingRoot(
          fileByIdentity.get(m.identity_id) ?? null,
          movieRoots.map((r) => r.path)
        ),
        addedAt: m.added_at,
        // FS008: the card reads year and length; absent when enrichment has no runtime
        ...(runtimes.has(m.identity_id) ? { runtimeMinutes: runtimes.get(m.identity_id)! } : {}),
      }));
      // VI118: each state filter's hit count within the current search, with the first page only
      const filterCounts =
        offset === 0 && params.summary
          ? Object.fromEntries(
              await Promise.all(
                MOVIE_STATE_FILTERS.map(async (f) => [
                  f,
                  Number(
                    (
                      await (await applyStateFilter(searched, f))
                        .select((eb) => eb.fn.countAll<number>().as("n"))
                        .executeTakeFirstOrThrow()
                    ).n
                  ),
                ])
              )
            )
          : undefined;
      return {
        ...(facets?{facets}:{}),
        ...(params.includeJumpIndex&&jumpIndex?{jumpIndex}:{}),...(jump?{jump}:{}),
        movies,
        // VI042: the whole library's resolution spread, sent with the first page only
        ...(offset === 0 && params.summary ? { qualityBuckets: Object.fromEntries(await Promise.all((["2160p","1080p","720p","sd"] as const).map(async (bucket) =>[bucket,Number((await(await applyStateFilter(db.selectFrom("movies").where(videoLibraryVisibilityPredicate("movie",adult)),`quality-${bucket}`)).select((eb) =>eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow()).n)]))) } : {}),
        ...(filterCounts ? { filterCounts } : {}),
        ...(filteredSizeBytes !== undefined ? { filteredSizeBytes } : {}),
        total: Number(totalRow.n),
        filteredTotal: Number(filteredRow.n),
        offset: pageOffset,
        limit,
      };
    })
  );

  app.post(
    "/series",
    {
      schema: {
        body: addSeriesBodySchema,
        tags: ["library"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const added = await addSeriesToLibrary(
        db,
        runtime,
        actor,
        req.body as z.infer<typeof addSeriesBodySchema>,
        req.id
      );
      reply.code(added.statusCode);
      return added.payload;
    }
  );

  /**
   * Backfill metadata (artwork + overview) for every library item that has none yet. This is how an
   * EXISTING library — imported or migrated before enrichment existed — gets its posters, without
   * re-enriching items that already have them. Enrichment runs as governed background jobs.
   */
  app.post("/library/refresh-metadata", { schema: { tags: ["library"] } }, async (req) => {
    requireAdmin(req);
    const withPoster = await db
      .selectFrom("metadata_fields")
      .select("identity_id")
      .where("field", "=", "poster")
      .execute();
    const enriched = new Set(withPoster.map((r) => r.identity_id));

    const [movieRows, seriesRows] = await Promise.all([
      db.selectFrom("movies").select(["identity_id", "title", "year"]).execute(),
      db.selectFrom("series").select(["identity_id", "title", "year"]).execute(),
    ]);
    const scheduling = { queued: 0, reused: 0, skipped: 0, failed: 0 };
    for (const m of movieRows) {
      if (enriched.has(m.identity_id)) {
        scheduling.skipped += 1;
        continue;
      }
      scheduling[await enqueueEnrichment(m.identity_id, "movie", m.title, m.year)] += 1;
    }
    for (const s of seriesRows) {
      if (enriched.has(s.identity_id)) {
        scheduling.skipped += 1;
        continue;
      }
      scheduling[await enqueueEnrichment(s.identity_id, "series", s.title, s.year)] += 1;
    }
    return scheduling;
  });

  app.get(
    "/series",
    {
      schema: {
        querystring: listQuerySchema,
        tags: ["library"],
      },
    },
    async (req,reply) => withVideoLibraryRead(req,reply,db,(req.query as ListQuery).publicOnly,async (db,adult) => {
      // R15 — DB-level pagination (previously unpaged: loaded every series into memory).
      const params=req.query as ListQuery;
      const { limit, q, filter, sort, order } = params;
      const requestedOffset=params.offset;
      const now = new Date();
      let searched = db.selectFrom("series");
      if (q) searched = searched.where(titleMatches(q, "series"));
      const facetSearched=searched;
      searched=searched.where(videoLibraryFilterPredicate(db,"series",params,adult));
      /**
       * Missing/Available walk every eligible episode of every series (~400 ms per evaluation for
       * 455 series), and one request filters the count, the page and the page anchor with
       * it. On SQLite the matching series are listed once and reused until anything is written
       * (see cachedListSummary); the filter then is an indexed `in` over that list.
       */
      const seriesStateMembership = async (f: "missing" | "available") => {
        const predicate = f === "missing" ? await seriesMissingPredicate(db, now) : await seriesCompletePredicate(db, now);
        if (isPostgresDb(db)) return predicate;
        const ids = await cachedListSummary(registeredDb, db, JSON.stringify(["series-state", f]), async () =>
          (await db.selectFrom("series").select("identity_id").where(predicate).execute()).map((row) => row.identity_id)
        );
        if (ids.length > SERIES_STATE_ID_LIMIT) return predicate;
        return ids.length ? sql<boolean>`series.identity_id in (${sql.join(ids)})` : sql<boolean>`0 = 1`;
      };
      const applyStateFilter = async (query: typeof searched, f: string): Promise<typeof searched> => {
        let next = query;
        if (f === "monitored") next = next.where("monitored", "=", 1);
        if (f === "unmonitored") next = next.where("monitored", "=", 0);
        if (f === "missing" || f === "available") next = next.where(await seriesStateMembership(f));
        if (f === "noartwork") next = next.where(noPosterArtwork("series"));
        if (f === "unwatched" || f === "partial" || f === "watched")
          next = next.where(seriesWatchPredicate(f));
        return next;
      };
      const facetParents=async(family:VideoLibraryFacetFamily)=>sql<{identity_id:string;
            }>`${(await applyStateFilter(facetSearched,filter)).where(videoLibraryFilterPredicate(db,"series",params,adult,family)).select("identity_id")}`;
      if(params.facetFamily)return readVideoLibraryFacet(db,"series",params.facetFamily,await facetParents(params.facetFamily),params,adult);
      const facets=params.includeFacets&&requestedOffset===0?await readVideoLibraryFacets(db,"series",facetParents,adult):undefined;
      const base = await applyStateFilter(searched, filter);
      const jumpKind=params.jumpLetter!==undefined?"letter":params.jumpDecade!==undefined?"decade":undefined;
      const indexKind=jumpKind??(sort==="year"?"decade":"letter");
      const wantsJumpMetadata=params.includeJumpIndex||jumpKind!==undefined;
      const jumpIndex=wantsJumpMetadata
        ? sort==="title"||sort==="year"
          ? await readVideoLibraryJumpIndex(db,sql`${base.select(["identity_id","sort_title","year"])}`,indexKind,sort,order)
          : {state:"unsupported" as const,sort,order}
        : undefined;
      const jump=jumpKind?resolveVideoLibraryJump(jumpIndex,jumpKind,jumpKind==="letter"?params.jumpLetter!:String(params.jumpDecade),limit):undefined;
      const offset=jump?.state==="positioned"?jump.offset:jump?0:requestedOffset;
      const sortColumn = sort === "year" ? "year" : sort === "added" ? "added_at" : "sort_title";
      // AU-A02: the per-series size, quality and import-time subqueries walk every episode file. They
      // are computed for the whole filtered set only when the page is sorted by one of them; otherwise
      // the page is ordered on plain columns and its own rows get their sizes afterwards.
      const computedSort = sort === "size" || sort === "quality" || sort === "imported";
      const plain = base.select(["identity_id", "title", "year", "monitored", "sort_title", "added_at"]);
      const sized = computedSort
        ? plain
            .select(seriesSizeBytes.as("size_bytes"))
            .select(seriesQualityRank.as("quality_rank"))
            .select(seriesImportedAt.as("imported_at"))
        : plain
            .select(sql<number | null>`null`.as("size_bytes"))
            .select(sql<number | null>`null`.as("quality_rank"))
            .select(sql<string | null>`null`.as("imported_at"));
      // The summary depends on the search and filters, never on the page position or order.
      const shape = Object.entries(params).filter(([name]) => !LIST_PAGE_PARAMS.has(name)).sort(([a], [b]) => a.localeCompare(b));
      const summaryKey = (part: string) => JSON.stringify(["series", part, adult, shape]);
      const filteredSizeBytes =
        offset === 0 && params.summary
          ? await cachedListSummary(registeredDb, db, summaryKey("bytes"), () =>
              filteredBytes(
                db
                  .selectFrom(base.select(["identity_id"]).select(seriesSizeBytes.as("size_bytes")).as("sized_series_total"))
                  .select(sql<number | null>`sum(size_bytes)`.as("bytes"))
              )
            )
          : undefined;
      let listing = db.selectFrom(sized.as("sized_series")).selectAll();
      listing =
        sort === "size" || sort === "quality" || sort === "imported"
          ? (() => {
              const column = sort === "size" ? "size_bytes" : sort === "quality" ? "quality_rank" : "imported_at";
              const ordered = listing.orderBy(sql`${sql.ref(column)} is null`, "asc").orderBy(column, order);
              // equal sizes keep the reviewed id tie-break; quality and import time fall back to the title
              return sort === "size" ? ordered : ordered.orderBy("sort_title");
            })()
          : listing.orderBy(sortColumn, order).orderBy("sort_title");
      // MA052: page on from the last card the browser holds, so imports never double or skip a card
      const pageOffset = jump
        ? offset
        : await anchoredOffset(offset, params.afterId, async (start, count) =>
            (await listing.clearSelect().select("identity_id").orderBy("identity_id").limit(count).offset(start).execute()).map(
              (row) => row.identity_id
            )
          );
      const rows = await listing.orderBy("identity_id").limit(limit).offset(pageOffset).execute();
      if (!computedSort && rows.length > 0) {
        const pageSizes = await db
          .selectFrom("series")
          .select(["identity_id", seriesSizeBytes.as("size_bytes")])
          .where("identity_id", "in", rows.map((row) => row.identity_id))
          .execute();
        const byId = new Map(pageSizes.map((row) => [row.identity_id, row.size_bytes]));
        for (const row of rows) row.size_bytes = byId.get(row.identity_id) ?? null;
      }
      const totalRow = await db
        .selectFrom("series")
        .where(videoLibraryVisibilityPredicate("series",adult))
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      const filteredRow = await base
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      const ids = rows.map((r) => r.identity_id);
      // per-series episode/file counts for just this page (bounded, keyed on the page's ids)
      const episodeCounts = new Map<string, { episodes: number; files: number }>();
      if (ids.length > 0) {
        const epRows = await db
          .selectFrom("episodes")
          .select(["series_identity_id", (eb) => eb.fn.countAll<number>().as("n")])
          .where("series_identity_id", "in", ids)
          .groupBy("series_identity_id")
          .execute();
        for (const r of epRows)
          episodeCounts.set(r.series_identity_id, { episodes: Number(r.n), files: 0 });
        const fileRows = await db
          .selectFrom("episodes")
          .innerJoin(
            "episode_file_mappings",
            "episode_file_mappings.episode_identity_id",
            "episodes.identity_id"
          )
          .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
          .select([
            "episodes.series_identity_id",
            (eb) => eb.fn.count<number>("episodes.identity_id").distinct().as("n"),
          ])
          .where("episodes.series_identity_id", "in", ids)
          .where("file_assets.missing_since", "is", null)
          .groupBy("episodes.series_identity_id")
          .execute();
        for (const r of fileRows) {
          const entry = episodeCounts.get(r.series_identity_id) ?? { episodes: 0, files: 0 };
          entry.files = Number(r.n);
          episodeCounts.set(r.series_identity_id, entry);
        }
      }
      /**
       * AU-A02 / VI118: every series state filter's hit count in ONE pass over the searched set. Each
       * per-series value (missing, has-desired, played/files/evidenced episode counts) is computed once
       * and the counts are sums over those columns, with the same meaning as each filter's own predicate.
       */
      const countSeriesFilters = async () => {
        // Without any play evidence "played" and "evidenced" are 0 for every series, so the three
        // per-series episode counts (most of the 1.5 s this summary took on live) are skipped.
        const anyEvidence = await db
          .selectFrom("media_server_play_states as ws")
          .innerJoin("integrations as wi", "wi.id", "ws.integration_id")
          .select("ws.file_asset_id")
          .where("wi.enabled", "=", 1)
          .limit(1)
          .executeTakeFirst();
        const zero = sql<number>`0`;
        const watch = anyEvidence ? seriesWatchCountColumns() : { played: zero, files: zero, evidenced: zero };
        const perSeries = searched.select([
          "series.monitored as monitored",
          sql<number>`case when ${await seriesMissingPredicate(db, now)} then 1 else 0 end`.as("is_missing"),
          sql<number>`case when ${seriesHasDesiredPredicate(now)} then 1 else 0 end`.as("has_desired"),
          watch.played.as("played"),
          watch.files.as("files"),
          watch.evidenced.as("evidenced"),
        ]);
        const row = await db
          .selectFrom(perSeries.as("per_series"))
          .select([
            sql<number>`coalesce(sum(case when monitored = 1 then 1 else 0 end), 0)`.as("monitored"),
            sql<number>`coalesce(sum(case when monitored = 0 then 1 else 0 end), 0)`.as("unmonitored"),
            sql<number>`coalesce(sum(is_missing), 0)`.as("missing"),
            sql<number>`coalesce(sum(case when has_desired = 1 and is_missing = 0 then 1 else 0 end), 0)`.as("available"),
            sql<number>`coalesce(sum(case when evidenced > 0 and played = 0 then 1 else 0 end), 0)`.as("unwatched"),
            sql<number>`coalesce(sum(case when played > 0 and played < files then 1 else 0 end), 0)`.as("partial"),
            sql<number>`coalesce(sum(case when played > 0 and played = files then 1 else 0 end), 0)`.as("watched"),
          ])
          .executeTakeFirstOrThrow();
        return Object.fromEntries(SERIES_STATE_FILTERS.map((f) => [f, Number(row[f])])) as Record<(typeof SERIES_STATE_FILTERS)[number], number>;
      };
      const cards = await projectVideoLibraryCards(db,rows);
      const desiredCounts = await seriesDesiredCounts(db, ids, now);
      const watch = await seriesWatchStates(db, ids);
      const ended = await endedSeriesIds(db, ids);
      // FS015: the next episode to air per series on this page (bounded to the page's ids)
      const nextAir = new Map<string, string>();
      if (ids.length > 0) {
        const upcoming = await db
          .selectFrom("episodes")
          .select(["series_identity_id", (eb) => eb.fn.min("air_date").as("next")])
          .where("series_identity_id", "in", ids)
          .where("air_date", ">", now.toISOString().slice(0, 10))
          .groupBy("series_identity_id")
          .execute();
        for (const row of upcoming) if (typeof row.next === "string") nextAir.set(row.series_identity_id, row.next);
      }
      return {
        ...(facets?{facets}:{}),
        ...(params.includeJumpIndex&&jumpIndex?{jumpIndex}:{}),...(jump?{jump}:{}),
        series: rows.map((r,index) => ({
          ...cards[index]!,
          nextAirDate: nextAir.get(r.identity_id) ?? null,
          sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
          episodeCount: episodeCounts.get(r.identity_id)?.episodes ?? 0,
          episodeFileCount: episodeCounts.get(r.identity_id)?.files ?? 0,
          ...(desiredCounts.get(r.identity_id) ?? {
            desiredEpisodeCount: 0,
            completeEpisodeCount: 0,
            missingEpisodeCount: 0,
          }),
          ...seriesWatchFields(watch.get(r.identity_id)),
          ...(ended.has(r.identity_id) ? { ended: true } : {}),
          // VI017: when the series entered the library, for "recently added" day labels
          addedAt: r.added_at,
        })),
        ...(filteredSizeBytes !== undefined ? { filteredSizeBytes } : {}),
        // VI118: each state filter's hit count within the current search, with the first page only
        ...(offset === 0 && params.summary
          ? {
              filterCounts: await cachedListSummary(registeredDb, db, summaryKey("filters"), countSeriesFilters),
            }
          : {}),
        total: Number(totalRow.n),
        filteredTotal: Number(filteredRow.n),
        offset: pageOffset,
        limit,
      };
    })
  );

  app.get(
    "/series/:id",
    { schema: { params: getSeriesByIdParamsSchema, tags: ["library"] } },
    async (req) => {
      const readScope = await currentVideoComparisonScope(req, db);
      const { id } = req.params as { id: string };
      // AU-B6: a series the list hides (it owns a present private file) is not found here either
      if (!readScope.adult && (await hiddenVideoTitles(db, "series", [id])).has(id))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9cb0991a4b", { apiValue0: `${id}` }),
          404
        );
      const transaction = db.transaction();
      const detail = await (
        isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
      ).execute(async (trx) => {
        const aggregate = await new SeriesRepository(trx).get(id);
        if (!aggregate)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.series_not_found_9cb0991a4b", { apiValue0: `${id}` }),
            404
          );
        const desiredCounts = await seriesDesiredCounts(trx, [id]);
        const episodeIds = aggregate.seasons.flatMap((season) =>
          season.episodes.map((episode) => episode.identityId)
        );
        const episodeStates = await episodeDesiredState(trx, episodeIds);
        const disk = await seriesDiskSizes(trx, id);
        const watch = await seriesWatchStates(trx, [id]);
        const played = watch.has(id) ? await playedEpisodeIds(trx, episodeIds) : new Set<string>();
        // VI035: when the server reported the latest play of any episode
        const seriesLastPlayed = watch.has(id)
          ? await lastPlayedAt(
              trx,
              aggregate.seasons.flatMap((season) => season.episodes.flatMap((episode) => episode.files.map((file) => file.id)))
            )
          : null;
        const transfers = await episodeActiveTransfers(trx, id, aggregate.seasons);
        // VI029: the ownership seal on each episode file row
        const ownership = await fileOwnershipSummaries(
          trx,
          aggregate.seasons.flatMap((season) =>
            season.episodes.flatMap((episode) => episode.files.map((file) => file.id))
          )
        );
        // FS096: the series type lives in the stored monitor policy; anime reads by absolute number
        const policy = await trx.selectFrom("series").select("monitor_policy").where("identity_id", "=", id).executeTakeFirst();
        let seriesType: string | null = null;
        try {
          const parsed: unknown = policy?.monitor_policy ? JSON.parse(policy.monitor_policy) : null;
          const value = parsed && typeof parsed === "object" ? (parsed as { seriesType?: unknown }).seriesType : null;
          if (value === "standard" || value === "daily" || value === "anime") seriesType = value;
        } catch {
          seriesType = null;
        }
        return {
          ...aggregate,
          seriesType,
          ...desiredCounts.get(id),
          ...seriesWatchFields(watch.get(id)),
          ...(seriesLastPlayed ? { lastPlayedAt: seriesLastPlayed } : {}),
          ...((await endedSeriesIds(trx, [id])).has(id) ? { ended: true } : {}),
          sizeBytes: disk.total,
          seasons: aggregate.seasons.map((season) => ({
            ...season,
            sizeBytes: disk.seasons.has(season.seasonNumber)
              ? disk.seasons.get(season.seasonNumber)!
              : 0,
            episodes: season.episodes.map((episode) => ({
              ...episode,
              sizeBytes: disk.episodes.has(episode.identityId)
                ? disk.episodes.get(episode.identityId)!
                : 0,
              desiredState: episodeStates.get(episode.identityId),
              ...(played.has(episode.identityId) ? { played: true } : {}),
              activeTransfer: transfers.get(episode.identityId) ?? null,
              files: episode.files.map((file) => {
                const audioLanguageClaim = audioLanguageClaimForAsset(file);
                return { ...file, ownership: ownership.get(file.id), audioLanguageClaim,
                  audioLanguageClaimSearch: audioLanguageClaim.state === "mismatch" ? { resourceRef: `episode:${episode.identityId}`, title: aggregate.title } : null };
              }),
            })),
          })),
        };
      });
      const result = {
        ...detail,
        // FS024: lets the page leave out an empty Related media section
        relationCount: (await listRelations(db, `series:${id}`)).relations.length,
        // ST041: episode/season grabs waiting for their delay-profile window
        heldAcquisitions: await heldAcquisitionsFor(db, { seriesId: id }),
        // ST122: the copied Sonarr history section appears only when there is history
        arrHistory: await hasArrHistory("series", id),
        ...(await presentation(id, isAdminRequest(req))),
      };
      if ((await currentVideoComparisonScope(req, db)).key !== readScope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current library read scope changed. Reload the series.", 403);
      return result;
    }
  );

  // ST122: the TMDB (movie) or TVDB (series) id that copied Radarr/Sonarr history is keyed by.
  const arrHistoryExternalId = async (kind: "movie" | "series", id: string): Promise<number | null> => {
    const alias = await db
      .selectFrom("external_aliases")
      .select("value")
      .where("identity_id", "=", id)
      .where("provider", "=", kind === "movie" ? "tmdb" : "tvdb")
      .where("namespace", "=", kind === "movie" ? "movie" : "series")
      .executeTakeFirst();
    const externalId = alias ? Number(alias.value) : Number.NaN;
    return Number.isSafeInteger(externalId) ? externalId : null;
  };
  // ST122: whether any copied history exists, so a title page shows the history section only then.
  const hasArrHistory = async (kind: "movie" | "series", id: string): Promise<boolean> => {
    const externalId = await arrHistoryExternalId(kind, id);
    if (externalId === null) return false;
    const row = await db
      .selectFrom("arr_history_imports")
      .select("source_id")
      .where(kind === "movie" ? "tmdb_id" : "tvdb_id", "=", externalId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  };

  // ST122: read-only history copied from Radarr/Sonarr for this title, newest first (bounded).
  for (const kind of ["movie", "series"] as const) {
    app.get(
      kind === "movie" ? "/movies/:id/arr-history" : "/series/:id/arr-history",
      { schema: { params: getSeriesByIdParamsSchema, tags: ["library"] } },
      async (req) => {
        const { id } = req.params as { id: string };
        if (!(await privacyScope(req, db)).adult && (await hiddenVideoTitles(db, kind, [id])).has(id))
          throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
        const externalId = await arrHistoryExternalId(kind, id);
        if (externalId === null) return { events: [] };
        const rows = await db
          .selectFrom("arr_history_imports")
          .select(["source_app", "event_type", "source_title", "occurred_at", "quality", "indexer", "season_number", "episode_number"])
          .where(kind === "movie" ? "tmdb_id" : "tvdb_id", "=", externalId)
          .orderBy("occurred_at", "desc")
          .limit(200)
          .execute();
        return {
          events: rows.map((row) => ({
            app: row.source_app,
            eventType: row.event_type,
            title: row.source_title,
            occurredAt: row.occurred_at,
            quality: row.quality,
            indexer: row.indexer,
            seasonNumber: row.season_number,
            episodeNumber: row.episode_number,
          })),
        };
      }
    );
  }

  app.get(
    "/movies/:id",
    { schema: { params: getSeriesByIdParamsSchema, tags: ["library"] } },
    async (req) => {
      const readScope = await currentVideoComparisonScope(req, db);
      const { id } = req.params as { id: string };
      // AU-B6: a movie the list hides (it owns a present private file) is not found here either
      const hidden =
        !readScope.adult && (await hiddenVideoTitles(db, "movie", [id])).has(id);
      const aggregate = hidden ? null : await movies.get(id);
      if (!aggregate)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.movie_not_found_4732a35ccf", { apiValue0: `${id}` }),
          404
        );
      const loaded =
        (await loadMovieAvailability(db, [id], new Date(), { choices: true })).get(id) ?? null;
      // FS043 — a movie still on the pre-0131 rule says how many others share it
      const availability =
        loaded?.minimumAvailability === "legacy_status"
          ? { ...loaded, legacyCount: await legacyAvailabilityCount() }
          : loaded;
      const watchState = (await movieWatchStates(db, [id])).get(id);
      const diary = await db.selectFrom("movie_diary_imports")
        .select(["rating_half_stars", "watched_date", "imported_at"])
        .where("movie_id", "=", id).executeTakeFirst();
      // VI035: when the media server reports it, the hero says when this was last watched
      const lastPlayed =
        watchState === "watched"
          ? await lastPlayedAt(db, aggregate.editions.flatMap((edition) => edition.files.map((file) => file.id)))
          : null;
      // VI029: the ownership seal on each file row
      const ownership = await fileOwnershipSummaries(
        db,
        aggregate.editions.flatMap((edition) => edition.files.map((file) => file.id))
      );
      // FS035: whether each edition is followed, for the edition tabs
      const editionFollowed = await movieEditionMonitoring(
        db,
        aggregate.editions.map((edition) => edition.id)
      );
      const result = {
        ...aggregate,
        // FS024: lets the page leave out an empty Related media section
        relationCount: (await listRelations(db, `movie:${id}`)).relations.length,
        // FS113: the collections it belongs to and its place in each
        collections: await movieCollectionMemberships(db, id),
        editions: aggregate.editions.map((edition) => ({
          ...edition,
          monitored: editionFollowed.get(edition.id) ?? null,
          files: edition.files.map((file) => {
            const audioLanguageClaim = audioLanguageClaimForAsset(file);
            return { ...file, ownership: ownership.get(file.id), audioLanguageClaim,
              audioLanguageClaimSearch: audioLanguageClaim.state === "mismatch" ? { resourceRef: `movie:${id}`, title: aggregate.title } : null };
          }),
        })),
        availability,
        ...(watchState ? { watchState } : {}),
        ...(diary ? { letterboxdDiary: { rating: diary.rating_half_stars === null ? null : diary.rating_half_stars / 2, watchedDate: diary.watched_date, importedAt: diary.imported_at, scope: "household-presentation" } } : {}),
        ...(lastPlayed ? { lastPlayedAt: lastPlayed } : {}),
        // ST041: a grab waiting for its delay-profile window, with time left
        heldAcquisitions: await heldAcquisitionsFor(db, { movieId: id }),
        // ST122: the copied Radarr history section appears only when there is history
        arrHistory: await hasArrHistory("movie", id),
        ...(await presentation(id, isAdminRequest(req))),
      };
      if ((await currentVideoComparisonScope(req, db)).key !== readScope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current library read scope changed. Reload the movie.", 403);
      return result;
    }
  );

  /**
   * FS093: what an episode is about, for its expanded details — the summary and runtime the series
   * structure sync stored from the metadata provider. Read-only; null fields when none was stored.
   */
  app.get(
    "/episodes/:id/summary",
    {
      schema: {
        params: z.object({ id: z.string().min(1).max(200) }).strict(),
        tags: ["library"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const episode = await db
        .selectFrom("episodes")
        .select("identity_id")
        .where("identity_id", "=", id)
        .executeTakeFirst();
      if (!episode)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9cb0991a4b", { apiValue0: `${id}` }),
          404
        );
      const [overview, runtimeField] = await Promise.all([
        metadata.getField<unknown>(id, "overview"),
        metadata.getField<unknown>(id, "runtime"),
      ]);
      return {
        overview:
          typeof overview?.value === "string" && overview.value.trim()
            ? overview.value.trim().slice(0, 4000)
            : null,
        runtimeMinutes:
          typeof runtimeField?.value === "number" && Number.isFinite(runtimeField.value) && runtimeField.value > 0
            ? Math.round(runtimeField.value)
            : null,
      };
    }
  );

  // -- deletion intents (master TODO 135/136/138/234) -------------------------------------------
  const deletionRuntime = runtime;
  const deletionBases = {
    movie: "/movies/:id",
    series: "/series/:id",
    "creator-media": "/creator-media/:id",
    "comic-issue": "/comics/issues/:id",
    album: "/music/albums/:id",
    book: "/books/works/:id",
    "audiobook-edition": "/audiobooks/:id",
    game: "/games/:id",
  } as const;
  for (const kind of deletionRuntime
    ? ([
        "movie",
        "series",
        "creator-media",
        "comic-issue",
        "album",
        "book",
        "audiobook-edition",
        "game",
      ] as const)
    : []) {
    const base = deletionBases[kind];
    const params = deleteRelationsByIdParamsSchema;
    app.get(
      `${base}/deletion-review`,
      {
        schema: {
          params,
          querystring: postSeriesByIdMonitoringApplyQuerySchema,
          tags: ["library"],
        },
      },
      async (req) => {
        const actor = requireAdmin(req);
        return reviewLibraryDeletion(
          db,
          deletionRuntime!,
          kind,
          (req.params as { id: string }).id,
          actor.id
        );
      }
    );
    app.post(
      `${base}/deletion`,
      {
        schema: {
          params,
          querystring: postSeriesByIdMonitoringApplyQuerySchema,
          tags: ["library"],
        },
      },
      async (req) => {
        const actor = requireAdmin(req);
        return confirmLibraryDeletion(
          db,
          deletionRuntime!,
          kind,
          (req.params as { id: string }).id,
          actor.id,
          req.body,
          req.id
        );
      }
    );
  }

  // -- reviewed bulk monitoring reapplication for a Series (master TODO 271) --------------------
  if (deletionRuntime) {
    const params = deleteRelationsByIdParamsSchema;
    app.get(
      "/series/:id/monitoring-review",
      {
        schema: {
          params,
          querystring: z
            .object({
              mode: reapplySeriesMonitorModeSchema,
              specials: seriesSpecialsMonitoringSchema.default("keep"),
            })
            .strict(),
          tags: ["library"],
        },
      },
      async (req) => {
        requireAdmin(req);
        const query = req.query as { mode: ReapplyMode; specials: SpecialsMonitoring };
        return reviewMonitoringReapply(
          db,
          (req.params as { id: string }).id,
          query.mode,
          undefined,
          query.specials
        );
      }
    );
    const authorizeMonitoring = async (connection: Db) => {
      if (
        !(await deletionRuntime.authorizeDatabaseMutation(connection, "library.series.monitoring"))
      )
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
          503
        );
    };
    app.post(
      "/series/:id/monitoring-apply",
      {
        schema: {
          params,
          querystring: postSeriesByIdMonitoringApplyQuerySchema,
          tags: ["library"],
        },
      },
      async (req) => {
        requireAdmin(req);
        return applyMonitoringReapply(
          db,
          (req.params as { id: string }).id,
          req.body,
          authorizeMonitoring
        );
      }
    );
    // Season pass (ledger #269 G5): the same reviewed reapply for a bounded selection of series.
    app.post("/series/season-pass/review", { schema: { tags: ["library"] } }, async (req) => {
      requireAdmin(req);
      return reviewSeasonPass(db, req.body);
    });
    app.post("/series/season-pass/apply", { schema: { tags: ["library"] } }, async (req) => {
      requireAdmin(req);
      return applySeasonPass(db, req.body, authorizeMonitoring);
    });
  }

  // -- operator quality correction of one imported Movie/Series file (master TODO 142) ----------
  if (deletionRuntime) {
    const params = requestSchema_2a3c27514a;
    // a file bound to an adult item does not exist outside the adult privacy scope
    // Role first: a non-admin gets the same 403 for every file id, never a telling 404.
    const fileVisible = async (req: FastifyRequest) => {
      requireAdmin(req);
      await assertFileVisible(req, db, (req.params as { fileAssetId: string }).fileAssetId);
    };
    const authorize = async (connection: Db) => {
      if (!(await deletionRuntime.authorizeDatabaseMutation(connection, "library.file.quality")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
          503
        );
    };
    const authorizeGroup = async (connection: Db) => {
      if (
        !(await deletionRuntime.authorizeDatabaseMutation(connection, "library.file.release_group"))
      )
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
          503
        );
    };
    app.get(
      "/library/files/:fileAssetId/release-group",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        requireAdmin(req);
        return readFileReleaseGroup(db, (req.params as { fileAssetId: string }).fileAssetId);
      }
    );
    app.put(
      "/library/files/:fileAssetId/release-group",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        const actor = requireAdmin(req);
        return setFileReleaseGroup(
          db,
          (req.params as { fileAssetId: string }).fileAssetId,
          req.body,
          actor.id,
          authorizeGroup
        );
      }
    );
    app.delete(
      "/library/files/:fileAssetId/release-group",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        const actor = requireAdmin(req);
        return clearFileReleaseGroup(
          db,
          (req.params as { fileAssetId: string }).fileAssetId,
          actor.id,
          authorizeGroup
        );
      }
    );
    // audited custom-format correction (TODO 142); upgrade decisions read the file's format score
    const authorizeFormats = async (connection: Db) => {
      if (
        !(await deletionRuntime.authorizeDatabaseMutation(
          connection,
          "library.file.custom_formats"
        ))
      )
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
          503
        );
    };
    app.get(
      "/library/files/:fileAssetId/custom-formats",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        requireAdmin(req);
        return readFileCustomFormats(db, (req.params as { fileAssetId: string }).fileAssetId);
      }
    );
    app.put(
      "/library/files/:fileAssetId/custom-formats",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        const actor = requireAdmin(req);
        return setFileCustomFormats(
          db,
          (req.params as { fileAssetId: string }).fileAssetId,
          req.body,
          actor.id,
          authorizeFormats
        );
      }
    );
    app.delete(
      "/library/files/:fileAssetId/custom-formats",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        const actor = requireAdmin(req);
        return clearFileCustomFormats(
          db,
          (req.params as { fileAssetId: string }).fileAssetId,
          actor.id,
          authorizeFormats
        );
      }
    );
    // audited audio-language correction (TODO 142); subtitle Wanted reads the effective languages
    app.get(
      "/library/files/:fileAssetId/languages",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        requireAdmin(req);
        return readFileLanguages(db, (req.params as { fileAssetId: string }).fileAssetId);
      }
    );
    app.put(
      "/library/files/:fileAssetId/languages",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        const actor = requireAdmin(req);
        return setFileLanguages(
          db,
          (req.params as { fileAssetId: string }).fileAssetId,
          req.body,
          actor.id,
          authorize
        );
      }
    );
    app.delete(
      "/library/files/:fileAssetId/languages",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        const actor = requireAdmin(req);
        return clearFileLanguages(
          db,
          (req.params as { fileAssetId: string }).fileAssetId,
          actor.id,
          authorize
        );
      }
    );
    app.get(
      "/library/files/:fileAssetId/quality",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        requireAdmin(req);
        return readFileQuality(db, (req.params as { fileAssetId: string }).fileAssetId);
      }
    );
    app.put(
      "/library/files/:fileAssetId/quality",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        const actor = requireAdmin(req);
        return setFileQuality(
          db,
          (req.params as { fileAssetId: string }).fileAssetId,
          req.body,
          actor.id,
          authorize
        );
      }
    );
    app.delete(
      "/library/files/:fileAssetId/quality",
      { schema: { params, tags: ["library"] }, preHandler: fileVisible },
      async (req) => {
        const actor = requireAdmin(req);
        return clearFileQuality(
          db,
          (req.params as { fileAssetId: string }).fileAssetId,
          actor.id,
          authorize
        );
      }
    );
  }

  // -- corruption repair: recycle one corrupt file, keep monitoring (master TODO 148/337) -------
  if (deletionRuntime) {
    const params = requestSchema_9e6f9e229d;
    const assetVisible = async (req: FastifyRequest) => {
      requireAdmin(req);
      await assertFileVisible(req, db, (req.params as { assetId: string }).assetId);
    };
    app.get(
      "/library/integrity/corruption/:assetId/repair-review",
      {
        schema: {
          params,
          querystring: postSeriesByIdMonitoringApplyQuerySchema,
          tags: ["library"],
        },
        preHandler: assetVisible,
      },
      async (req) => {
        const actor = requireAdmin(req);
        return reviewCorruptionRepair(
          db,
          deletionRuntime,
          (req.params as { assetId: string }).assetId,
          actor.id
        );
      }
    );
    app.post(
      "/library/integrity/corruption/:assetId/repair",
      {
        schema: {
          params,
          querystring: postSeriesByIdMonitoringApplyQuerySchema,
          tags: ["library"],
        },
        preHandler: assetVisible,
      },
      async (req) => {
        const actor = requireAdmin(req);
        return confirmCorruptionRepair(
          db,
          deletionRuntime,
          (req.params as { assetId: string }).assetId,
          actor.id,
          req.body,
          req.id
        );
      }
    );
  }

  // -- unified "why" explanation (master TODO 238) ---------------------------------------------
  if (deletionRuntime) {
    // -- related media graph (master TODO 356) ------------------------------------------------
    const authorizeRelation = async (connection: Db) => {
      if (!(await deletionRuntime.authorizeDatabaseMutation(connection, "library.relation")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
          503
        );
    };
    app.get(
      "/relations",
      {
        schema: {
          querystring: getRelationsQuerySchema,
          tags: ["library"],
        },
      },
      async (req) => listRelations(db, (req.query as { ref: string }).ref)
    );
    app.get(
      "/relations/candidates",
      {
        schema: {
          querystring: getRelationsCandidatesQuerySchema,
          tags: ["library"],
        },
      },
      async (req) => searchRelationCandidates(db, (req.query as { q: string }).q)
    );
    // SN108: one franchise across media, from the curated links and the film collections; read-only
    app.get(
      "/relations/franchise",
      { schema: { querystring: getRelationsQuerySchema, tags: ["library"] } },
      async (req) => franchiseFor(db, (req.query as { ref: string }).ref, (await privacyScope(req, db)).adult)
    );
    // SN105: links the library's own titles suggest; read-only, confirmed through POST /relations
    app.get(
      "/relations/suggestions",
      { schema: { querystring: getRelationsQuerySchema, tags: ["library"] } },
      async (req) => {
        requireAdmin(req);
        return suggestRelations(db, (req.query as { ref: string }).ref);
      }
    );
    app.post("/relations", { schema: { tags: ["library"] } }, async (req, reply) => {
      const actor = requireAdmin(req);
      const created = await createRelation(db, req.body, actor.id, authorizeRelation);
      reply.code(201);
      return created;
    });
    app.delete(
      "/relations/:id",
      { schema: { params: deleteRelationsByIdParamsSchema, tags: ["library"] } },
      async (req) => {
        requireAdmin(req);
        return deleteRelation(db, (req.params as { id: string }).id, authorizeRelation);
      }
    );

    app.get(
      "/explain",
      {
        schema: {
          querystring: getExplainQuerySchema,
          tags: ["library"],
        },
      },
      async (req) => {
        authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
        await assertRefVisible(req, db, (req.query as { resourceRef: string }).resourceRef);
        return explainResource(
          db,
          deletionRuntime,
          (req.query as { resourceRef: string }).resourceRef
        );
      }
    );
  }

  // -- monitoring (master TODO 082) -----------------------------------------------------------

  const seriesIdParams = getSeriesByIdParamsSchema;
  const monitoredBody = requestSchema_98d9c4f2cd;

  app.patch(
    "/series/:id",
    { schema: { params: seriesIdParams, body: monitoredBody, tags: ["library"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { monitored } = req.body as { monitored: boolean };
      if (!(await series.get(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      await series.setSeriesMonitored(id, monitored);
      return { ok: true, monitored };
    }
  );

  app.patch(
    "/series/:id/seasons/:season",
    {
      schema: {
        params: patchSeriesByIdSeasonsBySeasonParamsSchema,
        body: monitoredBody,
        tags: ["library"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id, season } = req.params as { id: string; season: number };
      const { monitored } = req.body as { monitored: boolean };
      const agg = await series.get(id);
      if (!agg)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      if (!agg.seasons.some((s) => s.seasonNumber === season))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.season_not_found_f3aa66138c"),
          404
        );
      const result = await series.setSeasonMonitored(id, season, monitored);
      return { ok: true, monitored, episodes: result.episodes };
    }
  );

  app.patch(
    "/series/:id/episodes/:episodeId",
    {
      schema: {
        params: patchSeriesByIdEpisodesByEpisodeIdParamsSchema,
        body: monitoredBody,
        tags: ["library"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id, episodeId } = req.params as { id: string; episodeId: string };
      const { monitored } = req.body as { monitored: boolean };
      const owner = await db
        .selectFrom("episodes")
        .select("series_identity_id")
        .where("identity_id", "=", episodeId)
        .executeTakeFirst();
      if (!owner || owner.series_identity_id !== id)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.episode_not_found_dcb9505c71"),
          404
        );
      await series.setEpisodeMonitored(episodeId, monitored);
      return { ok: true, monitored };
    }
  );

  const episodeBulkBody = requestSchema_c04fa05173;

  app.post(
    "/series/:id/episodes/bulk",
    {
      schema: {
        params: seriesIdParams,
        body: episodeBulkBody,
        tags: ["library"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { ids, action } = req.body as {
        ids: string[];
        action: "monitor" | "unmonitor";
      };
      const monitored = action === "monitor";
      const updated = await withRepresentationWrite(db,async (trx) => {
        const rows = await trx
          .selectFrom("episodes")
          .select(["identity_id", "series_identity_id"])
          .where("identity_id", "in", ids)
          .execute();
        if (
          rows.length !== ids.length ||
          rows.some((episode) => episode.series_identity_id !== id)
        ) {
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.one_or_more_selected_episodes_acdbc6c626"),
            404
          );
        }
        return (await setNativeEpisodeMonitoring(trx,ids,monitored)).updated;
      });
      return {
        ok: true as const,
        action,
        requested: ids.length,
        updated,
        monitored,
      };
    }
  );

  const moviePatchBody = z
    .object({
      monitored: requestSchema_522cdbcd94,
      minimumAvailability: z.enum(MOVIE_MINIMUM_AVAILABILITIES).optional(),
    })
    .strict()
    .refine((b) => b.monitored !== undefined || b.minimumAvailability !== undefined, {
      message: "Provide monitored or minimumAvailability",
    });

  app.patch(
    "/movies/:id",
    { schema: { params: seriesIdParams, body: moviePatchBody, tags: ["library"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as z.infer<typeof moviePatchBody>;
      if (!(await movies.get(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.movie_not_found_1e2b8a733c"),
          404
        );
      await db
        .updateTable("movies")
        .set({
          ...(body.monitored !== undefined ? { monitored: body.monitored ? 1 : 0 } : {}),
          ...(body.minimumAvailability ? { minimum_availability: body.minimumAvailability } : {}),
          updated_at: new Date().toISOString(),
        })
        .where("identity_id", "=", id)
        .execute();
      const after = await db
        .selectFrom("movies")
        .select(["monitored", "minimum_availability"])
        .where("identity_id", "=", id)
        .executeTakeFirstOrThrow();
      return {
        ok: true,
        monitored: after.monitored === 1,
        minimumAvailability: after.minimum_availability,
        availability: (await loadMovieAvailability(db, [id])).get(id) ?? null,
      };
    }
  );

  // -- bulk actions (master TODO 177/178) ----------------------------------------------------

  const bulkBody = requestSchema_f727b5bc95;

  // Radarr mass editor: monitoring or minimum availability for the selected movies.
  const movieBulkBody = z.union([
    bulkBody,
    z
      .object({
        ids: requestSchema_7fc1021668,
        action: requestSchema_e5e352c442,
        minimumAvailability: z.enum(MOVIE_MINIMUM_AVAILABILITIES),
      })
      .strict(),
  ]);

  async function legacyAvailabilityCount(): Promise<number> {
    const row = await db
      .selectFrom("movies")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("minimum_availability", "=", "legacy_status")
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  /**
   * FS043 — move every movie still on the pre-0131 "previous behaviour" rule to a Radarr mode in
   * one step. Settings only (no search, no files); the deny-all gate refuses it in Observe.
   */
  app.post(
    "/movies/minimum-availability/legacy",
    {
      schema: {
        body: z.object({ minimumAvailability: z.enum(MOVIE_MINIMUM_AVAILABILITIES) }).strict(),
        tags: ["library"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { minimumAvailability: (typeof MOVIE_MINIMUM_AVAILABILITIES)[number];
      };
      const result = await db
        .updateTable("movies")
        .set({ minimum_availability: body.minimumAvailability, updated_at: new Date().toISOString() })
        .where("minimum_availability", "=", "legacy_status")
        .executeTakeFirst();
      return { ok: true, updated: Number(result.numUpdatedRows ?? 0) };
    }
  );

  app.post("/movies/bulk", { schema: { body: movieBulkBody, tags: ["library"] } }, async (req) => {
    requireAdmin(req);
    const body = req.body as z.infer<typeof movieBulkBody>;
    const ids = [...new Set(body.ids)];
    const result = await db
      .updateTable("movies")
      .set({
        ...(body.action === "set-minimum-availability"
          ? { minimum_availability: body.minimumAvailability }
          : { monitored: body.action === "monitor" ? 1 : 0 }),
        updated_at: new Date().toISOString(),
      })
      .where("identity_id", "in", ids)
      .executeTakeFirst();
    return {
      ok: true,
      action: body.action,
      requested: ids.length,
      updated: Number(result.numUpdatedRows ?? 0),
    };
  });

  app.post("/series/bulk", { schema: { body: bulkBody, tags: ["library"] } }, async (req) => {
    requireAdmin(req);
    const { ids, action } = req.body as { ids: string[]; action: "monitor" | "unmonitor" };
    const updated=await setNativeSeriesMonitoring(db,ids,action==="monitor");
    return { ok: true, action, requested: ids.length, updated };
  });

  // -- calendar --------------------------------------------------------------

  const calendar = new CalendarService(db);
  const calendarQuery = requestSchema_ef32df5004;

  /** Every dated item across domains with a truthful status (file evidence + monitoring). The window
   * is bounded; unknown filter values are rejected rather than ignored. */
  app.get(
    "/calendar",
    { schema: { querystring: calendarQuery, tags: ["calendar"] } },
    async (req) => {
      const q = req.query as z.infer<typeof calendarQuery>;
      const result = await calendar.entries({
        start: q.start,
        end: q.end,
        domains: parseList(q.domains, CALENDAR_DOMAINS, "domain"),
        statuses: parseList(q.status, CALENDAR_STATUSES, "status"),
        monitored: q.monitored ?? "all",
        adult: (await privacyScope(req, db)).adult,
      });
      // VI015: the poster of each entry's title for Home's week strip (only when artwork exists)
      const refs = result.entries.map(calendarPosterRef);
      const posters = await posterUrlsForRefs(db, refs);
      return {
        ...result,
        entries: result.entries.map((entry, index) => {
          const ref = refs[index];
          const posterUrl = ref ? posters.get(ref) : undefined;
          return posterUrl ? { ...entry, posterUrl } : entry;
        }),
      };
    }
  );

  /** Creates a scoped feed token for calendar clients (exposure class: feed token, never the
   * master session — M00 review obligation). The raw token is returned exactly once. */
  app.post("/calendar/feed-token", { schema: { tags: ["calendar"] } }, async (req) => {
    const user = authorizeAction(req, "SECURITY_CONTROL");
    const { id, raw, expiresAt } = await issueToken(db, {
      userId: user.id,
      name: "calendar-feed",
      scopes: ["calendar-feed"],
    });
    return { id, token: raw, expiresAt };
  });

}

/** The iCal feed lives OUTSIDE the session-auth prefix: it authenticates with its scoped token. */
export function registerCalendarFeed(app: FastifyInstance, db: Db): void {
  const calendar = new CalendarService(db);
  app.get("/feeds/calendar.ics", { schema: { hide: true } }, async (req, reply) => {
    const q = req.query as {
      token?: string;
      domains?: string;
      status?: string;
      monitored?: string;
      past?: string;
      future?: string;
      mine?: string;
    };
    // Retired household links must not silently widen to a full-library subscription.
    if (q.mine === "1") {
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Personal request calendar feeds are no longer supported", 400);
    }
    if (!q.token)
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.feed_token_required_53581772a6"),
        401
      );
    const row = await validateToken(db, q.token, "calendar-feed", req.ip);
    if (!row) {
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.invalid_feed_token_44bbf29ae6"),
        401
      );
    }
    // the feed window is a bounded default (7 days back, 30 ahead) the subscriber may widen up to
    // the calendar maximum; the same filters as the UI apply so one token can feed several calendars
    const clamp = (raw: string | undefined, fallback: number, max: number): number => {
      const n = raw == null ? Number.NaN : Number(raw);
      return Number.isInteger(n) && n >= 0 && n <= max ? n : fallback;
    };
    const past = clamp(q.past, 7, 180);
    const future = clamp(q.future, 30, 365);
    const start = new Date(Date.now() - past * 86_400_000).toISOString().slice(0, 10);
    const end = new Date(Date.now() + future * 86_400_000).toISOString().slice(0, 10);
    const monitored =
      q.monitored === "monitored" || q.monitored === "unmonitored" ? q.monitored : "all";
    const result = await calendar.entries({
      start,
      end,
      domains: parseList(q.domains, CALENDAR_DOMAINS, "domain"),
      statuses: parseList(q.status, CALENDAR_STATUSES, "status"),
      monitored,
    });
    reply.type("text/calendar; charset=utf-8");
    return renderIcs(result.entries, { name: "Mediarr" });
  });
}

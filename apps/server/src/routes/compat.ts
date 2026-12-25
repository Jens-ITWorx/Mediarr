import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db, MovieMinimumAvailability, MoviesTable, Selectable } from "@mediarr/database";
import { lockQualityProfileReferences, nowIso } from "@mediarr/database";
import {
  IdentityRepository,
  MovieRepository,
  SeriesRepository,
  loadMovieAvailability,
  parseResourceRef,
  withRepresentationWrite,
  readSeriesSlotSeasons,
} from "@mediarr/domain";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  createTag,
  identityForProviderRef,
  listTags,
  numericIdFor,
  numericIdsFor,
  providerRefFor,
  qualityProfileDtos,
  qualityProfileNumericIdFor,
  qualityProfileNumericIdsFor,
  refForNumericId,
  renameTag,
  resolveCompatQualityProfile,
  rootFolderDto,
  setTags,
  tagsFor,
  tagsForMany,
} from "../services/compat.js";
import { bindRadarrLibraryProfile, radarrLibraryQualityProfiles, reviewLibraryIntake } from "../services/compatRadarrLibrary.js";
import { bindSonarrLibraryProfile, sonarrLibraryQualityProfiles } from "../services/compatSonarrLibrary.js";
import { personaProfileId, personaScopedProfileIds, type PersonaVariant } from "../services/compatRepresentation.js";
import { seriesPersonaMonitoring, setSeriesPersonaMonitoring, seriesPersonaSeasons } from "../services/compatSeriesMonitoring.js";
import { moviePersonaMonitoring, setMoviePersonaMonitoring } from "../services/compatMovieMonitoring.js";
import { freshCompatSeriesLookup } from "../services/compatSeriesLookup.js";
import { compatEpisodeMonitoring, setCompatEpisodeMonitoring } from "../services/compatEpisodeMonitoring.js";
import { compatFileDto, type CompatFileSource } from "../services/compatFileDto.js";
import { compatEpisodeMonitorBodySchema } from "@mediarr/contracts/requests/compatEpisodeMonitoring";
import { applySeriesCompatQualityProfile } from "../services/compatSeriesPolicy.js";
import type { Runtime } from "../services/runtime.js";
import { validateToken, type TokenScope } from "../services/tokens.js";

/**
 * Sonarr/Radarr Compatibility Gateway (M13) — the Seerr-facing surface. Personas are mounted
 * OUTSIDE /api/v1 and authenticate with scoped tokens (compat:radarr / compat:sonarr) sent as
 * `X-Api-Key` header or `apikey` query param — both Seerr lineages are accepted.
 * Contract: docs/architecture/SEERR_COMPAT_CONTRACT.md (v1). Mediarr is NOT modeled as
 * Sonarr/Radarr internally — this layer maps compatibility DTOs onto Mediarr commands.
 */

interface CompatOptions {
  libraryRoots: { movie: string; series: string };
}

/** Mediarr minimum availability ↔ Radarr v3 `minimumAvailability` (ledger #269). */
const MINIMUM_AVAILABILITY_TO_RADARR: Record<MovieMinimumAvailability, string> = {
  announced: "announced",
  in_cinemas: "inCinemas",
  released: "released",
  // pre-0131 movies (owner decision 2026-10-28) are reported as Radarr's default
  legacy_status: "released",
};

/**
 * Radarr `isAvailable`. A `legacy_status` movie keeps the exact pre-0131 compat answer
 * (`status === "released"`); the Radarr modes use the minimum-availability rule.
 */
function compatIsAvailable(
  row: Pick<Selectable<MoviesTable>, "identity_id" | "status" | "minimum_availability">,
  hasFile: boolean,
  availability: ReadonlyMap<string, { available: boolean }>
): boolean {
  if (hasFile) return true;
  if (row.minimum_availability === "legacy_status") return row.status === "released";
  return availability.get(row.identity_id)?.available === true;
}
/** null when absent; a Radarr value Mediarr cannot represent (e.g. `deleted`) is a 400. */
function minimumAvailabilityFromRadarr(value: unknown): MovieMinimumAvailability | null {
  if (value === undefined || value === null) return null;
  if (value === "announced" || value === "tba") return "announced";
  if (value === "inCinemas") return "in_cinemas";
  if (value === "released" || value === "preDB") return "released";
  throw new AppError(
    ErrorCode.VALIDATION_FAILED,
    applicationMessage("apiMessage.minimumavailability_must_be_one_of_b49755f77f"),
    400
  );
}

const MOVIE_STATUS_MAP: Record<MoviesTable["status"], string> = {
  released: "released",
  in_production: "inCinemas",
  announced: "announced",
  unknown: "tba",
};

export function registerCompatGateway(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  options: CompatOptions
): void {
  const movies = new MovieRepository(db);
  const series = new SeriesRepository(db);

  async function publishCompatEvent(event: DomainEvent): Promise<void> {
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      app.log.warn({ eventId: event.id }, "Compat live event publication failed after commit");
    }
  }

  const rawApiKey = (req: FastifyRequest): string =>
    (req.headers["x-api-key"] as string | undefined) ??
    (req.query as { apikey?: string }).apikey ??
    "";

  // C1/B6: every compat acquisition/delete crosses the SAME guarded command boundary as first-party
  // routes — never `engine.enqueue` / `recycleBin` directly. Paused/Drain suppress the enqueue.
  // V3-C3: the search is REPRESENTATION-SCOPED to the calling persona's own slot — a typed MediaTarget
  // carries the slot durably into the job payload so the acquisition pursues (and later fulfills) only
  // that representation. `representationSlot` is the persona's slot (radarr/sonarr → "1080p",
  // -4k → "2160p"); on a single-representation entity it is simply ignored downstream.
  async function enqueueSearch(
    resourceRef: string,
    correlationId: string,
    representationSlot?: string | null
  ): Promise<void> {
    await runtime.commands.requestAcquisitionSearch(
      parseResourceRef(resourceRef, representationSlot ?? null),
      correlationId
    );
  }

  async function requestLibraryMovieSearch(ref: string, correlationId: string) {
    const target = parseResourceRef(ref, "default");
    const result = await runtime.migrationExecution.runResource(ref, "default", () =>
      runtime.commands.requestAcquisitionSearch(target, correlationId, "acquire.search")
    );
    if (!result.enqueued)
      throw new AppError(ErrorCode.EFFECT_DENIED, result.reason, 409);
  }

  async function requestLibrarySeriesSearch(ref: string, correlationId: string) {
    const target = parseResourceRef(ref, "default");
    const result = await runtime.migrationExecution.runResource(ref, "default", () =>
      runtime.commands.requestAcquisitionSearch(target, correlationId, "acquire.search")
    );
    if (!result.enqueued)
      throw new AppError(ErrorCode.EFFECT_DENIED, result.reason, 409);
  }

  // ---- shared DTO builders -------------------------------------------------

  async function defaultProfileCompatId(): Promise<number> {
    const profiles = await qualityProfileDtos(db);
    return profiles[0]?.id ?? 1;
  }

  /** C3/V3-C3: the LIVE (non-missing) files of ONE movie representation slot (HD/UHD) — one query. */
  async function movieSlotFiles(
    database: Db,
    movieIdentityId: string,
    slotKey: string
  ): Promise<CompatFileSource[]> {
    return database
      .selectFrom("movie_editions")
      .innerJoin("movie_representations", "movie_representations.edition_id", "movie_editions.id")
      .innerJoin(
        "movie_representation_files",
        "movie_representation_files.representation_id",
        "movie_representations.id"
      )
      .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
      .select(["file_assets.path", "file_assets.size_bytes", "file_assets.media_info", "file_assets.import_quality", "file_assets.created_at"])
      .where("movie_editions.movie_identity_id", "=", movieIdentityId)
      .where("movie_representations.slot_key", "=", slotKey)
      .where("file_assets.missing_since", "is", null)
      .execute();
  }

  /** `availability` lets list callers pass one batched loadMovieAvailability result (no N+1). */
  async function movieDto(
    row: Selectable<MoviesTable>,
    slotKey: string | null = null,
    availability?: ReadonlyMap<string, { available: boolean }>
  ): Promise<Record<string, unknown>> {
    const ref = `movie:${row.identity_id}`;
    const id = await numericIdFor(db, ref);
    const tmdbRaw = await providerRefFor(db, row.identity_id, "tmdb", "movie");
    const tmdbId = tmdbRaw ? Number(tmdbRaw) : 0;
    const imdbId = await providerRefFor(db, row.identity_id, "imdb", "movie") ??
      await providerRefFor(db, row.identity_id, "tmdb", "imdb");
    const aggregate = await movies.get(row.identity_id);
    // V3-C3: a persona with a representation slot reports hasFile/size for ITS OWN slot only, so
    // /compat/radarr-4k shows hasFile=false for an HD-only movie. Non-multi-representation movies (no
    // representation profile) fall back to any-file, so both personas are identical for them.
    const files =
      slotKey && (await personaProfileId(db, row.representation_profile_id, slotKey))
        ? await movieSlotFiles(db, row.identity_id, slotKey)
        : (aggregate?.editions.flatMap((e) => e.files.filter((f) => f.missing_since === null)) ??
          []);
    const hasFile = files.length > 0;
    const sizeOnDisk = files.reduce((sum, f) => sum + Number(f.size_bytes ?? 0), 0);
    const qualityProfileId = row.monitor_policy
      ? await qualityProfileNumericIdFor(db, row.monitor_policy)
      : await defaultProfileCompatId();
    const folderName = row.year != null ? `${row.title} (${row.year})` : row.title;
    const monitored = (await moviePersonaMonitoring(db, [row], slotKey)).get(row.identity_id) ?? false;
    return {
      id,
      title: row.title,
      originalTitle: row.title,
      sortTitle: row.sort_title,
      year: row.year ?? 0,
      tmdbId,
      imdbId: imdbId ?? undefined,
      titleSlug: tmdbId ? String(tmdbId) : String(id),
      status: MOVIE_STATUS_MAP[row.status],
      minimumAvailability: MINIMUM_AVAILABILITY_TO_RADARR[row.minimum_availability],
      monitored,
      hasFile,
      isAvailable: compatIsAvailable(
        row,
        hasFile,
        availability ?? (await loadMovieAvailability(db, [row.identity_id]))
      ),
      sizeOnDisk,
      qualityProfileId,
      rootFolderPath: options.libraryRoots.movie,
      folderName,
      path: `${options.libraryRoots.movie}/${folderName}`,
      added: row.added_at,
      tags: await tagsFor(db, ref),
      ...(hasFile
        ? {
            movieFileId: id,
            movieFile: { movieId: id, ...compatFileDto(id, files[0]!) },
          }
        : {}),
    };
  }

  /** C3/H6: which of these episodes have a LIVE file in a given representation slot (ONE batched query). */
  async function fulfilledEpisodesInSlot(
    database: Db,
    episodeIds: string[],
    slotKey: string
  ): Promise<Map<string, string>> {
    if (episodeIds.length === 0) return new Map();
    const rows = await database
      .selectFrom("episode_representations")
      .innerJoin(
        "episode_representation_files",
        "episode_representation_files.representation_id",
        "episode_representations.id"
      )
      .innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id")
      .select(["episode_representations.episode_identity_id as eid", "file_assets.id as fid"])
      .where("episode_representations.slot_key", "=", slotKey)
      .where("episode_representations.episode_identity_id", "in", episodeIds)
      .where("file_assets.missing_since", "is", null)
      .execute();
    return new Map(rows.map((r) => [r.eid, r.fid]));
  }

  async function seriesDto(
    identityId: string,
    slotKey: string | null = null
  ): Promise<Record<string, unknown> | null> {
    const aggregate = await series.get(identityId);
    if (!aggregate) return null;
    const ref = `series:${identityId}`;
    const id = await numericIdFor(db, ref);
    const tvdbRaw = await providerRefFor(db, identityId, "tvdb", "series");
    const tvdbId = tvdbRaw ? Number(tvdbRaw) : 0;
    const qualityProfileId = await defaultProfileCompatId();
    // C3/H6: for a multi-representation series a persona reports fulfillment for ITS OWN slot only,
    // so HD and UHD Sonarr instances see independent wanted/missing/fulfilled state. Single-
    // representation series fall back to any-file (both personas identical).
    const allEpisodeIds = aggregate.seasons.flatMap((s) => s.episodes.map((e) => e.identityId));
    const seriesRow = await db
      .selectFrom("series")
      .select(["identity_id", "representation_profile_id", "monitored"])
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    const filledInSlot =
      slotKey && (await personaProfileId(db, seriesRow?.representation_profile_id ?? null, slotKey))
        ? await fulfilledEpisodesInSlot(db, allEpisodeIds, slotKey)
        : null;
    const personaMonitored = seriesRow ? (await seriesPersonaMonitoring(db, [seriesRow], slotKey)).get(identityId) : aggregate.monitored;
    const hasFile = (e: { identityId: string; files: unknown[] }): boolean =>
      filledInSlot ? filledInSlot.has(e.identityId) : e.files.length > 0;
    const seasonMonitoring=await seriesPersonaSeasons(db,identityId,slotKey,aggregate.seasons);
    const seasons = aggregate.seasons.map((s) => {
      const total = s.episodes.length;
      const withFile = s.episodes.filter((e) => hasFile(e)).length;
      return {
        seasonNumber: s.seasonNumber,
        monitored: seasonMonitoring.get(s.seasonNumber) ?? false,
        statistics: {
          episodeFileCount: withFile,
          episodeCount: total,
          totalEpisodeCount: total,
          percentOfEpisodes: total > 0 ? (withFile / total) * 100 : 0,
        },
      };
    });
    const totalEpisodes = aggregate.seasons.reduce((n, s) => n + s.episodes.length, 0);
    const episodeFiles = aggregate.seasons.reduce(
      (n, s) => n + s.episodes.filter((e) => hasFile(e)).length,
      0
    );
    return {
      id,
      title: aggregate.title,
      sortTitle: aggregate.sortTitle,
      year: aggregate.year ?? 0,
      tvdbId,
      titleSlug: tvdbId ? String(tvdbId) : String(id),
      status: aggregate.status === "ended" ? "ended" : "continuing",
      monitored: personaMonitored,
      monitorNewItems: "all",
      seasonFolder: true,
      seriesType: "standard",
      languageProfileId: 1,
      qualityProfileId,
      rootFolderPath: options.libraryRoots.series,
      path: `${options.libraryRoots.series}/${aggregate.title}`,
      added: nowIso(),
      tags: await tagsFor(db, ref),
      seasons,
      statistics: {
        seasonCount: aggregate.seasons.length,
        episodeFileCount: episodeFiles,
        episodeCount: totalEpisodes,
        totalEpisodeCount: totalEpisodes,
        percentOfEpisodes: totalEpisodes > 0 ? (episodeFiles / totalEpisodes) * 100 : 0,
      },
    };
  }

  /**
   * H-scale — the FULL Sonarr series list built with a bounded, batched set of queries instead of a
   * per-series aggregate (the old `Promise.all(rows.map(seriesDto))` was O(series) DB round-trips and
   * fell over on a large library). This issues a constant number of GROUP BY / IN queries regardless
   * of library size: series, seasons, per-(series,season) episode + file counts, tvdb aliases, tags,
   * and numeric ids are each loaded once, then DTOs are assembled in memory.
   */
  async function seriesListDtos(slotKey: string | null): Promise<Record<string, unknown>[]> {
    const seriesRows = await db.selectFrom("series").selectAll().orderBy("sort_title").execute();
    if (seriesRows.length === 0) return [];
    const ids = seriesRows.map((r) => r.identity_id);
    const personaMonitored = await seriesPersonaMonitoring(db, seriesRows, slotKey);
    const seasonSelections = await readSeriesSlotSeasons(db,ids);
    const refs = ids.map((id) => `series:${id}`);

    // one query each — never per series
    const numericIds = await numericIdsFor(db, refs);
    const seasons = await db
      .selectFrom("seasons")
      .select(["series_identity_id", "season_number", "monitored"])
      .where("series_identity_id", "in", ids)
      .execute();
    const epCounts = await db
      .selectFrom("episodes")
      .select((eb) => ["series_identity_id", "season_number", eb.fn.countAll<number>().as("n")])
      .where("series_identity_id", "in", ids)
      .groupBy(["series_identity_id", "season_number"])
      .execute();
    // any-file counts (single-representation series)
    const anyFileCounts = await db
      .selectFrom("episodes")
      .innerJoin(
        "episode_file_mappings",
        "episode_file_mappings.episode_identity_id",
        "episodes.identity_id"
      )
      .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
      .select((eb) => [
        "episodes.series_identity_id as sid",
        "episodes.season_number as sn",
        eb.fn.count<number>("episodes.identity_id").distinct().as("n"),
      ])
      .where("episodes.series_identity_id", "in", ids)
      .where("file_assets.missing_since", "is", null)
      .groupBy(["episodes.series_identity_id", "episodes.season_number"])
      .execute();
    // per-slot file counts (multi-representation series) — only when a persona slot is in play
    const slotFileCounts = slotKey
      ? await db
          .selectFrom("episodes")
          .innerJoin("episode_representations", (j) =>
            j
              .onRef("episode_representations.episode_identity_id", "=", "episodes.identity_id")
              .on("episode_representations.slot_key", "=", slotKey)
          )
          .innerJoin(
            "episode_representation_files",
            "episode_representation_files.representation_id",
            "episode_representations.id"
          )
          .innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id")
          .select((eb) => [
            "episodes.series_identity_id as sid",
            "episodes.season_number as sn",
            eb.fn.count<number>("episodes.identity_id").distinct().as("n"),
          ])
          .where("episodes.series_identity_id", "in", ids)
          .where("file_assets.missing_since", "is", null)
          .groupBy(["episodes.series_identity_id", "episodes.season_number"])
          .execute()
      : [];
    const tvdbAliases = await db
      .selectFrom("external_aliases")
      .select(["identity_id", "value"])
      .where("provider", "=", "tvdb")
      .where("namespace", "=", "series")
      .where("identity_id", "in", ids)
      .execute();
    const tagsByRef = await tagsForMany(db, refs); // one query, not one per series

    const qualityProfileId = await defaultProfileCompatId();
    const key = (sid: string, sn: number) => `${sid}:${sn}`;
    const epByKey = new Map(
      epCounts.map((r) => [key(r.series_identity_id, r.season_number), Number(r.n)])
    );
    const anyFileByKey = new Map(anyFileCounts.map((r) => [key(r.sid, r.sn), Number(r.n)]));
    const slotFileByKey = new Map(slotFileCounts.map((r) => [key(r.sid, r.sn), Number(r.n)]));
    const seasonsBySeries = new Map<string, { season_number: number; monitored: number }[]>();
    for (const s of seasons) {
      const list = seasonsBySeries.get(s.series_identity_id) ?? [];
      list.push(s);
      seasonsBySeries.set(s.series_identity_id, list);
    }
    const tvdbBySeries = new Map(tvdbAliases.map((a) => [a.identity_id, Number(a.value)]));

    const scopedProfiles = await personaScopedProfileIds(db, slotKey);
    return Promise.all(
      seriesRows.map(async (row) => {
        const sid = row.identity_id;
        const multiRep = row.representation_profile_id !== null && scopedProfiles.has(row.representation_profile_id);
        const fileByKey = multiRep && slotKey ? slotFileByKey : anyFileByKey;
        const seasonList = (seasonsBySeries.get(sid) ?? []).sort(
          (a, b) => a.season_number - b.season_number
        );
        let totalEpisodes = 0;
        let episodeFiles = 0;
        const seasonDtos = seasonList.map((s) => {
          const total = epByKey.get(key(sid, s.season_number)) ?? 0;
          const withFile = fileByKey.get(key(sid, s.season_number)) ?? 0;
          totalEpisodes += total;
          episodeFiles += withFile;
          return {
            seasonNumber: s.season_number,
            monitored: s.monitored === 1 && (slotKey ? (seasonSelections.get(sid)?.get(slotKey)?.get(s.season_number) ?? personaMonitored.get(sid) ?? false) : true),
            statistics: {
              episodeFileCount: withFile,
              episodeCount: total,
              totalEpisodeCount: total,
              percentOfEpisodes: total > 0 ? (withFile / total) * 100 : 0,
            },
          };
        });
        const id = numericIds.get(`series:${sid}`)!;
        const tvdbId = tvdbBySeries.get(sid) ?? 0;
        return {
          id,
          title: row.title,
          sortTitle: row.sort_title,
          year: row.year ?? 0,
          tvdbId,
          titleSlug: tvdbId ? String(tvdbId) : String(id),
          status: row.status === "ended" ? "ended" : "continuing",
          monitored: personaMonitored.get(row.identity_id) ?? false,
          monitorNewItems: "all",
          seasonFolder: true,
          seriesType: "standard",
          languageProfileId: 1,
          qualityProfileId,
          rootFolderPath: options.libraryRoots.series,
          path: `${options.libraryRoots.series}/${row.title}`,
          added: nowIso(),
          tags: tagsByRef.get(`series:${sid}`) ?? [],
          seasons: seasonDtos,
          statistics: {
            seasonCount: seasonList.length,
            episodeFileCount: episodeFiles,
            episodeCount: totalEpisodes,
            totalEpisodeCount: totalEpisodes,
            percentOfEpisodes: totalEpisodes > 0 ? (episodeFiles / totalEpisodes) * 100 : 0,
          },
        };
      })
    );
  }

  // ---- persona plugin ------------------------------------------------------

  function persona(kind: "radarr" | "sonarr", variant: PersonaVariant & { suffix: string }) {
    const scope = `compat:${kind}${variant.suffix}` as TokenScope;
    return async (instance: FastifyInstance): Promise<void> => {
      instance.addHook("onRequest", async (req) => {
        const token = await validateToken(db, rawApiKey(req), scope, req.ip);
        if (!token) {
          throw new AppError(
            ErrorCode.UNAUTHENTICATED,
            applicationMessage("apiMessage.persona_invalid_api_key_bed186fcfd", {
              apiValue0: `${kind}`,
            }),
            401
          );
        }
      });

      instance.get("/api/v3/system/status", { schema: { hide: true } }, async () => ({
        appName: kind === "radarr" ? "Radarr" : "Sonarr",
        instanceName: `Mediarr (${kind}${variant.suffix} / ${variant.label})`,
        version: kind === "radarr" ? "5.19.3.0" : "4.0.10.0",
        buildTime: "2026-01-01T00:00:00Z",
        isDocker: true,
        authentication: "apikey",
        urlBase: `/compat/${kind}${variant.suffix}`,
        mediarr: true,
      }));

      const profileHandler = async () => variant.suffix === "-library"
        ? (kind === "radarr"
            ? radarrLibraryQualityProfiles(db, options.libraryRoots.movie)
            : sonarrLibraryQualityProfiles(db, options.libraryRoots.series))
        : qualityProfileDtos(db);
      instance.get("/api/v3/qualityProfile", { schema: { hide: true } }, profileHandler);
      instance.get("/api/v3/qualityprofile", { schema: { hide: true } }, profileHandler);

      instance.get("/api/v3/rootfolder", { schema: { hide: true } }, async () => {
        const base = kind === "radarr" ? options.libraryRoots.movie : options.libraryRoots.series;
        const root = variant.slotKey === "2160p" ? `${base}-4k` : base;
        return [rootFolderDto(await numericIdFor(db, `root:${kind}${variant.suffix}`), root)];
      });

      instance.get("/api/v3/tag", { schema: { hide: true } }, async () => listTags(db));
      // D13: a missing body is the caller's error — createTag/renameTag validate the label (400);
      // never a 500 from destructuring an absent body.
      const tagLabel = (body: unknown): string =>
        (body as { label?: unknown } | null | undefined)?.label as string;
      instance.post("/api/v3/tag", { schema: { hide: true } }, async (req, reply) => {
        const label = tagLabel(req.body);
        reply.code(201);
        return createTag(db, label);
      });
      instance.put("/api/v3/tag/:id", { schema: { hide: true } }, async (req) => {
        const { id } = req.params as { id: string };
        return renameTag(db, Number(id), tagLabel(req.body));
      });

      instance.get("/api/v3/queue", { schema: { hide: true } }, async () => {
        const rows = await db
          .selectFrom("grabs")
          .selectAll()
          .where("status", "in", ["sent", "downloading"])
          .execute();
        const wanted = rows.filter((r) =>
          kind === "radarr"
            ? r.resource_ref?.startsWith("movie:")
            : r.resource_ref?.startsWith("episode:") || r.resource_ref?.startsWith("season:")
        );
        // D15: one batched id lookup/allocation for the whole queue, not two per grab
        const queueIds = await numericIdsFor(db, [
          ...wanted.map((r) => `grab:${r.id}`),
          ...(kind === "radarr"
            ? wanted.flatMap((r) => (r.resource_ref ? [r.resource_ref] : []))
            : []),
        ]);
        const records = wanted.map((r) => ({
          id: queueIds.get(`grab:${r.id}`)!,
          title: r.release_title,
          size: 0,
          sizeleft: 0,
          timeleft: "00:00:00",
          estimatedCompletionTime: null,
          status: r.status === "sent" ? "queued" : "downloading",
          trackedDownloadStatus: "ok",
          trackedDownloadState: "downloading",
          downloadId: r.external_client_job_id ?? "",
          downloadClient: "",
          indexer: "",
          protocol: "torrent",
          ...(kind === "radarr" && r.resource_ref
            ? { movieId: queueIds.get(r.resource_ref)! }
            : {}),
        }));
        return { page: 1, pageSize: records.length, totalRecords: records.length, records };
      });

      if (kind === "radarr") registerRadarr(instance, variant);
      else registerSonarr(instance, variant);
    };
  }

  // ---- Radarr persona ------------------------------------------------------

  function registerRadarr(
    instance: FastifyInstance,
    variant: PersonaVariant & { suffix: string }
  ): void {
    /** Batched listing: a Seerr scan of a 10k library must run a handful of queries, not 40k. */
    instance.get("/api/v3/movie", { schema: { hide: true } }, async () => {
      const rows = await db.selectFrom("movies").selectAll().orderBy("sort_title").execute();
      const refs = rows.map((r) => `movie:${r.identity_id}`);
      const ids = await numericIdsFor(db, refs);
      const aliases = await db
        .selectFrom("external_aliases")
        .select(["identity_id", "value"])
        .where("provider", "=", "tmdb")
        .where("namespace", "=", "movie")
        .execute();
      const tmdbByIdentity = new Map(aliases.map((a) => [a.identity_id, a.value]));
      // any-file sizes (single-representation movies, and every movie for a slot-less persona)
      const files = await db
        .selectFrom("movie_editions")
        .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
        .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
        .select(["movie_editions.movie_identity_id", "file_assets.size_bytes"])
        .where("file_assets.missing_since", "is", null)
        .execute();
      const filesByIdentity = new Map<string, number>();
      for (const f of files) {
        filesByIdentity.set(
          f.movie_identity_id,
          (filesByIdentity.get(f.movie_identity_id) ?? 0) + Number(f.size_bytes ?? 0)
        );
      }
      // D9/V3-C3: a persona with a representation slot reports hasFile/size for ITS OWN slot on a
      // multi-representation movie — the same rule as movieDto, loaded in ONE query for the list.
      const slotKey = variant.slotKey;
      const slotFilesByIdentity = new Map<string, number>();
      const scopedProfiles = await personaScopedProfileIds(db, slotKey);
      const scopedRow = (row: { representation_profile_id: string | null }) =>
        row.representation_profile_id !== null && scopedProfiles.has(row.representation_profile_id);
      if (slotKey && rows.some(scopedRow)) {
        const slotFiles = await db
          .selectFrom("movie_editions")
          .innerJoin(
            "movie_representations",
            "movie_representations.edition_id",
            "movie_editions.id"
          )
          .innerJoin(
            "movie_representation_files",
            "movie_representation_files.representation_id",
            "movie_representations.id"
          )
          .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
          .select(["movie_editions.movie_identity_id", "file_assets.size_bytes"])
          .where("movie_representations.slot_key", "=", slotKey)
          .where("file_assets.missing_since", "is", null)
          .execute();
        for (const f of slotFiles) {
          slotFilesByIdentity.set(
            f.movie_identity_id,
            (slotFilesByIdentity.get(f.movie_identity_id) ?? 0) + Number(f.size_bytes ?? 0)
          );
        }
      }
      const defaultProfile = await defaultProfileCompatId();
      const profileIds = await qualityProfileNumericIdsFor(db, [
        ...new Set(rows.map((row) => row.monitor_policy).filter((p): p is string => Boolean(p))),
      ]);
      const tagsByRef = await tagsForMany(db, refs);
      const availability = await loadMovieAvailability(
        db,
        rows.map((row) => row.identity_id)
      );
      const monitoring = await moviePersonaMonitoring(db, rows, slotKey);
      return rows.map((row) => {
        const tmdbRaw = tmdbByIdentity.get(row.identity_id);
        const tmdbId = tmdbRaw ? Number(tmdbRaw) : 0;
        const sizes =
          slotKey && scopedRow(row) ? slotFilesByIdentity : filesByIdentity;
        const hasFile = sizes.has(row.identity_id);
        const ref = `movie:${row.identity_id}`;
        const id = ids.get(ref)!;
        const folderName = row.year != null ? `${row.title} (${row.year})` : row.title;
        return {
          id,
          title: row.title,
          sortTitle: row.sort_title,
          year: row.year ?? 0,
          tmdbId,
          titleSlug: tmdbId ? String(tmdbId) : String(id),
          status: MOVIE_STATUS_MAP[row.status],
          minimumAvailability: MINIMUM_AVAILABILITY_TO_RADARR[row.minimum_availability],
          monitored: monitoring.get(row.identity_id) ?? false,
          hasFile,
          isAvailable: compatIsAvailable(row, hasFile, availability),
          sizeOnDisk: sizes.get(row.identity_id) ?? 0,
          qualityProfileId:
            (row.monitor_policy ? profileIds.get(row.monitor_policy) : undefined) ?? defaultProfile,
          rootFolderPath: options.libraryRoots.movie,
          folderName,
          path: `${options.libraryRoots.movie}/${folderName}`,
          added: row.added_at,
          tags: tagsByRef.get(ref) ?? [],
        };
      });
    });

    instance.get("/api/v3/movie/lookup", { schema: { hide: true } }, async (req) => {
      const term = String((req.query as { term?: string }).term ?? "");
      const match = /^tmdb:(\d+)$/.exec(term.trim());
      if (!match) return [];
      const tmdbId = match[1]!;
      const identityId = await identityForProviderRef(db, "tmdb", "movie", tmdbId);
      if (identityId) {
        const row = await db
          .selectFrom("movies")
          .selectAll()
          .where("identity_id", "=", identityId)
          .executeTakeFirst();
        if (row) return [await movieDto(row, variant.slotKey)];
      }
      // Not in library: a non-empty stub (id 0) — Seerr branches add-vs-update on `id` and
      // supplies its own metadata in the add payload, so stub fields never propagate.
      return [
        {
          id: 0,
          tmdbId: Number(tmdbId),
          title: "",
          titleSlug: tmdbId,
          year: 0,
          monitored: false,
          hasFile: false,
          isAvailable: false,
        },
      ];
    });

    instance.get("/api/v3/movie/:id", { schema: { hide: true } }, async (req) => {
      const ref = await refForNumericId(db, Number((req.params as { id: string }).id));
      if (!ref?.startsWith("movie:"))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.movie_not_found_1e2b8a733c"),
          404
        );
      const row = await db
        .selectFrom("movies")
        .selectAll()
        .where("identity_id", "=", ref.slice("movie:".length))
        .executeTakeFirst();
      if (!row)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.movie_not_found_1e2b8a733c"),
          404
        );
      return movieDto(row, variant.slotKey);
    });

    instance.post("/api/v3/movie", { schema: { hide: true } }, async (req, reply) => {
      const body = req.body as {
        title: string;
        rootFolderPath?: string;
        year?: number;
        tmdbId: number;
        qualityProfileId?: number;
        monitored?: boolean;
        minimumAvailability?: string;
        tags?: number[];
        addOptions?: { searchForMovie?: boolean };
      };
      const tmdbId = String(body.tmdbId);
      const minimumAvailability = minimumAvailabilityFromRadarr(body.minimumAvailability);
      const added = await withRepresentationWrite(db, async (trx) => {
        const profileId =
          body.qualityProfileId == null
            ? null
            : await resolveCompatQualityProfile(trx, body.qualityProfileId);
        await lockQualityProfileReferences(trx, [profileId]);
        const pin = variant.suffix === "-library"
          ? await reviewLibraryIntake(trx, body, profileId, options.libraryRoots.movie) : null;
        let identityId = await identityForProviderRef(trx, "tmdb", "movie", tmdbId);
        if (pin && identityId)
          throw new AppError(ErrorCode.CONFLICT, "The reviewed movie already exists.", 409);
        if (!identityId) {
          identityId = await new MovieRepository(trx).create({
            title: body.title,
            ...(body.year !== undefined ? { year: body.year } : {}),
            monitored: body.monitored !== false,
          });
          const alias = await new IdentityRepository(trx).setExternalAlias(identityId, {
            provider: "tmdb",
            namespace: "movie",
            value: tmdbId,
          });
          if (pin && alias.conflictId)
            throw new AppError(ErrorCode.CONFLICT, "The reviewed TMDB movie now has another owner.", 409);
          if (minimumAvailability)
            await trx
              .updateTable("movies")
              .set({ minimum_availability: minimumAvailability })
              .where("identity_id", "=", identityId)
              .execute();
        }
        const ref = `movie:${identityId}`;
        if (variant.suffix === "-library")
          await bindRadarrLibraryProfile(trx, identityId, profileId, options.libraryRoots.movie, body.rootFolderPath);
        if (profileId !== null) {
          await trx
            .updateTable("movies")
            .set({ monitor_policy: profileId, updated_at: nowIso() })
            .where("identity_id", "=", identityId)
            .execute();
        }
        if (body.tags) await setTags(trx, ref, body.tags);
        await setMoviePersonaMonitoring(trx, identityId, variant, body.monitored !== false, true);
        if (pin) await pin(ref);
        const event = await new EventLog(trx).append("compat.movie.added", {
          correlationId: req.id,
          resourceRef: ref,
          payload: {
            title: body.title,
            tmdbId: body.tmdbId,
            via: `radarr${variant.suffix}-compat`,
            representation: variant.slotKey,
          },
        });
        return { identityId, ref, event };
      });
      const { identityId, ref } = added;
      await publishCompatEvent(added.event);
      if (body.addOptions?.searchForMovie) {
        if (variant.suffix === "-library")
          await requestLibraryMovieSearch(ref, req.id);
        else await enqueueSearch(ref, req.id, variant.slotKey);
      }
      const row = await db
        .selectFrom("movies")
        .selectAll()
        .where("identity_id", "=", identityId)
        .executeTakeFirstOrThrow();
      reply.code(201);
      return movieDto(row, variant.slotKey);
    });

    instance.put("/api/v3/movie", { schema: { hide: true } }, async (req) => {
      const body = req.body as {
        id: number;
        rootFolderPath?: string;
        monitored?: boolean;
        qualityProfileId?: number;
        minimumAvailability?: string;
        tags?: number[];
        addOptions?: { searchForMovie?: boolean };
      };
      const minimumAvailability = minimumAvailabilityFromRadarr(body.minimumAvailability);
      const changed = await withRepresentationWrite(db, async (trx) => {
        const ref = await refForNumericId(trx, body.id);
        if (!ref?.startsWith("movie:"))
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.movie_not_found_1e2b8a733c"),
            404
          );
        const identityId = ref.slice("movie:".length);
        const current = await trx
          .selectFrom("movies")
          .select(["identity_id", "minimum_availability", "monitor_policy"])
          .where("identity_id", "=", identityId)
          .executeTakeFirst();
        if (!current)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.movie_not_found_1e2b8a733c"),
            404
          );
        const updates: {
          monitored?: number;
          monitor_policy?: string | null;
          minimum_availability?: MovieMinimumAvailability;
        } = {};
        if (variant.suffix === "-library") {
          const quality = body.qualityProfileId === undefined
            ? current.monitor_policy : await resolveCompatQualityProfile(trx, body.qualityProfileId);
          await bindRadarrLibraryProfile(trx, identityId, quality, options.libraryRoots.movie, body.rootFolderPath);
        }
        if (body.monitored !== undefined) await setMoviePersonaMonitoring(trx, identityId, variant, body.monitored);
        // A legacy movie is reported as "released"; a client echoing that value back is a
        // round trip, not a choice, so it keeps its pre-0131 rule. Any other value is explicit.
        if (
          minimumAvailability &&
          !(current.minimum_availability === "legacy_status" && minimumAvailability === "released")
        )
          updates.minimum_availability = minimumAvailability;
        if (body.qualityProfileId != null) {
          const profileId = await resolveCompatQualityProfile(trx, body.qualityProfileId);
          await lockQualityProfileReferences(trx, [profileId]);
          updates.monitor_policy = profileId;
        }
        if (Object.keys(updates).length > 0) {
          await trx
            .updateTable("movies")
            .set({ ...updates, updated_at: nowIso() })
            .where("identity_id", "=", identityId)
            .execute();
        }
        if (body.tags) await setTags(trx, ref, body.tags);
        return { identityId, ref };
      });
      const { identityId, ref } = changed;
      if (body.addOptions?.searchForMovie) await enqueueSearch(ref, req.id, variant.slotKey);
      const row = await db
        .selectFrom("movies")
        .selectAll()
        .where("identity_id", "=", identityId)
        .executeTakeFirstOrThrow();
      return movieDto(row, variant.slotKey);
    });

    instance.delete("/api/v3/movie/:id", { schema: { hide: true } }, async (req) => {
      const ref = await refForNumericId(db, Number((req.params as { id: string }).id));
      if (!ref?.startsWith("movie:"))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.movie_not_found_1e2b8a733c"),
          404
        );
      const identityId = ref.slice("movie:".length);
      const deleteFiles = String((req.query as { deleteFiles?: string }).deleteFiles) === "true";
      // C1/B6: the destructive delete crosses the guarded command boundary (Safe Mode → plan-only,
      // NO filesystem mutation; deny-all → refused). V3-C3: on a multi-representation movie this
      // persona deletes ONLY its own slot (Radarr-4K → UHD file) and preserves HD.
      const multiRepMovie = await personaProfileId(db, (
        await db
          .selectFrom("movies")
          .select("representation_profile_id")
          .where("identity_id", "=", identityId)
          .executeTakeFirst()
      )?.representation_profile_id ?? null, variant.slotKey);
      const representationSlot = variant.slotKey && multiRepMovie ? variant.slotKey : null;
      const result = await runtime.commands.deleteMovie(
        identityId,
        {
          deleteFiles,
          ...(variant.slotKey && multiRepMovie ? { representationSlot: variant.slotKey } : {}),
          tombstoneDetail: representationSlot
            ? `Deleted through ${variant.label} representation`
            : "Deleted through Radarr compatibility API",
        },
        req.id
      );
      if (result.status === "reconciliation_required") {
        throw new AppError(
          ErrorCode.CONFLICT,
          result.reason ?? "some files could not be removed; library entry kept",
          409
        );
      }
      // plan-only (Safe Mode) still returns 200 to the portal but nothing was mutated on disk.
      return {};
    });

    instance.post("/api/v3/command", { schema: { hide: true } }, async (req, reply) => {
      const body = req.body as { name: string; movieIds?: number[] };
      if (variant.suffix === "-library") {
        if (body?.name !== "MoviesSearch" || !Array.isArray(body.movieIds) ||
            body.movieIds.length !== 1 || !Number.isSafeInteger(body.movieIds[0]))
          throw new AppError(ErrorCode.VALIDATION_FAILED, "Select one movie for a library search.", 400);
        const ref = await refForNumericId(db, body.movieIds[0]!);
        if (!ref?.startsWith("movie:"))
          throw new AppError(ErrorCode.NOT_FOUND, "Movie not found.", 404);
        await requestLibraryMovieSearch(ref, req.id);
        reply.code(201);
        return { id: 1, name: body.name, status: "queued" };
      }
      if (body.name === "MoviesSearch" && body.movieIds) {
        for (const id of body.movieIds) {
          const ref = await refForNumericId(db, id);
          if (ref?.startsWith("movie:")) await enqueueSearch(ref, req.id, variant.slotKey);
        }
      }
      reply.code(201);
      return { id: 1, name: body.name, status: "queued" };
    });
  }

  // ---- Sonarr persona ------------------------------------------------------

  function registerSonarr(
    instance: FastifyInstance,
    variant: PersonaVariant & { suffix: string }
  ): void {
    instance.get("/api/v3/languageprofile", { schema: { hide: true } }, async () => [
      { id: 1, name: "Any", upgradeAllowed: false, cutoff: { id: 1, name: "Any" }, languages: [] },
    ]);

    instance.get("/api/v3/series", { schema: { hide: true } }, async () => {
      // H-scale: bounded/batched — a constant number of queries, not one aggregate per series.
      return seriesListDtos(variant.slotKey);
    });

    instance.get("/api/v3/series/lookup", { schema: { hide: true } }, async (req) => {
      const term = String((req.query as { term?: string }).term ?? "");
      const match = /^tvdb:([1-9]\d*)$/.exec(term.trim());
      if (!match || !Number.isSafeInteger(Number(match[1]))) return [];
      const tvdbId = match[1]!;
      const identityId = await identityForProviderRef(db, "tvdb", "series", tvdbId);
      if (identityId) {
        const dto = await seriesDto(identityId, variant.slotKey);
        if (dto) return [dto];
      }
      return [await freshCompatSeriesLookup(runtime, tvdbId)];
    });

    instance.get("/api/v3/series/:id", { schema: { hide: true } }, async (req) => {
      const ref = await refForNumericId(db, Number((req.params as { id: string }).id));
      if (!ref?.startsWith("series:"))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      const dto = await seriesDto(ref.slice("series:".length), variant.slotKey);
      if (!dto)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      return dto;
    });

    instance.post("/api/v3/series", { schema: { hide: true } }, async (req, reply) => {
      const body = req.body as {
        title: string;
        rootFolderPath?: string;
        year?: number;
        tvdbId: number;
        qualityProfileId?: number;
        monitored?: boolean;
        seasons?: { seasonNumber: number; monitored: boolean }[];
        tags?: number[];
        addOptions?: { searchForMissingEpisodes?: boolean };
      };
      const tvdbId = String(body.tvdbId);
      const added = await withRepresentationWrite(db, async (trx) => {
        const profileId =
          body.qualityProfileId == null
            ? null
            : await resolveCompatQualityProfile(trx, body.qualityProfileId);
        await lockQualityProfileReferences(trx, [profileId]);
        let identityId = await identityForProviderRef(trx, "tvdb", "series", tvdbId);
        if (!identityId) {
          const transactionSeries = new SeriesRepository(trx);
          identityId = await transactionSeries.create({
            title: body.title,
            ...(body.year !== undefined ? { year: body.year } : {}),
            monitored: body.monitored !== false,
          });
          await new IdentityRepository(trx).setExternalAlias(identityId, {
            provider: "tvdb",
            namespace: "series",
            value: tvdbId,
          });
          if (body.qualityProfileId != null)
            await applySeriesCompatQualityProfile(trx, identityId, body.qualityProfileId);
          for (const s of body.seasons ?? [])
            await transactionSeries.addSeason(identityId, s.seasonNumber, s.monitored);
        } else {
          if (body.qualityProfileId != null)
            await applySeriesCompatQualityProfile(trx, identityId, body.qualityProfileId);
          const assigned = await trx.selectFrom("series").select("representation_profile_id").where("identity_id", "=", identityId).executeTakeFirstOrThrow();
          if (!variant.slotKey || (await personaProfileId(trx, assigned.representation_profile_id, variant.slotKey)) === null) for (const s of body.seasons ?? []) {
            await trx
              .updateTable("seasons")
              .set({ monitored: s.monitored ? 1 : 0 })
              .where("series_identity_id", "=", identityId)
              .where("season_number", "=", s.seasonNumber)
              .execute();
          }
        }
        const ref = `series:${identityId}`;
        if (variant.suffix === "-library")
          await bindSonarrLibraryProfile(trx, identityId, profileId, options.libraryRoots.series, body.rootFolderPath);
        if (body.tags) await setTags(trx, ref, body.tags);
        await setSeriesPersonaMonitoring(trx, identityId, variant, body.monitored !== false, true, body.seasons);
        const event = await new EventLog(trx).append("compat.series.added", {
          correlationId: req.id,
          resourceRef: ref,
          payload: {
            title: body.title,
            tvdbId: body.tvdbId,
            via: `sonarr${variant.suffix}-compat`,
            representation: variant.slotKey,
          },
        });
        return { identityId, ref, event };
      });
      const { identityId } = added;
      await publishCompatEvent(added.event);
      if (body.addOptions?.searchForMissingEpisodes) {
        for (const s of body.seasons ?? []) {
          if (s.monitored)
            await enqueueSearch(`season:${identityId}:${s.seasonNumber}`, req.id, variant.slotKey);
        }
      }
      const dto = await seriesDto(identityId, variant.slotKey);
      reply.code(201);
      return dto;
    });

    instance.put("/api/v3/series", { schema: { hide: true } }, async (req) => {
      const body = req.body as {
        id: number;
        monitored?: boolean;
        tags?: number[];
        seasons?: { seasonNumber: number; monitored: boolean }[];
      };
      const ref = await refForNumericId(db, body.id);
      if (!ref?.startsWith("series:"))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      const identityId = ref.slice("series:".length);
      await withRepresentationWrite(db, async trx => {
        if (body.monitored !== undefined || body.seasons !== undefined) await setSeriesPersonaMonitoring(trx, identityId, variant, body.monitored ?? true, false, body.seasons);
        const owner = await trx.selectFrom("series").select("representation_profile_id").where("identity_id", "=", identityId).executeTakeFirstOrThrow();
        // Scoped persona wishes cannot globally disable seasons used by its sibling.
        if (!variant.slotKey || (await personaProfileId(trx, owner.representation_profile_id, variant.slotKey)) === null) for (const s of body.seasons ?? []) {
          await trx.updateTable("seasons").set({ monitored: s.monitored ? 1 : 0 }).where("series_identity_id", "=", identityId).where("season_number", "=", s.seasonNumber).execute();
        }
        if (body.tags) await setTags(trx, ref, body.tags);
      });
      const dto = await seriesDto(identityId, variant.slotKey);
      return dto;
    });

    instance.delete("/api/v3/series/:id", { schema: { hide: true } }, async (req) => {
      const ref = await refForNumericId(db, Number((req.params as { id: string }).id));
      if (!ref?.startsWith("series:"))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      const identityId = ref.slice("series:".length);
      const deleteFiles = String((req.query as { deleteFiles?: string }).deleteFiles) === "true";
      // C1/B6 through the guarded command boundary. C3/H6: on a multi-representation series this
      // persona deletes ONLY its own slot (UHD persona → UHD files) and preserves the other's.
      const multiRep = await personaProfileId(db, (
        await db
          .selectFrom("series")
          .select("representation_profile_id")
          .where("identity_id", "=", identityId)
          .executeTakeFirst()
      )?.representation_profile_id ?? null, variant.slotKey);
      const representationSlot = variant.slotKey && multiRep ? variant.slotKey : null;
      const result = await runtime.commands.deleteSeries(
        identityId,
        {
          deleteFiles,
          ...(variant.slotKey && multiRep ? { representationSlot: variant.slotKey } : {}),
          tombstoneDetail: representationSlot
            ? `Deleted through ${variant.label} representation`
            : "Deleted through Sonarr compatibility API",
        },
        req.id
      );
      if (result.status === "reconciliation_required") {
        throw new AppError(
          ErrorCode.CONFLICT,
          result.reason ?? "some files could not be removed; library entry kept",
          409
        );
      }
      return {};
    });

    instance.get("/api/v3/episode", { schema: { hide: true } }, async (req) => {
      const query = req.query as { seriesId?: string; includeEpisodeFile?: string };
      const seriesCompatId = Number(query.seriesId);
      const includeFile = query.includeEpisodeFile === "true";
      const ref = await refForNumericId(db, seriesCompatId);
      if (!ref?.startsWith("series:")) return [];
      const seriesIdentityId = ref.slice("series:".length);
      const aggregate = await series.get(seriesIdentityId);
      if (!aggregate) return [];
      const flat = aggregate.seasons.flatMap((s) => s.episodes);
      // C3/H6: this persona reports hasFile for ITS representation slot on a multi-representation series
      const seriesRow = await db
        .selectFrom("series")
        .select("representation_profile_id")
        .where("identity_id", "=", seriesIdentityId)
        .executeTakeFirst();
      const filledInSlot =
        variant.slotKey && (await personaProfileId(db, seriesRow?.representation_profile_id ?? null, variant.slotKey))
          ? await fulfilledEpisodesInSlot(
              db,
              flat.map((e) => e.identityId),
              variant.slotKey
            )
          : null;
      const monitored = await compatEpisodeMonitoring(db, flat.map(e => e.identityId), variant.slotKey);
      const episodeIds = await numericIdsFor(db, flat.map(e => `episode:${e.identityId}`));
      return flat.map((e) => {
        const id = episodeIds.get(`episode:${e.identityId}`)!;
        const live = e.files.filter((f) => f.missing_since === null);
        const slotFile = filledInSlot?.get(e.identityId);
        const file = filledInSlot ? live.find((f) => f.id === slotFile) : live[0];
        return {
          id,
          seriesId: seriesCompatId,
          seriesTitle: aggregate.title,
          seasonNumber: e.seasonNumber,
          episodeNumber: e.episodeNumber,
          title: e.title ?? "",
          airDate: e.airDate ?? undefined,
          monitored: monitored.get(e.identityId) ?? false,
          hasFile: filledInSlot ? filledInSlot.has(e.identityId) : e.files.length > 0,
          ...(file ? { episodeFileId: id } : {}),
          ...(includeFile && file ? { episodeFile: { seriesId: seriesCompatId, seasonNumber: e.seasonNumber, ...compatFileDto(id, file) } } : {}),
        };
      });
    });

    instance.put("/api/v3/episode/monitor", { schema: { hide: true, body: compatEpisodeMonitorBodySchema } }, async (req) => {
      const body = req.body as { episodeIds: number[]; monitored: boolean };
      return setCompatEpisodeMonitoring(db, body.episodeIds, variant.slotKey, body.monitored);
    });

    instance.post("/api/v3/command", { schema: { hide: true } }, async (req, reply) => {
      const body = req.body as { name: string; seriesId?: number; seasonNumber?: number; episodeIds?: number[] };
      if (variant.suffix === "-library") {
        const allowed = body?.name === "SeasonSearch" || body?.name === "SeriesSearch" || body?.name === "MissingEpisodeSearch";
        if (!allowed || !Number.isSafeInteger(body.seriesId) ||
            (body.name === "SeasonSearch" && !Number.isSafeInteger(body.seasonNumber)))
          throw new AppError(ErrorCode.VALIDATION_FAILED, "Select a series or season for a library search.", 400);
        const ref = await refForNumericId(db, body.seriesId!);
        if (!ref?.startsWith("series:"))
          throw new AppError(ErrorCode.NOT_FOUND, "Series not found.", 404);
        const identityId = ref.slice("series:".length);
        const aggregate = await series.get(identityId);
        if (!aggregate)
          throw new AppError(ErrorCode.NOT_FOUND, "Series not found.", 404);
        const selectedSeasons = await seriesPersonaSeasons(db, identityId, variant.slotKey, aggregate.seasons);
        if (body.name === "SeasonSearch") {
          if (!selectedSeasons.get(body.seasonNumber!))
            throw new AppError(ErrorCode.EFFECT_DENIED, "Selected season is not monitored for library search.", 409);
          await requestLibrarySeriesSearch(`season:${identityId}:${body.seasonNumber}`, req.id);
        } else {
          for (const s of aggregate.seasons) {
            if (!selectedSeasons.get(s.seasonNumber)) continue;
            if (s.episodes.some((e) => e.monitored && e.files.length === 0))
              await requestLibrarySeriesSearch(`season:${identityId}:${s.seasonNumber}`, req.id);
          }
        }
        reply.code(201);
        return { id: 1, name: body.name, status: "queued" };
      }
      if (body.name === "EpisodeSearch" && Array.isArray(body.episodeIds)) {
        for (const episodeId of body.episodeIds.slice(0, 500)) {
          if (!Number.isSafeInteger(episodeId)) continue;
          const ref = await refForNumericId(db, episodeId);
          if (ref?.startsWith("episode:")) await enqueueSearch(ref, req.id, variant.slotKey);
        }
      }
      if (body.seriesId != null) {
        const ref = await refForNumericId(db, body.seriesId);
        if (ref?.startsWith("series:")) {
          const identityId = ref.slice("series:".length);
          const aggregate = await series.get(identityId);
          if (aggregate) {
            const selectedSeasons=await seriesPersonaSeasons(db,identityId,variant.slotKey,aggregate.seasons);
            if (body.name === "SeasonSearch" && body.seasonNumber != null) {
              if (selectedSeasons.get(body.seasonNumber)) await enqueueSearch(
                `season:${identityId}:${body.seasonNumber}`,
                req.id,
                variant.slotKey
              );
            } else if (body.name === "SeriesSearch" || body.name === "MissingEpisodeSearch") {
              for (const s of aggregate.seasons) {
                if (!selectedSeasons.get(s.seasonNumber)) continue;
                const missing = s.episodes.some((e) => e.monitored && e.files.length === 0);
                if (missing)
                  await enqueueSearch(
                    `season:${identityId}:${s.seasonNumber}`,
                    req.id,
                    variant.slotKey
                  );
              }
            }
          }
        }
      }
      reply.code(201);
      return { id: 1, name: body.name, status: "queued" };
    });
  }

  // Servarr Compatibility Gateway (M20): standard + 4K personas, each bound to a representation
  // slot. Seerr's normal/4K services map to Mediarr's HD/UHD representations of ONE identity.
  app.register(persona("radarr", { suffix: "", slotKey: "1080p", label: "HD" }), {
    prefix: "/compat/radarr",
  });
  app.register(persona("radarr", { suffix: "-library", slotKey: "default", label: "Library" }), {
    prefix: "/compat/radarr-library",
  });
  app.register(persona("radarr", { suffix: "-4k", slotKey: "2160p", label: "UHD" }), {
    prefix: "/compat/radarr-4k",
  });
  app.register(persona("sonarr", { suffix: "", slotKey: "1080p", label: "HD" }), {
    prefix: "/compat/sonarr",
  });
  app.register(persona("sonarr", { suffix: "-library", slotKey: "default", label: "Library" }), {
    prefix: "/compat/sonarr-library",
  });
  app.register(persona("sonarr", { suffix: "-4k", slotKey: "2160p", label: "UHD" }), {
    prefix: "/compat/sonarr-4k",
  });
}

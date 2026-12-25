import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { registerComicInfoCheckRoutes } from "./comicInfoCheck.js";
import {
  COMIC_READING_LIST_LIMITS,
  ComicCollectionRepository,
  ComicMetadataService,
  ComicReadingListOperator,
  ComicReadingListOperatorError,
  ComicRepository,
  planCbrToCbz,
} from "@mediarr/comics";
import { AppError, ErrorCode, comicIssueMonitoringChangeSchema } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  deleteComicsReadingListsByIdBodySchema,
  postComicsSeriesBodySchema,
  deleteComicsReadingListsByIdQuerySchema,
  postComicsSeriesByIdIssuesBodySchema,
  putComicsSettingsBodySchema,
  requestSchema_7110acfa6c,
  postComicsArchiveConvertPlanBodySchema,
  requestSchema_8f84baaffb,
  postComicsReadingListsByIdLifecycleBodySchema,
  putComicsSeriesByIdMonitoredBodySchema,
  postComicsReadingListsImportCblBodySchema,
  requestSchema_9e739a8813,
  getComicsSeriesByIdIssuesByIssueIdParamsSchema,
  deleteComicsArcsByIdBodySchema,
  postComicsLibraryScanBodySchema,
  postComicsVolumeSearchBodySchema,
  requestSchema_c3d1105dbf,
  getComicsSeriesByIdParamsSchema,
  requestSchema_e2d89409de,
  requestSchema_ec29ef3386,
} from "@mediarr/contracts/requests/comics";
import { nowIso, sql, type Db } from "@mediarr/database";
import { assertCapability } from "@mediarr/effects";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import {
  createStoryArc,
  deleteStoryArc,
  listStoryArcs,
  readStoryArc,
  updateStoryArc,
} from "../services/comicStoryArcs.js";
import { libraryDiskSizes } from "../services/library-disk-size.js";
import type { Runtime } from "../services/runtime.js";
import { SESSION_COOKIE, validateSession } from "../services/sessions.js";
import { lockWriteAuthority } from "../services/writeAuthority.js";
import { artworkPresence, searchArtworkUrl } from "./artwork.js";
import { CalendarService, validateRange } from "../services/calendar.js";
import { setComicIssueMonitoring } from "../services/comicMonitoring.js";
import { syncComicSeriesMonitorSources } from "../services/comicAdoption.js";
import { comicVineVolumeLocator, diffKnownIssues } from "../services/comicKnownIssues.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { CredentialMissingError, RateLimitError } from "@mediarr/metadata";

/** Comics API: thin HTTP surface over shared identity, metadata, monitoring and storage foundations. */
export function registerComicsRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  registerComicInfoCheckRoutes(app, db, runtime);
  const repo = new ComicRepository(db);
  const collections = new ComicCollectionRepository(db);
  const readingLists = new ComicReadingListOperator(db);
  const metadata = new ComicMetadataService(db, runtime.metadata);

  app.get(
    "/comics/volume-search",
    { schema: { querystring: postComicsVolumeSearchBodySchema, tags: ["comics"] } },
    async (req) => {
      requireAdmin(req);
      const before = await currentVideoComparisonScope(req, db);
      const { query } = postComicsVolumeSearchBodySchema.parse(req.query);
      try {
        const result = await runtime.metadata.fetchProvider(
          "comicvine",
          {
            domain: "comic",
            title: query,
            aliasValue: "mediarr-volume-candidates",
          },
          { priority: "foreground" }
        );
        const candidates = result.fields.volumeCandidates;
        if ((await currentVideoComparisonScope(req, db)).key !== before.key)
          throw new AppError(ErrorCode.FORBIDDEN, "Comic volume scope changed", 403);
        return {
          candidates: Array.isArray(candidates)
            ? candidates.map((candidate) => {
                const row = candidate as { coverUrl?: string | null };
                return { ...candidate, coverUrl: searchArtworkUrl(db, row.coverUrl) };
              })
            : [],
        };
      } catch (error) {
        // Keep provider outage, missing credential and rate limit as honest errors; never fall back
        // to title-year guessing or a manual creation side effect.
        throw comicVineUnavailable(error);
      }
    }
  );

  app.get(
    "/comics/pull",
    {
      schema: {
        querystring: z.object({ start: z.string(), end: z.string() }).strict(),
        tags: ["comics"],
      },
    },
    async (req) => {
      const { start, end } = req.query as { start: string; end: string };
      const range = validateRange(start, end);
      if ((Date.parse(range.end) - Date.parse(range.start)) / 86_400_000 > 6)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.range_must_not_exceed_days_513ab363b0", {
            apiValue0: "6",
          }),
          400
        );
      const result = await new CalendarService(db).entries({ ...range, domains: ["comic"] });
      const ids = [
        ...new Set(
          result.entries.flatMap((entry) =>
            entry.parentId ? [entry.id, entry.parentId] : [entry.id]
          )
        ),
      ];
      const posters = new Set<string>();
      for (let offset = 0; offset < ids.length; offset += 250)
        for (const id of await artworkPresence(db, ids.slice(offset, offset + 250), "poster"))
          posters.add(id);
      return {
        ...result,
        entries: result.entries.map((entry) => {
          const posterId = posters.has(entry.id)
            ? entry.id
            : entry.parentId && posters.has(entry.parentId)
              ? entry.parentId
              : null;
          return {
            ...entry,
            posterUrl: posterId ? `/api/v1/artwork/poster/${posterId}` : null,
            posterSource: posterId ? (posterId === entry.id ? "issue" : "series") : null,
          };
        }),
      };
    }
  );

  app.patch(
    "/comics/series/:id/issues/:issueId/monitoring",
    {
      schema: {
        params: getComicsSeriesByIdIssuesByIssueIdParamsSchema,
        body: comicIssueMonitoringChangeSchema,
        tags: ["comics"],
      },
    },
    async (req) => {
      const { id, issueId } = req.params as { id: string; issueId: string };
      return setComicIssueMonitoring(
        db,
        id,
        issueId,
        comicIssueMonitoringChangeSchema.parse(req.body),
        currentAdminDatabaseWrite(req, runtime, "comics.issue.monitoring")
      );
    }
  );

  const readingListId = z
    .string()
    .min(1)
    .max(COMIC_READING_LIST_LIMITS.maxIdentityIdBytes)
    .refine(
      (value) => Buffer.byteLength(value, "utf8") <= COMIC_READING_LIST_LIMITS.maxIdentityIdBytes
    );
  const readingListParams = z.object({ id: readingListId }).strict();
  const readingListPageQuery = z
    .object({
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(COMIC_READING_LIST_LIMITS.pageSize)
        .default(COMIC_READING_LIST_LIMITS.pageSize),
      offset: z.coerce.number().int().min(0).max(COMIC_READING_LIST_LIMITS.maxOffset).default(0),
      state: requestSchema_9e739a8813,
    })
    .strict();
  const readingListIssueQuery = z
    .object({
      q: z.string().min(2).max(COMIC_READING_LIST_LIMITS.maxSearchBytes),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(COMIC_READING_LIST_LIMITS.issuePageSize)
        .default(25),
      offset: z.coerce
        .number()
        .int()
        .min(0)
        .max(COMIC_READING_LIST_LIMITS.maxIssueOffset)
        .default(0),
    })
    .strict();
  const readingListName = z.string().min(1).max(COMIC_READING_LIST_LIMITS.maxNameBytes);
  const readingListDescription = z
    .string()
    .max(COMIC_READING_LIST_LIMITS.maxDescriptionBytes)
    .nullable();
  const readingListMember = z.discriminatedUnion("kind", [
    z
      .object({
        kind: requestSchema_8f84baaffb,
        position: requestSchema_e2d89409de,
        seriesTitle: z.string().max(COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes),
        issueIdentifier: z.string().max(COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes),
        issueIdentityId: readingListId.nullable(),
      })
      .strict(),
    requestSchema_7110acfa6c,
    z
      .object({
        kind: requestSchema_c3d1105dbf,
        seriesTitle: z.string().min(1).max(COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes),
        issueIdentifier: z.string().min(1).max(COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes),
      })
      .strict(),
  ]);
  const readingListChange = z
    .object({
      expectedRevision: deleteComicsReadingListsByIdBodySchema,
      name: readingListName.optional(),
      description: readingListDescription.optional(),
      items: z.array(readingListMember).max(COMIC_READING_LIST_LIMITS.maxItems).optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.name !== undefined || value.description !== undefined || value.items !== undefined,
      {
        message: "Provide at least one reading-list field to change.",
      }
    );

  function readingListError(error: unknown): never {
    if (!(error instanceof ComicReadingListOperatorError)) throw error;
    const code =
      error.statusCode === 404
        ? ErrorCode.NOT_FOUND
        : error.statusCode === 409
          ? ErrorCode.CONFLICT
          : ErrorCode.VALIDATION_FAILED;
    throw new AppError(code, error.message, error.statusCode);
  }

  function readingListAuthorize(
    req: Parameters<typeof requireAdmin>[0],
    actorId: string,
    operation: string
  ) {
    const signed = req.cookies[SESSION_COOKIE];
    const unsigned = signed ? req.unsignCookie(signed) : null;
    const token = unsigned?.valid ? unsigned.value : null;
    return async (trx: Db): Promise<void> => {
      try {
        await lockWriteAuthority(trx, actorId, token, "reading-list write");
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          ["55P03", "40P01", "40001", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"].includes(
            String(error.code)
          )
        )
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.reading_list_authority_changed_refresh_264f9aba73"),
            409
          );
        throw error;
      }
      const assertCurrentAuthority = async (): Promise<void> => {
        const current = token ? await validateSession(trx, token) : null;
        if (!current || current.user.id !== actorId || current.user.role !== "admin")
          throw new AppError(
            ErrorCode.FORBIDDEN,
            applicationMessage(
              "apiMessage.current_administrator_session_is_unavailable_e481d35e45"
            ),
            403
          );
        const policy = await trx
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirst();
        if (!policy || policy.value !== "0")
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.current_runtime_policy_denies_reading_e4fa52b189"),
            403
          );
      };
      await assertCurrentAuthority();
      const grant = await runtime.authorizeDatabaseMutation(trx, operation);
      await assertCurrentAuthority();
      if (!grant)
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.current_policy_denies_reading_list_04a62302d7"),
          403
        );
      assertCapability(grant, "DB_MUTATE", operation);
    };
  }

  // Comic import settings (TODO 303): opt-in ComicInfo.xml tagging of imported library copies.
  app.get("/comics/settings", { schema: { tags: ["comics"] } }, async (req) => {
    requireAdmin(req);
    const row = await db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "comics.writeComicInfo")
      .executeTakeFirst();
    return { writeComicInfo: row?.value === "true" };
  });
  app.put(
    "/comics/settings",
    { schema: { body: putComicsSettingsBodySchema, tags: ["comics"] } },
    async (req) => {
      requireAdmin(req);
      const { writeComicInfo } = req.body as { writeComicInfo: boolean };
      await db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "comics.settings")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.settings_changes_are_disabled_in_3eefe19a34"),
            503
          );
        await trx
          .insertInto("app_settings")
          .values({
            key: "comics.writeComicInfo",
            value: String(writeComicInfo),
            updated_at: nowIso(),
          })
          .onConflict((conflict) =>
            conflict
              .column("key")
              .doUpdateSet({ value: String(writeComicInfo), updated_at: nowIso() })
          )
          .execute();
      });
      return { writeComicInfo };
    }
  );

  app.get("/comics/series", { schema: { tags: ["comics"] } }, async () => {
    const series = await repo.listSeries();
    // OM071: an issue is "announced" when its store date is today or later (UTC calendar day).
    const today = new Date().toISOString().slice(0, 10);
    const sizes = await libraryDiskSizes(
      db,
      "comicSeries",
      series.map((s) => s.identity_id)
    );
    const [posters, issues] = await Promise.all([
      artworkPresence(
        db,
        series.map((s) => s.identity_id),
        "poster"
      ),
      // One row per series, counted in the database: no per-issue rows in memory and no IN list
      // that grows with the library. Empty strings count as absent, as the per-issue rules did.
      series.length
        ? db
            .selectFrom("comic_issues")
            .leftJoin("file_assets as asset", "asset.id", "comic_issues.file_asset_id")
            .select((eb) => [
              "comic_issues.series_identity_id",
              eb.fn.countAll<number | string>().as("issueCount"),
              sql<
                number | string
              >`sum(case when asset.id is not null and (asset.missing_since is null or asset.missing_since = '') then 1 else 0 end)`.as(
                "fileCount"
              ),
              sql<
                number | string
              >`sum(case when comic_issues.monitored = 1 and (comic_issues.file_asset_id is null or comic_issues.file_asset_id = '' or (comic_issues.wanted = 1 and asset.missing_since is not null and asset.missing_since <> '')) then 1 else 0 end)`.as(
                "wantedCount"
              ),
              sql<
                string | null
              >`min(case when comic_issues.store_date >= ${today} then substr(comic_issues.store_date, 1, 10) else null end)`.as(
                "nextStoreDate"
              ),
            ])
            .groupBy("comic_issues.series_identity_id")
            .execute()
        : Promise.resolve([]),
    ]);
    const stats = new Map<
      string,
      { issueCount: number; fileCount: number; wantedCount: number; nextStoreDate: string | null }
    >();
    for (const row of issues)
      stats.set(row.series_identity_id, {
        issueCount: Number(row.issueCount),
        fileCount: Number(row.fileCount),
        wantedCount: Number(row.wantedCount),
        nextStoreDate: row.nextStoreDate ?? null,
      });
    return {
      series: series.map((s) => {
        const summary = stats.get(s.identity_id) ?? {
          issueCount: 0,
          fileCount: 0,
          wantedCount: 0,
          nextStoreDate: null,
        };
        return {
          ...s,
          ...summary,
          sizeBytes: sizes.get(s.identity_id) ?? null,
          wantedCount: s.monitored === 1 ? summary.wantedCount : 0,
          posterUrl: posters.has(s.identity_id) ? `/api/v1/artwork/poster/${s.identity_id}` : null,
        };
      }),
    };
  });

  app.post(
    "/comics/series",
    {
      schema: {
        body: postComicsSeriesBodySchema,
        tags: ["comics"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        title: string;
        publisher?: string;
        startYear?: number;
        monitored?: boolean;
        comicVineId?: string;
      };
      let seriesInput: Parameters<ComicRepository["createSeries"]>[0] = {
        title: body.title,
        ...(body.publisher !== undefined ? { publisher: body.publisher } : {}),
        ...(body.startYear !== undefined ? { startYear: body.startYear } : {}),
        ...(body.monitored !== undefined ? { monitored: body.monitored } : {}),
      };
      if (body.comicVineId) {
        let result: Awaited<ReturnType<typeof runtime.metadata.fetchProvider>>;
        try {
          result = await runtime.metadata.fetchProvider(
            "comicvine",
            {
              domain: "comic",
              aliasValue: body.comicVineId,
            },
            { priority: "foreground", fresh: true }
          );
        } catch (error) {
          throw comicVineUnavailable(error);
        }
        const exactAlias = result.aliases?.some(
          (alias) => alias.namespace === "comic" && alias.value === body.comicVineId
        );
        const fields = result.fields;
        if (!exactAlias || typeof fields.title !== "string" || !fields.title.trim())
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            "Selected ComicVine volume could not be verified.",
            400
          );
        seriesInput = {
          ...body,
          title: fields.title,
          publisher: typeof fields.publisher === "string" ? fields.publisher : null,
          startYear: typeof fields.year === "number" ? fields.year : null,
          totalIssues:
            typeof fields.issueCount === "number" &&
            Number.isInteger(fields.issueCount) &&
            fields.issueCount >= 0
              ? fields.issueCount
              : null,
          coverUrl:
            typeof fields.cover === "string" && isHttpsImageUrl(fields.cover) ? fields.cover : null,
        };
      }
      const authorize = currentAdminDatabaseWrite(req, runtime, "comics.series.create");
      const id = await db.transaction().execute(async (trx) => {
        await authorize(trx);
        const trxRepo = new ComicRepository(trx);
        const created = await trxRepo.createSeries(seriesInput);
        if (body.comicVineId)
          await trxRepo.addSeriesAlias(created, "comicvine", "comic", body.comicVineId);
        return created;
      });
      reply.code(201);
      return { id };
    }
  );

  app.get(
    "/comics/series/:id",
    { schema: { params: getComicsSeriesByIdParamsSchema, tags: ["comics"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      const series = await repo.getSeries(id);
      if (!series)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      const issues = await repo.listIssues(id);
      const linkedIds = [
        ...new Set(
          issues
            .map((issue) => issue.fileAssetId)
            .filter((assetId): assetId is string => assetId !== null)
        ),
      ];
      const assets = linkedIds.length
        ? await db
            .selectFrom("file_assets")
            .select(["id", "size_bytes", "missing_since"])
            .where("id", "in", linkedIds)
            .execute()
        : [];
      const assetById = new Map(assets.map((asset) => [asset.id, asset]));
      const posters = await artworkPresence(
        db,
        [id, ...issues.map((issue) => issue.identityId)],
        "poster"
      );
      return {
        series: { ...series, posterUrl: posters.has(id) ? `/api/v1/artwork/poster/${id}` : null },
        issues: issues.map((issue) => {
          const asset = issue.fileAssetId ? assetById.get(issue.fileAssetId) : undefined;
          const bytes = asset?.size_bytes;
          return {
            ...issue,
            sizeBytes:
              !issue.fileAssetId || asset?.missing_since
                ? 0
                : !asset ? null
                : bytes !== null &&
                    bytes !== undefined &&
                    Number.isFinite(Number(bytes)) &&
                    Number(bytes) >= 0
                  ? Number(bytes)
                  : null,
            availability: asset?.missing_since
              ? "recorded-missing"
              : asset
                ? "registered"
                : "unlinked",
            posterUrl: posters.has(issue.identityId)
              ? `/api/v1/artwork/poster/${issue.identityId}`
              : null,
          };
        }),
      };
    }
  );

  app.get(
    "/comics/series/:id/issues/:issueId",
    { schema: { params: getComicsSeriesByIdIssuesByIssueIdParamsSchema, tags: ["comics"] } },
    async (req) => {
      const { id, issueId } = req.params as { id: string; issueId: string };
      const issue = await repo.getIssue(issueId);
      if (!issue || issue.seriesIdentityId !== id || !(await repo.getSeries(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.issue_not_found_in_this_b22150c860"),
          404
        );
      const file = issue.fileAssetId
        ? await db
            .selectFrom("file_assets")
            .select(["id", "path", "size_bytes", "verified_at", "missing_since", "discovered_at"])
            .where("id", "=", issue.fileAssetId)
            .executeTakeFirst()
        : undefined;
      const posters = await artworkPresence(db, [issueId], "poster");
      return {
        issue: {
          ...issue,
          posterUrl: posters.has(issueId) ? `/api/v1/artwork/poster/${issueId}` : null,
          file: file
            ? {
                id: file.id,
                path: file.path,
                sizeBytes:
                  file.size_bytes == null ||
                  !Number.isFinite(Number(file.size_bytes)) ||
                  Number(file.size_bytes) < 0
                    ? null
                    : Number(file.size_bytes),
                verifiedAt: file.verified_at,
                missingSince: file.missing_since,
                discoveredAt: file.discovered_at,
              }
            : null,
          availability: file?.missing_since ? "recorded-missing" : file ? "registered" : "unlinked",
        },
      };
    }
  );

  app.put(
    "/comics/series/:id/monitored",
    {
      schema: {
        params: getComicsSeriesByIdParamsSchema,
        body: putComicsSeriesByIdMonitoredBodySchema,
        tags: ["comics"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const { monitored } = req.body as { monitored: boolean };
      const authorize = currentAdminDatabaseWrite(req, runtime, "comics.series.monitoring");
      await db.transaction().execute(async (trx) => {
        await authorize(trx);
        await new ComicRepository(trx).setSeriesMonitored(id, monitored);
      });
      // A followed ComicVine-linked series gets (or resumes) its monitor source; unfollowing pauses it.
      await syncComicSeriesMonitorSources(db, runtime.monitor, { seriesId: id });
      return { ok: true as const };
    }
  );

  app.post(
    "/comics/series/:id/issues",
    {
      schema: {
        params: getComicsSeriesByIdParamsSchema,
        body: postComicsSeriesByIdIssuesBodySchema,
        tags: ["comics"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      if (!(await repo.getSeries(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      const body = req.body as { issueIdentifier: string; title?: string; coverDate?: string };
      const issueId = await repo.upsertIssue(id, body);
      reply.code(201);
      return { id: issueId };
    }
  );

  app.post(
    "/comics/series/:id/refresh",
    { schema: { params: getComicsSeriesByIdParamsSchema, tags: ["comics"] } },
    async (req) => {
      authorizeAction(req, "JOB_CONTROL");
      const { id } = req.params as { id: string };
      if (!(await repo.getSeries(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      const report = await metadata.enrichSeries(id, "foreground");
      return { report };
    }
  );

  app.get(
    "/comics/series/:id/wanted",
    { schema: { params: getComicsSeriesByIdParamsSchema, tags: ["comics"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      return { wanted: await repo.listWanted(id) };
    }
  );

  // OM067: ComicVine's known issues of this volume that the library does not have yet. Read-only
  // evidence; adding goes through the existing POST /comics/series/:id/issues per checked issue.
  app.get(
    "/comics/series/:id/known-issues",
    { schema: { params: getComicsSeriesByIdParamsSchema, tags: ["comics"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      if (!(await repo.getSeries(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_9b346d2de9"),
          404
        );
      const aliases = await db
        .selectFrom("external_aliases")
        .select("value")
        .where("identity_id", "=", id)
        .where("provider", "=", "comicvine")
        .where("namespace", "in", ["comic", "comic-series"])
        .execute();
      const volumes = new Set(aliases.map(row => comicVineVolumeLocator(row.value)));
      const volume = volumes.size === 1 ? [...volumes][0] : null;
      if (!volume) return { status: "no-volume" as const, missing: [], knownTotal: 0, inLibrary: 0, unnumbered: 0 };
      let provider: Awaited<ReturnType<typeof runtime.comicIssueSource.listIssues>>;
      try {
        provider = await runtime.comicIssueSource.listIssues(volume);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        return {
          status: message.includes("not configured") ? ("unconfigured" as const) : ("unavailable" as const),
          missing: [],
          knownTotal: 0,
          inLibrary: 0,
          unnumbered: 0,
        };
      }
      const owned = await db
        .selectFrom("comic_issues")
        .select("issue_identifier")
        .where("series_identity_id", "=", id)
        .execute();
      return {
        status: "ok" as const,
        ...diffKnownIssues(
          provider.slice(0, 2000),
          owned.map((row) => row.issue_identifier)
        ),
      };
    }
  );

  // -- story arcs (master TODO 300) ---------------------------------------------------------
  const arcParams = requestSchema_ec29ef3386;
  const arcAuthorize = async (trx: Db) => {
    if (!(await runtime.authorizeDatabaseMutation(trx, "comics.story-arc")))
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
        503
      );
  };
  app.get("/comics/arcs", { schema: { tags: ["comics"] } }, async () => listStoryArcs(db));
  app.get("/comics/arcs/:id", { schema: { params: arcParams, tags: ["comics"] } }, async (req) =>
    readStoryArc(db, (req.params as { id: string }).id)
  );
  app.post("/comics/arcs", { schema: { tags: ["comics"] } }, async (req, reply) => {
    requireAdmin(req);
    const arc = await createStoryArc(db, req.body, arcAuthorize);
    reply.code(201);
    return arc;
  });
  app.put("/comics/arcs/:id", { schema: { params: arcParams, tags: ["comics"] } }, async (req) => {
    requireAdmin(req);
    return updateStoryArc(db, (req.params as { id: string }).id, req.body, arcAuthorize);
  });
  app.delete(
    "/comics/arcs/:id",
    {
      schema: {
        params: arcParams,
        body: deleteComicsArcsByIdBodySchema,
        tags: ["comics"],
      },
    },
    async (req) => {
      requireAdmin(req);
      return deleteStoryArc(
        db,
        (req.params as { id: string }).id,
        (req.body as { confirmationName: string }).confirmationName,
        arcAuthorize
      );
    }
  );

  app.get(
    "/comics/reading-lists",
    { schema: { querystring: readingListPageQuery, tags: ["comics"] } },
    async (req) => {
      try {
        return await readingLists.list(req.query as z.infer<typeof readingListPageQuery>);
      } catch (error) {
        readingListError(error);
      }
    }
  );

  app.get(
    "/comics/reading-lists/:id/members",
    {
      schema: {
        params: readingListParams,
        querystring: readingListPageQuery.omit({ state: true }),
        tags: ["comics"],
      },
    },
    async (req) => {
      try {
        return await readingLists.members(
          (req.params as { id: string }).id,
          req.query as { limit: number; offset: number }
        );
      } catch (error) {
        readingListError(error);
      }
    }
  );

  app.get(
    "/comics/reading-lists/operator/issues",
    { schema: { querystring: readingListIssueQuery, tags: ["comics"] } },
    async (req) => {
      try {
        const query = req.query as z.infer<typeof readingListIssueQuery>;
        return await readingLists.searchIssues({
          query: query.q,
          limit: query.limit,
          offset: query.offset,
        });
      } catch (error) {
        readingListError(error);
      }
    }
  );

  app.post(
    "/comics/reading-lists",
    {
      schema: {
        body: z
          .object({ name: readingListName, description: readingListDescription.optional() })
          .strict(),
        tags: ["comics"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      try {
        const created = await readingLists.create(
          req.body as { name: string; description?: string | null },
          readingListAuthorize(req, actor.id, "comics.reading-list.create")
        );
        reply.code(201);
        return { id: created.id };
      } catch (error) {
        readingListError(error);
      }
    }
  );

  app.get(
    "/comics/reading-lists/:id/metadata",
    { schema: { params: readingListParams, tags: ["comics"] } },
    async (req) => {
      try {
        return await readingLists.getSnapshot((req.params as { id: string }).id);
      } catch (error) {
        readingListError(error);
      }
    }
  );

  app.put(
    "/comics/reading-lists/:id/metadata",
    { schema: { params: readingListParams, body: readingListChange, tags: ["comics"] } },
    async (req) => {
      const actor = requireAdmin(req);
      try {
        const { id } = req.params as { id: string };
        const body = req.body as z.infer<typeof readingListChange>;
        return await readingLists.update(
          id,
          body.expectedRevision,
          {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.description !== undefined ? { description: body.description } : {}),
            ...(body.items !== undefined ? { items: body.items } : {}),
          },
          readingListAuthorize(req, actor.id, "comics.reading-list.edit")
        );
      } catch (error) {
        readingListError(error);
      }
    }
  );

  app.post(
    "/comics/reading-lists/:id/lifecycle",
    {
      schema: {
        params: readingListParams,
        body: postComicsReadingListsByIdLifecycleBodySchema,
        tags: ["comics"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as { expectedRevision: string; archived: boolean };
      try {
        return await readingLists.setArchived(
          id,
          body.expectedRevision,
          body.archived,
          readingListAuthorize(req, actor.id, "comics.reading-list.lifecycle")
        );
      } catch (error) {
        readingListError(error);
      }
    }
  );

  app.delete(
    "/comics/reading-lists/:id",
    {
      schema: {
        params: readingListParams,
        querystring: deleteComicsReadingListsByIdQuerySchema,
        body: z
          .object({
            expectedRevision: deleteComicsReadingListsByIdBodySchema,
            confirmationName: readingListName,
          })
          .strict(),
        tags: ["comics"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as { expectedRevision: string; confirmationName: string };
      try {
        const deleted = await readingLists.deleteArchived(
          id,
          body.expectedRevision,
          body.confirmationName,
          actor.id,
          readingListAuthorize(req, actor.id, "comics.reading-list.delete")
        );
        return { id: deleted.id, deleted: true, previousRevision: deleted.previousRevision };
      } catch (error) {
        readingListError(error);
      }
    }
  );

  app.post(
    "/comics/reading-lists/import-cbl",
    { schema: { body: postComicsReadingListsImportCblBodySchema, tags: ["comics"] } },
    async (req, reply) => {
      requireAdmin(req);
      const { xml } = req.body as { xml: string };
      const result = await collections.importCbl(xml);
      reply.code(201);
      return result;
    }
  );

  app.get(
    "/comics/reading-lists/:id",
    { schema: { params: getComicsSeriesByIdParamsSchema, tags: ["comics"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      return { items: await collections.listReadingListItems(id) };
    }
  );

  app.post(
    "/comics/archive/convert-plan",
    { schema: { body: postComicsArchiveConvertPlanBodySchema, tags: ["comics"] } },
    async (req) => {
      requireAdmin(req);
      const { path: filePath, targetPath } = req.body as { path: string; targetPath?: string };
      return { plan: planCbrToCbz(filePath, targetPath) };
    }
  );

  app.post(
    "/comics/library-scan",
    { schema: { body: postComicsLibraryScanBodySchema, tags: ["comics"] } },
    async (req, reply) => {
      requireAdmin(req);
      const body = (req.body ?? {}) as { root?: string };
      const jobId = await runtime.engine.enqueue(
        "comics.library-scan",
        body.root ? { root: body.root } : {}
      );
      reply.code(202);
      return { jobId };
    }
  );

  // OM063: fetch covers for every series without one, as one durable job with a report.
  const latestArtworkSweep = async () => {
    const row = await db
      .selectFrom("jobs")
      .select([
        "id",
        "status",
        "progress_current",
        "progress_total",
        "result",
        "queued_at",
        "finished_at",
      ])
      .where("type", "=", "comics.artwork-sweep")
      .orderBy("queued_at", "desc")
      .orderBy("id", "desc")
      .executeTakeFirst();
    if (!row) return null;
    let report: unknown = null;
    try {
      report = row.result ? (JSON.parse(row.result) as unknown) : null;
    } catch {
      report = null;
    }
    return {
      id: row.id,
      status: row.status,
      progress:
        row.progress_total != null
          ? { current: row.progress_current ?? 0, total: row.progress_total }
          : null,
      report,
      queuedAt: row.queued_at,
      finishedAt: row.finished_at,
    };
  };
  app.get("/comics/artwork-sweep", { schema: { tags: ["comics"] } }, async () => ({
    job: await latestArtworkSweep(),
  }));
  app.post("/comics/artwork-sweep", { schema: { tags: ["comics"] } }, async (req, reply) => {
    requireAdmin(req);
    // An active sweep is reused (idempotency key), so a double click never starts two passes.
    const { id, disposition } = await runtime.engine.enqueueWithOutcome(
      "comics.artwork-sweep",
      {},
      { correlationId: req.id, idempotencyKey: "comics-artwork-sweep", workload: "enrichment" }
    );
    reply.code(202);
    return { jobId: id, existing: disposition === "reused" };
  });
}

function comicVineUnavailable(error: unknown): AppError {
  const limited = error instanceof RateLimitError;
  const missingKey = error instanceof CredentialMissingError;
  return new AppError(
    limited ? ErrorCode.RATE_LIMITED : ErrorCode.INTERNAL,
    missingKey
      ? "ComicVine credentials are not configured."
      : limited
        ? "ComicVine rate limit reached; try again later."
        : "ComicVine volume lookup failed. Check provider status and try again.",
    limited ? 429 : 503
  );
}

function isHttpsImageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

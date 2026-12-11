import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { isAdultRootId, privacyScope } from "../services/adultScope.js";
import { storageInsights } from "../services/storageInsights.js";
import { cleanupProposals } from "../services/cleanupProposals.js";
import { readWeeklyCleanup } from "../services/weeklyCleanupReport.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { lowSpaceProfileAdvice } from "../services/lowSpaceProfileAdvice.js";
import { downloadScorecard } from "../services/downloadScorecard.js";
import { upscaleSuspects } from "../services/upscaleSuspects.js";
import { cacheResidency } from "../services/unraidCache.js";
import { acquisitionInsights, seriesAirToImport, writeIndexerCost } from "../services/acquisitionInsights.js";
import {
  homeInsights,
  suggestProfile,
  trialState,
  watchHistory,
} from "../services/libraryInsights.js";
import { applySeriesMonitorMode, DEFAULT_TRIAL_THRESHOLD } from "../services/seriesTrialFollow.js";
import { videoLibraryVisibilityPredicate } from "../services/videoLibraryFilters.js";
import type { Runtime } from "../services/runtime.js";

const UUID = z.string().uuid();

/**
 * Library insights and suggestions (FE007, FE008, FE018, FE019, FE044, FE045, FE050, FE058).
 * The reads are local and administrator-only; the one mutation (opting a series into "try season 1,
 * then follow") is an ordinary guarded route, so Observe/deny-all refuses it centrally.
 */
/** How long Home's advisory insights are reused before they are computed again. */
export const HOME_INSIGHTS_TTL_MS = 60_000;

export function registerInsightRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const visible = async (kind: "movie" | "series", id: string, adult: boolean) =>
    kind === "movie"
      ? Boolean(
          await db
            .selectFrom("movies")
            .select("identity_id")
            .where("identity_id", "=", id)
            .where(videoLibraryVisibilityPredicate("movie", adult))
            .executeTakeFirst()
        )
      : Boolean(
          await db
            .selectFrom("series")
            .select("identity_id")
            .where("identity_id", "=", id)
            .where(videoLibraryVisibilityPredicate("series", adult))
            .executeTakeFirst()
        );
  const notFound = (kind: "movie" | "series") =>
    new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage(
        kind === "movie" ? "apiMessage.movie_not_found_1e2b8a733c" : "apiMessage.series_not_found_9b346d2de9"
      ),
      404
    );

  // AU perf (P1): Home's insights are advisory and take seconds on a real library, and SQLite answers
  // one query at a time, so every other Home read waited behind them. One computation per privacy
  // scope is shared by concurrent requests and reused for a minute; a failure is never cached.
  // After the minute the previous value is still served at once while one refresh runs behind it.
  type HomeInsights = Promise<Awaited<ReturnType<typeof homeInsights>>>;
  const homeCache = new Map<boolean, { at: number; value: HomeInsights; refresh?: HomeInsights }>();
  app.get("/insights/home", { schema: { tags: ["library"] } }, async (req) => {
    requireAdmin(req);
    const { adult } = await privacyScope(req, db);
    const cached = homeCache.get(adult);
    if (cached) {
      if (Date.now() - cached.at >= HOME_INSIGHTS_TTL_MS && !cached.refresh) {
        const refresh = homeInsights(db, adult);
        cached.refresh = refresh;
        refresh.then(
          () => {
            if (homeCache.get(adult) === cached) homeCache.set(adult, { at: Date.now(), value: refresh });
          },
          () => {
            delete cached.refresh; // a failed refresh keeps the previous value and tries again later
          }
        );
      }
      return cached.value;
    }
    const value = homeInsights(db, adult);
    homeCache.set(adult, { at: Date.now(), value });
    value.catch(() => { if (homeCache.get(adult)?.value === value) homeCache.delete(adult); });
    return value;
  });

  // FE006 / FE052 / FE059 / FE060 / FE118: read-only storage insights; adult roots and scene
  // files are counted only inside the adult privacy scope.
  app.get("/insights/storage", { schema: { tags: ["storage"] } }, async (req) => {
    requireAdmin(req);
    const { adult } = await privacyScope(req, db);
    const roots = runtime.workbench.roots().filter((root) => adult || !isAdultRootId(root.id));
    return storageInsights({ db, roots, adult });
  });

  const cleanupQuery = z.object({
    targetBytes: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    olderThanDays: z.coerce.number().int().min(30).max(3650).default(180),
    rootId: z.string().min(1).max(256).optional(),
    cursor: z.string().min(1).max(8192).optional(),
    manualSelection: z.enum(["true", "false"]).optional(),
    selectedIds: z.preprocess(value => typeof value === "string" ? [value] : value, z.array(z.string().min(1).max(300)).max(100).optional()),
  }).strict();
  app.get("/insights/storage/cleanup", { schema: { tags: ["storage"], querystring: cleanupQuery } }, async req => {
    requireAdmin(req);
    const query = cleanupQuery.parse(req.query);
    const scope = await currentAdminReadScope(req, db);
    const { adult } = scope;
    const allRoots = runtime.workbench.roots();
    const roots = allRoots.filter(root => adult || !isAdultRootId(root.id));
    if (query.rootId && !roots.some(root => root.id === query.rootId && root.kind === "library"))
      throw new AppError(ErrorCode.NOT_FOUND, "Library root not found", 404);
    const result = await cleanupProposals({ db, roots, adult,
      adultRoot: allRoots.find(root => isAdultRootId(root.id))?.path ?? null,
      olderThanDays: query.olderThanDays,
      ...(query.rootId ? { rootId: query.rootId } : {}),
      ...(query.targetBytes === undefined ? {} : { targetBytes: query.targetBytes }),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.manualSelection === "true" ? { selectedIds: query.selectedIds ?? [] } : query.selectedIds === undefined ? {} : { selectedIds: query.selectedIds }),
    });
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current cleanup scope changed.", 403);
    return result;
  });

  app.get("/insights/storage/cleanup/weekly", { schema: { tags: ["storage"], querystring: z.object({ offset: z.coerce.number().int().min(0).max(5000).default(0) }).strict() } }, async req => {
    requireAdmin(req);
    const scope = await currentAdminReadScope(req, db), roots = runtime.workbench.roots();
    const result = await readWeeklyCleanup({ db, roots, adultRoot: roots.find(root => isAdultRootId(root.id) || root.domain === "adult")?.path ?? null,
      offset: (req.query as { offset: number }).offset });
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current cleanup scope changed.", 403);
    return result;
  });

  const titleParams = z.object({ kind: z.enum(["movie", "series"]), id: UUID }).strict();
  app.get(
    "/insights/title/:kind/:id",
    { schema: { tags: ["library"], params: titleParams } },
    async (req) => {
      requireAdmin(req);
      const { kind, id } = titleParams.parse(req.params);
      const { adult } = await privacyScope(req, db);
      if (!(await visible(kind, id, adult))) throw notFound(kind);
      const [history, trial, airToImport] = await Promise.all([
        watchHistory(db, kind, id),
        kind === "series" ? trialState(db, id) : Promise.resolve(null),
        kind === "series" ? seriesAirToImport(db, id, adult) : Promise.resolve(null),
      ]);
      return {
        version: 1 as const,
        watchHistory: history,
        trial,
        // FE054: median time from airing to import for this series (null for films)
        airToImport,
      };
    }
  );

  // FE053 / FE054: indexer value and time from airing to available, from imported grabs.
  app.get("/insights/acquisition", { schema: { tags: ["indexers"] } }, async (req) => {
    requireAdmin(req);
    const { adult } = await privacyScope(req, db);
    return acquisitionInsights(db, adult);
  });

  // FE055: per download client and tracker, the last 30 days of grabs (read-only, privacy-scoped).
  app.get("/insights/download-scorecard", { schema: { tags: ["download-clients"] } }, async (req) => {
    requireAdmin(req);
    const { adult } = await privacyScope(req, db);
    return downloadScorecard(db, adult);
  });

  // FE064: 4K files with signs of upscaling, from stored media analysis (read-only, privacy-scoped).
  app.get("/insights/upscale-suspects", { schema: { tags: ["storage"] } }, async (req) => {
    requireAdmin(req);
    const { adult } = await privacyScope(req, db);
    return upscaleSuspects(db, adult);
  });

  // FE120: recently imported files still on the Unraid cache pool and the mover schedule. Works only
  // with the owner's read-only cache mount (MEDIARR_UNRAID_CACHE_MAP); otherwise says so.
  app.get("/insights/cache-residency", { schema: { tags: ["storage"] } }, async (req) => {
    requireAdmin(req);
    const { adult } = await privacyScope(req, db);
    return cacheResidency(db, { adult });
  });

  const costParams = z.object({ id: z.string().min(1).max(200) }).strict();
  const costBody = z.object({ monthlyCost: z.number().min(0).max(100_000).nullable() }).strict();
  // FE053: the operator's own monthly price for an indexer (a standing setting, refused in Observe).
  app.put(
    "/indexers/:id/monthly-cost",
    { schema: { tags: ["indexers"], params: costParams, body: costBody } },
    async (req) => {
      requireAdmin(req);
      const { id } = costParams.parse(req.params);
      const { monthlyCost } = costBody.parse(req.body);
      if (!(await runtime.authorizeDatabaseMutation(db, "indexers.monthly-cost")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.settings_changes_are_disabled_in_3eefe19a34"),
          503
        );
      const indexer = await db.selectFrom("indexers").select("id").where("id", "=", id).executeTakeFirst();
      if (!indexer)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.indexer_not_found_2119845031"), 404);
      await writeIndexerCost(db, id, monthlyCost);
      return { indexerId: id, monthlyCost };
    }
  );

  const suggestionQuery = z
    .object({
      domain: z.enum(["movie", "series"]),
      year: z.coerce.number().int().min(1870).max(2200).optional(),
      genres: z.string().max(1000).optional(),
    })
    .strict();
  app.get(
    "/insights/profile-suggestion",
    { schema: { tags: ["library"], querystring: suggestionQuery } },
    async (req) => {
      requireAdmin(req);
      const query = suggestionQuery.parse(req.query);
      const { adult } = await privacyScope(req, db);
      const genres = (query.genres ?? "")
        .split(",")
        .map((genre) => genre.trim())
        .filter((genre) => genre.length > 0 && genre.length <= 120)
        .slice(0, 10);
      const [suggestion, lowSpace] = await Promise.all([
        suggestProfile(db, query.domain, { genres, year: query.year ?? null }, adult),
        // FE020: nearly full library folders make the dialog suggest a profile without 4K
        lowSpaceProfileAdvice({
          db,
          domain: query.domain,
          roots: runtime.workbench.roots().filter((root) => adult || !isAdultRootId(root.id)),
        }).catch(() => null),
      ]);
      return { ...suggestion, lowSpace };
    }
  );

  const trialParams = z.object({ id: UUID }).strict();
  const trialBody = z
    .object({
      enabled: z.boolean(),
      threshold: z.number().int().min(1).max(50).optional(),
      /** also narrow monitoring to the first season now (the reviewed "firstSeason" reapply) */
      narrowToFirstSeason: z.boolean().optional(),
    })
    .strict();
  app.put(
    "/series/:id/trial-follow",
    { schema: { tags: ["library"], params: trialParams, body: trialBody } },
    async (req) => {
      requireAdmin(req);
      const { id } = trialParams.parse(req.params);
      const body = trialBody.parse(req.body);
      const { adult } = await privacyScope(req, db);
      if (!(await visible("series", id, adult))) throw notFound("series");
      const authorize = async (connection: Db) => {
        if (!(await runtime.authorizeDatabaseMutation(connection, "library.series.monitoring")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
            503
          );
      };
      await authorize(db);
      // the comeback and abandoned cards depend on how this series is followed
      homeCache.clear();
      if (!body.enabled) {
        await db.deleteFrom("series_trial_follows").where("series_identity_id", "=", id).execute();
        return trialState(db, id);
      }
      if (body.narrowToFirstSeason) await applySeriesMonitorMode(db, id, "firstSeason", authorize);
      const threshold = body.threshold ?? DEFAULT_TRIAL_THRESHOLD;
      await db
        .insertInto("series_trial_follows")
        .values({
          series_identity_id: id,
          watched_threshold: threshold,
          state: "trial",
          created_at: nowIso(),
          created_by: req.sessionUser?.id ?? null,
          followed_at: null,
          last_checked_at: null,
          last_error: null,
        })
        .onConflict((c) =>
          c.column("series_identity_id").doUpdateSet({
            watched_threshold: threshold,
            state: "trial",
            followed_at: null,
            last_error: null,
          })
        )
        .execute();
      return trialState(db, id);
    }
  );
}

import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { z } from "zod";
import type { Runtime } from "../services/runtime.js";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { getSeriesEpisodeOrder, listSeriesEpisodeOrders, previewSeriesEpisodeOrder, saveSeriesEpisodeOrder, type SeriesEpisodeOrderProvider } from "../services/seriesEpisodeOrder.js";
import { applySeriesTmdbAliasCorrection, previewSeriesTmdbAliasCorrection } from "../services/seriesTmdbAliasCorrection.js";
import { EpisodeOrderNeedsReviewError } from "@mediarr/domain";

const params = z.object({ id: z.uuid() }).strict();
const order = z.object({ kind: z.enum(["aired", "dvd", "absolute"]), providerOrderId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional() }).strict();
function reviewError(error: unknown): never {
  if (error instanceof EpisodeOrderNeedsReviewError) throw new AppError(ErrorCode.CONFLICT, "The provider episode order needs identity review before it can be selected.", 409, { reasons: error.reasons });
  throw error;
}
export function registerSeriesEpisodeOrderRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "authorizeDatabaseMutation" | "seriesAliasCorrection">, provider: SeriesEpisodeOrderProvider): void {
  app.get("/series/:id/episode-order", { schema: { params, tags: ["library"] } }, async (req) => {
    const scope = await currentVideoComparisonScope(req, db);
    try {
      const result = await getSeriesEpisodeOrder(db, (req.params as { id: string }).id);
      if ((await currentVideoComparisonScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current account or privacy scope changed.", 403);
      return result;
    } catch (error) { return reviewError(error); }
  });
  app.post("/series/:id/episode-order/options", { schema: { params, body: z.object({}).strict(), tags: ["library"] } }, async (req) => {
    const scope = await currentAdminReadScope(req, db);
    try {
      const result = await listSeriesEpisodeOrders(db, (req.params as { id: string }).id, provider);
      if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current account or privacy scope changed.", 403);
      return result;
    } catch (error) { return reviewError(error); }
  });
  app.post("/series/:id/episode-order/preview", { schema: { params, body: order, tags: ["library"] } }, async (req) => {
    const scope = await currentAdminReadScope(req, db);
    try {
      const result = await previewSeriesEpisodeOrder(db, (req.params as { id: string }).id, req.body as z.infer<typeof order>, scope.key, provider);
      if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current account or privacy scope changed.", 403);
      return result;
    } catch (error) { return reviewError(error); }
  });
  app.put("/series/:id/episode-order", { schema: { params, body: z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), previewToken: z.uuid() }).strict(), tags: ["library"] } }, async (req) => {
    const actor = requireAdmin(req), scope = await currentAdminReadScope(req, db);
    try {
      return await saveSeriesEpisodeOrder(db, (req.params as { id: string }).id, req.body as { expectedRevision: string; previewToken: string }, scope.key, actor.id, currentAdminDatabaseWrite(req, runtime, "series.episode-order.edit"));
    } catch (error) { return reviewError(error); }
  });
  app.get("/series/:id/tmdb-alias-correction", { schema: { params, tags: ["library"] } }, async (req, reply) => {
    const actor = requireAdmin(req);
    const scope = await currentAdminReadScope(req, db);
    const { id } = req.params as { id: string };
    const preview = await previewSeriesTmdbAliasCorrection(db, id, actor.id, runtime.seriesAliasCorrection);
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current account or privacy scope changed.", 403);
    reply.header("cache-control", "no-store");
    return preview;
  });
  app.put("/series/:id/tmdb-alias-correction", {
    schema: { params, body: z.object({ evidenceRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict(), tags: ["library"] },
  }, async (req) => {
    const actor = requireAdmin(req);
    const scope = await currentAdminReadScope(req, db);
    const { id } = req.params as { id: string };
    const { evidenceRevision } = req.body as { evidenceRevision: string };
    const authorize = currentAdminDatabaseWrite(req, runtime, "series.tmdb-alias.correct", "series:" + id);
    return applySeriesTmdbAliasCorrection(db, id, actor.id, evidenceRevision, runtime.seriesAliasCorrection, async (trx) => {
      if ((await currentAdminReadScope(req, trx)).key !== scope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current account or privacy scope changed.", 403);
      await authorize(trx);
    });
  });
}

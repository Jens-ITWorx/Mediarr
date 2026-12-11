import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { mediaServerCollectionPreviewSchema, type MediaServerCollectionService } from "../services/mediaServerCollections.js";

export function registerMediaServerCollectionRoutes(app: FastifyInstance, db: Db,
  runtime: Pick<Runtime, "engine" | "authorizeDatabaseMutation" | "effectBrokerForDatabase"> & { mediaServerCollections: MediaServerCollectionService }) {
  const params = z.object({ id: z.uuid() }).strict(), empty = z.object({}).strict();
  async function scoped<T>(req: FastifyRequest, reply: FastifyReply, run: (actorId: string, key: string, check: () => Promise<void>, signal: AbortSignal) => Promise<T>) {
    const scope = await currentAdminReadScope(req, db), actorId = req.sessionUser!.id, controller = new AbortController();
    const abort = () => controller.abort(), close = () => { if (!reply.raw.writableEnded) abort(); };
    req.raw.once("aborted", abort); reply.raw.once("close", close); if (req.raw.aborted) abort();
    try {
      const check = async () => { controller.signal.throwIfAborted(); if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current collection permission changed", 403); };
      const result = await run(actorId, scope.key, check, controller.signal); await check();
      reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie"); return result;
    } catch (error) {
      controller.signal.throwIfAborted(); if (error instanceof AppError) throw error;
      throw new AppError(ErrorCode.CONFLICT, "The configured collection source is unavailable; refresh and review it again", 409);
    } finally { req.raw.removeListener("aborted", abort); reply.raw.removeListener("close", close); }
  }
  app.get("/integrations/:id/media-collections", { schema: { params, querystring: empty, tags: ["integrations"] } }, (req, reply) =>
    scoped(req, reply, () => runtime.mediaServerCollections.list((req.params as { id: string }).id)));
  app.get("/media-collections/:id", { schema: { params, querystring: empty, tags: ["integrations"] } }, (req, reply) =>
    scoped(req, reply, () => runtime.mediaServerCollections.status((req.params as { id: string }).id)));
  app.post("/integrations/:id/media-collections/preview", { schema: { params, querystring: empty, body: mediaServerCollectionPreviewSchema, tags: ["integrations"] } }, (req, reply) =>
    scoped(req, reply, (actorId, key, check, signal) => runtime.mediaServerCollections.preview((req.params as { id: string }).id, req.body, actorId, key, check, signal)));
  app.post("/integrations/:id/media-collections/publish", { schema: { params, querystring: empty, body: z.object({ previewToken: z.uuid() }).strict(), tags: ["integrations"] } }, async (req, reply) => {
    const result = await scoped(req, reply, (actorId, key, check, signal) => runtime.mediaServerCollections.enqueue((req.params as { id: string }).id,
      (req.body as { previewToken: string }).previewToken, actorId, key, async trx => {
        await currentAdminDatabaseWrite(req, runtime, "media-collections.publish")(trx);
        await runtime.effectBrokerForDatabase(trx).require("EXTERNAL_MUTATION", "media-collections.publish");
      }, async (trx, operationId, ruleId, ownerId) => (await runtime.engine.enqueueInTransaction(trx, "media-collections.publish", { operationId },
        { actorUserId: ownerId, resourceRef: `media-collection:${ruleId}`, maxAttempts: 1, timeoutMs: 1_800_000 })).id, check, signal));
    return reply.code(202).send(result);
  });
  app.post("/media-collections/:id/disable", { schema: { params, querystring: empty, body: z.object({ expectedRevision: z.uuid(), retire: z.boolean().default(false) }).strict(), tags: ["integrations"] } },
    (req, reply) => scoped(req, reply, actorId => { const input = req.body as { expectedRevision: string; retire: boolean };
      return runtime.mediaServerCollections.disable((req.params as { id: string }).id, input.expectedRevision, actorId, input.retire, currentAdminDatabaseWrite(req, runtime, "media-collections.disable")); }));
}

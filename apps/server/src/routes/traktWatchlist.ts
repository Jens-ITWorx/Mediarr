import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { traktWatchlistSaveSchema, type createTraktWatchlistService, type TraktWatchlistEnqueue } from "../services/traktWatchlist.js";

export function registerTraktWatchlistRoutes(app: FastifyInstance, db: Db,
  runtime: Pick<Runtime, "engine" | "authorizeDatabaseMutation"> & { traktWatchlist: ReturnType<typeof createTraktWatchlistService> }) {
  const empty = z.object({}).strict(), path = "/integrations/trakt/watchlist";
  const enqueue: TraktWatchlistEnqueue = async (trx, type, payload, options) =>
    (await runtime.engine.enqueueInTransaction(trx, type, payload, options)).id;
  async function scoped<T>(req: FastifyRequest, reply: FastifyReply,
    run: (actorId: string, key: string, check: () => Promise<void>, signal: AbortSignal) => Promise<T>) {
    const scope = await currentAdminReadScope(req, db), actorId = req.sessionUser!.id;
    const controller = new AbortController(), abort = () => controller.abort(), close = () => { if (!reply.raw.writableEnded) abort(); };
    req.raw.once("aborted", abort); reply.raw.once("close", close); if (req.raw.aborted) abort();
    try {
      const check = async () => {
        controller.signal.throwIfAborted();
        if ((await currentAdminReadScope(req, db)).key !== scope.key)
          throw new AppError(ErrorCode.FORBIDDEN, "Current Trakt watchlist permission changed", 403);
      };
      const result = await run(actorId, scope.key, check, controller.signal);
      await check(); reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie"); return result;
    } catch (error) {
      controller.signal.throwIfAborted();
      if (error instanceof AppError) throw error;
      throw new AppError(ErrorCode.CONFLICT, "The current Trakt watchlist is unavailable; review the linked account", 409);
    } finally { req.raw.removeListener("aborted", abort); reply.raw.removeListener("close", close); }
  }
  app.get(path, { schema: { querystring: empty, tags: ["integrations"] } }, (req, reply) => scoped(req, reply, () => runtime.traktWatchlist.status()));
  app.post(`${path}/preview`, { schema: { body: empty, querystring: empty, tags: ["integrations"] } },
    (req, reply) => scoped(req, reply, (actorId, key, check, signal) => runtime.traktWatchlist.preview(actorId, key, check, signal)));
  app.put(path, { schema: { body: traktWatchlistSaveSchema, querystring: empty, tags: ["integrations"] } },
    (req, reply) => scoped(req, reply, (actorId, key, check, signal) => runtime.traktWatchlist.save(traktWatchlistSaveSchema.parse(req.body), actorId, key,
      currentAdminDatabaseWrite(req, runtime, "trakt.watchlist-policy"), enqueue, check, signal)));
  app.post(`${path}/sync`, { schema: { body: empty, querystring: empty, tags: ["integrations"] } }, async (req, reply) => {
    const result = await scoped(req, reply, () => runtime.traktWatchlist.enqueueSync(currentAdminDatabaseWrite(req, runtime, "trakt.watchlist-sync"), enqueue));
    return reply.code(202).send(result);
  });
}

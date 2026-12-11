import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { z } from "zod";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import {
  readWatchedDownsizeSettings,
  saveWatchedDownsizeSettings,
  watchedDownsizeBody,
  watchedDownsizeProposals,
  reviewWatchedDownsize,
  type WatchedDownsizeProof,
} from "../services/watchedDownsize.js";

/** Explicit integration opt-in: an older retention command must never ignore replacement proof. */
export interface WatchedDownsizePort {
  requestRetention(
    proof: WatchedDownsizeProof,
    context: { actorId: string; correlationId: string; authorize: (trx: Db) => Promise<void> }
  ): Promise<unknown>;
}
export function registerWatchedDownsizeRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "authorizeDatabaseMutation" | "workbench">,
  port?: WatchedDownsizePort
): void {
  const profileParams = z.object({ profileId: z.string().uuid() }).strict();
  const reviewParams = profileParams.extend({ sourceRepresentationId: z.string().uuid() });
  const query = z
    .object({
      after: z.string().max(2000).optional(),
      limit: z.coerce.number().int().min(1).max(25).default(25),
    })
    .strict();
  const restoreBody = z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
  const unchanged = async (req: FastifyRequest, key: string, transaction: Db = db) => {
    if ((await currentAdminReadScope(req, transaction)).key !== key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current watched-downsize scope changed.", 403);
  };
  app.get(
    "/video/watched-downsize/:profileId",
    { schema: { params: profileParams, tags: ["settings"] } },
    async (req) => {
      const scope = await currentAdminReadScope(req, db),
        result = await readWatchedDownsizeSettings(db, profileParams.parse(req.params).profileId);
      await unchanged(req, scope.key);
      return result;
    }
  );
  app.put(
    "/video/watched-downsize/:profileId",
    { schema: { params: profileParams, body: watchedDownsizeBody, tags: ["settings"] } },
    async (req) =>
      saveWatchedDownsizeSettings(
        db,
        profileParams.parse(req.params).profileId,
        req.body,
        currentAdminDatabaseWrite(req, runtime, "video.watched-downsize.configure")
      )
  );
  app.get(
    "/video/watched-downsize/:profileId/proposals",
    { schema: { params: profileParams, querystring: query, tags: ["library"] } },
    async (req) => {
      const scope = await currentAdminReadScope(req, db),
        input = query.parse(req.query);
      const result = await watchedDownsizeProposals(
        db,
        profileParams.parse(req.params).profileId,
        scope.adult,
        { limit: input.limit, ...(input.after ? { after: input.after } : {}) }
      );
      await unchanged(req, scope.key);
      return result;
    }
  );
  app.post(
    "/video/watched-downsize/:profileId/:sourceRepresentationId/preview",
    { schema: { params: reviewParams, body: z.object({}).strict(), tags: ["library"] } },
    async (req) => {
      const scope = await currentAdminReadScope(req, db),
        params = reviewParams.parse(req.params);
      const { view } = await reviewWatchedDownsize(
        db,
        runtime.workbench.roots(),
        params.profileId,
        params.sourceRepresentationId,
        scope.adult
      );
      await unchanged(req, scope.key);
      return view;
    }
  );
  app.post(
    "/video/watched-downsize/:profileId/:sourceRepresentationId/retire",
    { schema: { params: reviewParams, body: restoreBody, tags: ["library"] } },
    async (req, reply) => {
      const scope = await currentAdminReadScope(req, db),
        params = reviewParams.parse(req.params);
      if (!port)
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          "The guarded replacement-retirement executor is unavailable.",
          503
        );
      const { view, proof } = await reviewWatchedDownsize(
        db,
        runtime.workbench.roots(),
        params.profileId,
        params.sourceRepresentationId,
        scope.adult
      );
      if (!proof || view.revision !== restoreBody.parse(req.body).expectedRevision)
        throw new AppError(
          ErrorCode.CONFLICT,
          "The replacement or its review changed; review both versions again.",
          409
        );
      const current = currentAdminDatabaseWrite(
        req,
        runtime,
        "video.watched-downsize.retire",
        proof.resourceRef
      );
      const authorize = async (trx: Db) => {
        await current(trx);
        await unchanged(req, scope.key, trx);
      };
      await db.transaction().execute(authorize);
      await unchanged(req, scope.key);
      const result = await port.requestRetention(proof, {
        actorId: req.sessionUser!.id,
        correlationId: req.id,
        authorize,
      });
      if (result && typeof result === "object" && "status" in result && result.status === "queued")
        reply.code(202);
      return result;
    }
  );
}

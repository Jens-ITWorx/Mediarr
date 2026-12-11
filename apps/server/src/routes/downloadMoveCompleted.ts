import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  downloadMoveParamsSchema,
  downloadMoveBrowseSchema,
  downloadMovePreviewInputSchema,
  downloadMoveApplySchema,
} from "@mediarr/contracts/requests/download-move-completed";
import { z } from "zod";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { assertClientJobVisible } from "../services/adultScope.js";
import { DownloadMoveTargetError } from "../services/downloadMoveTarget.js";
import type { DownloadMoveCompletedService } from "../services/downloadMoveCompleted.js";
import type { Runtime } from "../services/runtime.js";
/** No raw path mutation endpoint. The only write accepts a one-shot server review and explicit confirmation. */
export function registerDownloadMoveCompletedRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "authorizeDatabaseMutation"> & {
    downloadMoveCompleted: DownloadMoveCompletedService;
  }
) {
  const service = runtime.downloadMoveCompleted,
    base = "/download-clients/:id/jobs/:externalId/move-completed";
  const access = (req: FastifyRequest) => async () => {
    if (req.raw.aborted)
      throw new AppError(ErrorCode.CONFLICT, "Client request was cancelled", 409);
    const scope = await currentAdminReadScope(req, db),
      { id, externalId } = req.params as { id: string; externalId: string };
    await assertClientJobVisible(req, db, id, externalId);
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current privacy scope changed", 403);
    const actor = req.sessionUser;
    if (!actor) throw new AppError(ErrorCode.FORBIDDEN, "Current account changed", 403);
    return { ...scope, actorUserId: actor.id };
  };
  const run = async <T>(req: FastifyRequest, reply: FastifyReply, work: () => Promise<T>) => {
    reply.header("cache-control", "no-store");
    const before = await access(req)();
    try {
      const value = await work();
      if ((await access(req)()).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current privacy scope changed", 403);
      return value;
    } catch (error) {
      if (error instanceof DownloadMoveTargetError)
        throw new AppError(
          ErrorCode.CONFLICT,
          "Refresh the destination review before changing this client",
          409,
          { reason: error.reason }
        );
      throw error;
    }
  };
  app.get(
    `${base}/roots`,
    { schema: { params: downloadMoveParamsSchema, tags: ["download-clients"] } },
    (req, reply) =>
      run(req, reply, () => service.roots(downloadMoveParamsSchema.parse(req.params).id))
  );
  app.get(
    `${base}/folders`,
    {
      schema: {
        params: downloadMoveParamsSchema,
        querystring: downloadMoveBrowseSchema,
        tags: ["download-clients"],
      },
    },
    (req, reply) =>
      run(req, reply, () =>
        service.browse(
          downloadMoveParamsSchema.parse(req.params).id,
          downloadMoveBrowseSchema.parse(req.query)
        )
      )
  );
  app.post(
    `${base}/preview`,
    {
      schema: {
        params: downloadMoveParamsSchema,
        body: downloadMovePreviewInputSchema,
        tags: ["download-clients"],
      },
    },
    (req, reply) =>
      run(req, reply, () => {
        const { id, externalId } = downloadMoveParamsSchema.parse(req.params);
        return service.preview(id, externalId, req.body, access(req));
      })
  );
  app.put(
    base,
    {
      schema: {
        params: downloadMoveParamsSchema,
        body: downloadMoveApplySchema,
        tags: ["download-clients"],
      },
    },
    (req, reply) =>
      run(req, reply, () => {
        const { id, externalId } = downloadMoveParamsSchema.parse(req.params);
        return service.apply(
          id,
          externalId,
          req.body,
          access(req),
          currentAdminDatabaseWrite(req, runtime, "download.moveCompleted")
        );
      })
  );
  app.get(
    `${base}/operations/:operationId`,
    {
      schema: {
        params: downloadMoveParamsSchema.extend({ operationId: z.uuid() }),
        tags: ["download-clients"],
      },
    },
    (req, reply) =>
      run(req, reply, () => {
        const { id, externalId, operationId } = downloadMoveParamsSchema
          .extend({ operationId: z.uuid() })
          .parse(req.params);
        return service.status(id, externalId, operationId, access(req));
      })
  );
}

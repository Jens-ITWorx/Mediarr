import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  comicCreatorParamsSchema,
  comicCreatorFilterSchema,
  comicCreatorIndexSchema,
} from "@mediarr/contracts/requests/comic-issue-creators";
import type { Db } from "@mediarr/database";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import type { ComicIssueCreators } from "../services/comicIssueCreators.js";
/** One issue observation or an explicit bounded indexing job. GET never opens archives. */
export function registerComicIssueCreatorRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: {
    comicIssueCreators: ComicIssueCreators;
    enqueueComicCreatorIndex: (
      actorId: string,
      current: (db?: Db) => Promise<void>
    ) => Promise<{ jobId: string }>;
  }
) {
  const read = async <T>(req: FastifyRequest, reply: FastifyReply, work: () => Promise<T>) => {
    reply.header("cache-control", "no-store");
    const before = await currentVideoComparisonScope(req, db),
      value = await work();
    if ((await currentVideoComparisonScope(req, db)).key !== before.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current comic read scope changed", 403);
    return value;
  };
  const active = async (req: FastifyRequest) => {
    const before = await currentAdminReadScope(req, db);
    return async (trx: Db = db) => {
      if (req.raw.aborted || (await currentAdminReadScope(req, trx)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current comic observation scope changed", 403);
    };
  };
  app.get(
    "/comics/issues/:id/creators",
    { schema: { params: comicCreatorParamsSchema, tags: ["comics"] } },
    (req, reply) =>
      read(req, reply, () =>
        runtime.comicIssueCreators.read(comicCreatorParamsSchema.parse(req.params).id)
      )
  );
  app.get(
    "/comics/creators/library",
    { schema: { querystring: comicCreatorFilterSchema, tags: ["comics"] } },
    (req, reply) => read(req, reply, () => runtime.comicIssueCreators.library(req.query))
  );
  app.post(
    "/comics/issues/:id/creators/observe",
    { schema: { params: comicCreatorParamsSchema, tags: ["comics"] } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const assertActive = await active(req),
        controller = new AbortController(),
        abort = () => controller.abort(new Error("Comic observation cancelled"));
      const closed = () => {
        if (!reply.raw.writableEnded) abort();
      };
      req.raw.once("aborted", abort);
      reply.raw.once("close", closed);
      try {
        return await read(req, reply, () =>
          runtime.comicIssueCreators.observe(comicCreatorParamsSchema.parse(req.params).id, {
            signal: controller.signal,
            assertActive,
          })
        );
      } finally {
        req.raw.off("aborted", abort);
        reply.raw.off("close", closed);
      }
    }
  );
  app.post(
    "/comics/creators/index",
    { schema: { body: comicCreatorIndexSchema, tags: ["comics"] } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      comicCreatorIndexSchema.parse(req.body);
      const actor = requireAdmin(req),
        assertActive = await active(req);
      await assertActive();
      const result = await runtime.enqueueComicCreatorIndex(actor.id, assertActive);
      await assertActive();
      return reply.code(202).send(result);
    }
  );
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  creatorFollowCommitSchema,
  creatorFollowSelectionSchema,
  creatorFollowSearchInputSchema,
  creatorFollowOptionsQuerySchema,
  creatorFollowListQuerySchema,
} from "@mediarr/contracts/requests/creator-follow";
import { requireAdmin } from "../plugins/auth.js";
import type { CreatorFollowService } from "../services/creatorFollow.js";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import type { Runtime } from "../services/runtime.js";

async function cancellable<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  read: (signal: AbortSignal) => Promise<T>
) {
  const controller = new AbortController(),
    abort = () => controller.abort(new Error("Creator catalogue request aborted")),
    closed = () => {
      if (!reply.raw.writableEnded) abort();
    };
  request.raw.once("aborted", abort);
  reply.raw.once("close", closed);
  if (request.raw.aborted) abort();
  try {
    return await read(controller.signal);
  } finally {
    request.raw.off("aborted", abort);
    reply.raw.off("close", closed);
  }
}
/** Only explicit, current-admin review writes a follow. Lock-screen or provider discovery never does. */
export function registerCreatorFollowRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "authorizeDatabaseMutation"> & { creatorFollow: CreatorFollowService }
) {
  const service = runtime.creatorFollow;
  const read = async <T>(
    req: FastifyRequest,
    reply: FastifyReply,
    work: (actorId: string) => Promise<T>
  ) => {
    reply.header("cache-control", "no-store");
    const actor = requireAdmin(req),
      scope = await currentAdminReadScope(req, db),
      value = await work(actor.id);
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(
        ErrorCode.FORBIDDEN,
        "Current account or privacy scope changed. Reload this review.",
        403
      );
    return value;
  };
  app.get(
    "/creator-follows",
    { schema: { querystring: creatorFollowListQuerySchema, tags: ["monitoring"] } },
    async (req, reply) => read(req, reply, (id) => service.list(id, req.query))
  );
  app.get(
    "/creator-follows/options",
    { schema: { querystring: creatorFollowOptionsQuerySchema, tags: ["monitoring"] } },
    async (req, reply) => read(req, reply, (id) => service.optionsView(req.query, id))
  );
  app.post(
    "/creator-follows/people/search",
    { schema: { body: creatorFollowSearchInputSchema, tags: ["monitoring"] } },
    async (req, reply) => {
      return read(req, reply, (id) =>
        cancellable(req, reply, (signal) => service.search(req.body, id, signal))
      );
    }
  );
  app.post(
    "/creator-follows/preview",
    { schema: { body: creatorFollowSelectionSchema, tags: ["monitoring"] } },
    async (req, reply) => {
      return read(req, reply, (id) =>
        cancellable(req, reply, (signal) => service.preview(req.body, id, signal))
      );
    }
  );
  app.put(
    "/creator-follows",
    { schema: { body: creatorFollowCommitSchema, tags: ["monitoring"] } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return service.save(
        req.body,
        requireAdmin(req).id,
        currentAdminDatabaseWrite(req, runtime, "creator.follow.configure")
      );
    }
  );
}

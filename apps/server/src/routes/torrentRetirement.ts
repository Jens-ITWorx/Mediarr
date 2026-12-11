import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import {
  torrentRetirementParamsSchema as params,
  torrentRetirementApplySchema as body,
  torrentRetirementReconcileSchema,
  type TorrentRetirementApply,
} from "@mediarr/contracts/torrent-retirement";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";

/** Finding-bound admin workflow. GET only reviews; every POST remains default-denied in Observe. */
export function registerTorrentRetirementRoutes(
  app: FastifyInstance,
  _db: Db,
  runtime: Runtime
): void {
  app.get(
    "/ownership/torrents/:torrentId/retirement",
    { schema: { params, tags: ["ownership"] } },
    async (req) => {
      const actor = requireAdmin(req);
      return runtime.torrentRetirement.review(
        (req.params as { torrentId: string }).torrentId,
        actor.id
      );
    }
  );
  app.post(
    "/ownership/torrents/:torrentId/retirement",
    { schema: { params, body, tags: ["ownership"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const result = await runtime.torrentRetirement.apply(
        (req.params as { torrentId: string }).torrentId,
        (req.body as TorrentRetirementApply).expectedRevision,
        actor.id,
        req.id
      );
      return reply.code(202).send(result);
    }
  );
  app.post(
    "/ownership/torrents/:torrentId/retirement/reconcile",
    { schema: { params, body: torrentRetirementReconcileSchema, tags: ["ownership"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      return reply
        .code(202)
        .send(
          await runtime.torrentRetirement.enqueueReconcile(
            (req.params as { torrentId: string }).torrentId,
            actor.id,
            req.id
          )
        );
    }
  );
}

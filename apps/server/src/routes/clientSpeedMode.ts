import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Runtime } from "../services/runtime.js";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";

export function registerClientSpeedModeRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "clientSpeedModes" | "engine" | "authorizeDatabaseMutation">) {
  const params = z.object({ id: z.uuid() }).strict();
  app.post("/download-clients/:id/speed-mode/preview", { schema: { params, body: z.object({}).strict(), tags: ["download-clients"] } }, async req => {
    const scope = await currentAdminReadScope(req, db), { id } = req.params as { id: string };
    const abort = new AbortController(), cancel = () => abort.abort(); req.raw.once("aborted", cancel);
    try {
      const result = await runtime.clientSpeedModes.preview(id, scope.key, abort.signal);
      if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current client administration scope changed", 403);
      return result;
    } finally { req.raw.removeListener("aborted", cancel); }
  });
  app.post("/download-clients/:id/speed-mode", { schema: { params, body: z.object({ previewToken: z.uuid(), enabled: z.boolean() }).strict(), tags: ["download-clients"] } }, async (req, reply) => {
    const actor = requireAdmin(req), scope = await currentAdminReadScope(req, db), { id } = req.params as { id: string };
    const body = req.body as { previewToken: string; enabled: boolean };
    const authorize = currentAdminDatabaseWrite(req, runtime, "download-client.speed-mode.enqueue");
    const queued = await db.transaction().execute(async trx => {
      await authorize(trx);
      const payload = runtime.clientSpeedModes.consume(id, body.previewToken, body.enabled, scope.key);
      const result = await runtime.engine.enqueueInTransaction(trx, "download-clients.speed-mode", payload, {
        actorUserId: actor.id, resourceRef: `download-client:${id}`, idempotencyKey: `client-speed-mode:${id}:${body.previewToken}`,
        maxAttempts: 1, timeoutMs: 30_000, workload: "interactive",
      });
      await authorize(trx); return result;
    });
    return reply.code(202).send({ jobId: queued.id });
  });
}

import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { Runtime } from "../services/runtime.js";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { confirmPushJobRetry, previewPushJobRetry, pushRetryTokenSchema } from "../services/pushJobRetry.js";

export function registerPushJobRetryRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "effectBrokerForDatabase" | "authorizeDatabaseMutation">) {
  const params = z.object({ id: z.string().uuid() }).strict();
  app.get("/push/jobs/:id/retry-preview", { schema: { params, tags: ["jobs"] } }, async req => {
    const actor = requireAdmin(req), scope = await currentAdminReadScope(req, db);
    const result = await previewPushJobRetry(db, runtime, (req.params as { id: string }).id, actor.id, scope.key);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current retry scope changed.", 403);
    return result;
  });
  app.post("/push/jobs/:id/retry", { schema: { params, body: z.object({ reviewToken: pushRetryTokenSchema }).strict(), tags: ["jobs"] } }, async (req, reply) => {
    const actor = requireAdmin(req), scope = await currentAdminReadScope(req, db);
    const result = await confirmPushJobRetry(db, runtime, (req.params as { id: string }).id, actor.id, scope.key,
      (req.body as { reviewToken: string }).reviewToken, currentAdminDatabaseWrite(req, runtime, "push.job.retry"));
    reply.code(202); return result;
  });
}

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { DomainImportCompletionConflict, ImportJournalProofConflict } from "@mediarr/storage";
import type { Runtime } from "../services/runtime.js";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { domainImportRecoveryPreview, enqueueDomainImportRecovery, listDomainImportRecoveries } from "../services/domainImportReview.js";

const params = z.object({ planId: z.uuid() });
const body = z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
function rethrow(error: unknown): never {
  if (error instanceof DomainImportCompletionConflict || error instanceof ImportJournalProofConflict)
    throw new AppError(ErrorCode.CONFLICT, "Original import evidence needs review; no new download or plan was started", 409);
  throw error;
}
export async function registerDomainImportRecoveryRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  app.get("/import-completions", async (req, reply) => {
    requireAdmin(req);
    const scope = await currentAdminReadScope(req, db);
    const query = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(512).optional() }).strict().parse(req.query);
    const result = await listDomainImportRecoveries(db, query);
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current import recovery read authority changed", 403);
    return reply.header("Cache-Control", "no-store").send(result);
  });
  app.get("/import-completions/:planId/recovery", async (req, reply) => {
    requireAdmin(req);
    const scope = await currentAdminReadScope(req, db), { planId } = params.parse(req.params);
    try {
      const result = await domainImportRecoveryPreview(db, planId);
      if ((await currentAdminReadScope(req, db)).key !== scope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current import recovery read authority changed", 403);
      return reply.header("Cache-Control", "no-store").send(result);
    } catch (error) { rethrow(error); }
  });
  app.post("/import-completions/:planId/recovery", async (req, reply) => {
    const actor = requireAdmin(req), { planId } = params.parse(req.params), value = body.parse(req.body);
    try {
      const result = await enqueueDomainImportRecovery(db, runtime, { planId, expectedRevision: value.expectedRevision, actorId: actor.id },
        currentAdminDatabaseWrite(req, runtime, "domain.import.recover"));
      return reply.code(202).header("Cache-Control", "no-store").send(result);
    } catch (error) { rethrow(error); }
  });
}

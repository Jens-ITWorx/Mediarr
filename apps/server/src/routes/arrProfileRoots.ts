import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { applyArrProfileRoots, reviewArrProfileRoots } from "../services/arrProfileRoots.js";
import { createBackup, verifyBackup } from "../services/backup.js";
import { currentAdminArrProfileRoots } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import type { Runtime } from "../services/runtime.js";

const path = "/migration/arr/profile-roots";
const scope = z.enum(["imported", "defaults"]).default("imported");
const query = z.object({ scope });
const body = z.strictObject({ scope, revision: z.string().regex(/^[a-f0-9]{64}$/) });

export function registerArrProfileRoots(
  app: FastifyInstance, db: Db, runtime: Runtime, config: Pick<AppConfig, "dataDir" | "database">
) {
  app.get(path, { schema: { querystring: query, tags: ["migration"] } }, async req => {
    await currentAdminReadScope(req, db);
    return reviewArrProfileRoots(db, runtime, config.dataDir, (req.query as z.infer<typeof query>).scope);
  });
  app.post(path, { schema: { body, tags: ["migration"] } }, async req => {
    const actor = requireAdmin(req);
    const authorize = currentAdminArrProfileRoots(req, runtime);
    const { scope, revision } = req.body as z.infer<typeof body>;
    await db.transaction().execute(authorize);
    const review = await reviewArrProfileRoots(db, runtime, config.dataDir, scope);
    if (review.revision !== revision || review.profiles.length === 0)
      throw new AppError(ErrorCode.CONFLICT, "The profile destinations changed. Review them again.", 409);
    await runtime.effectBroker.require("FILESYSTEM_WRITE", "migration.arr.backup");
    const backup = await createBackup(db, config);
    if (!(await verifyBackup(config, backup.name)).ok)
      throw new AppError(ErrorCode.CONFLICT, "The pre-change recovery snapshot could not be verified.", 409);
    return applyArrProfileRoots(db, runtime, config.dataDir, {
      scope, revision, backup: backup.name, actor: actor.id, correlationId: req.id,
    }, authorize);
  });
}

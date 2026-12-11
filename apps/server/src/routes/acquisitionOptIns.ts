import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { optInUpdateSchema, readAcquisitionOptIns, writeAcquisitionOptIn } from "../services/acquisitionOptIns.js";
import { readHeldGrabs } from "../services/heldGrabs.js";
import { adultNotFound, isAdultIdentity } from "../services/adultScope.js";
import { explainUpgradeStop } from "../services/upgradeStop.js";
import type { Runtime } from "../services/runtime.js";
import { refreshImportFloor } from "../services/importFloor.js";

/**
 * FE014 / FE021 / FE022 / FE082 — opt-in acquisition rules (all off by default) and the
 * read-only views that explain them. The PUT is an ordinary guarded settings write: refused by
 * the central deny-all route gate and by the mutation guard in the write transaction.
 */
export function registerAcquisitionOptInRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get("/acquisition/opt-ins", { schema: { tags: ["acquisition"] } }, async (req) => {
    requireAdmin(req);
    return readAcquisitionOptIns(db);
  });

  app.put("/acquisition/opt-ins", { schema: { body: optInUpdateSchema, tags: ["acquisition"] } }, async (req) => {
    requireAdmin(req);
    const update = optInUpdateSchema.parse(req.body);
    const op = `acquisition.optIns.${update.key}`;
    const mutation = await runtime.mutationGuard.authorize(op, "mutate");
    if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 503);
    await writeAcquisitionOptIn(db, update, async (trx) => (await runtime.authorizeDatabaseMutation(trx, op)) !== null);
    if (update.key === "importMinFreeSpace") await refreshImportFloor(db);
    return readAcquisitionOptIns(db);
  });

  // FE082: grabs currently held because their client was down (privately scoped items left out).
  app.get("/downloads/held-grabs", { schema: { tags: ["download-clients"] } }, async (req) => {
    requireAdmin(req);
    return readHeldGrabs(db);
  });

  // FE014: why upgrade searches stop (or continue) for one title under the opt-in rule.
  app.get("/acquisition/upgrade-stop/:kind/:id", { schema: { tags: ["acquisition"] } }, async (req) => {
    requireAdmin(req);
    const { kind, id } = req.params as { kind: string; id: string };
    if ((kind !== "movie" && kind !== "series") || !/^[0-9a-f-]{36}$/i.test(id))
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Unknown title", 400);
    if (await isAdultIdentity(db, id)) throw adultNotFound();
    return explainUpgradeStop(db, kind, id);
  });
}

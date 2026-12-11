import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { videoUpgradeBudgetBody, readVideoUpgradeBudgetSettings, saveVideoUpgradeBudgetSettings } from "../services/videoUpgradeBudget.js";
import type { Runtime } from "../services/runtime.js";

export function registerVideoUpgradeBudgetRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "authorizeDatabaseMutation">): void {
  app.get("/video-upgrade-budget", { schema: { tags: ["settings"] } }, async req => {
    const scope = await currentAdminReadScope(req, db), result = await readVideoUpgradeBudgetSettings(db);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current upgrade budget read scope changed.", 403);
    return result;
  });
  app.put("/video-upgrade-budget", { schema: { body: videoUpgradeBudgetBody, tags: ["settings"] } }, async req =>
    saveVideoUpgradeBudgetSettings(db, videoUpgradeBudgetBody.parse(req.body), currentAdminDatabaseWrite(req, runtime, "video.upgrade-budget.configure")));
}

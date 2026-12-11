import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { posterPreferenceBody, readPosterPreference, savePosterPreference } from "../services/posterPreference.js";
import type { Runtime } from "../services/runtime.js";

export function registerPosterPreferenceRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "authorizeDatabaseMutation">): void {
  app.get("/poster-preference", { schema: { tags: ["settings"] } }, async req => {
    const scope = await currentAdminReadScope(req, db), result = await readPosterPreference(db);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current poster settings read scope changed.", 403);
    return result;
  });
  app.put("/poster-preference", { schema: { body: posterPreferenceBody, tags: ["settings"] } }, async req =>
    savePosterPreference(db, posterPreferenceBody.parse(req.body), currentAdminDatabaseWrite(req, runtime, "artwork.poster-preference.configure")));
}

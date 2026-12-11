import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { z } from "zod";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { locateActivityFolder } from "../services/activityPathBrowser.js";

export function registerActivityPathBrowserRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "workbench">) {
  app.get("/activity/path-location", { schema: { querystring: z.object({ path: z.string().min(1).max(4096) }).strict() } }, async req => {
    const scope = await currentAdminReadScope(req, db), roots = runtime.workbench.roots(), revision = JSON.stringify(roots);
    const result = await locateActivityFolder(roots, (req.query as { path: string }).path, scope.adult);
    if ((await currentAdminReadScope(req, db)).key !== scope.key || JSON.stringify(runtime.workbench.roots()) !== revision)
      throw new AppError(ErrorCode.FORBIDDEN, "The current folder read scope changed.", 403);
    return result;
  });
}

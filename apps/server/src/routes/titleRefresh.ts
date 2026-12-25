import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import type { Runtime } from "../services/runtime.js";
import { refreshTitle, type TitleRefreshKind } from "../services/titleRefresh.js";

const params = z.object({ id: z.string().min(1).max(128) }).strict();

/** "Refresh & Scan" for one movie or series (admin; guarded like every library change). */
export function registerTitleRefreshRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  for (const kind of ["movie", "series"] as const satisfies readonly TitleRefreshKind[]) {
    app.post(
      kind === "movie" ? "/movies/:id/refresh" : "/series/:id/refresh",
      { schema: { params, tags: ["library"] } },
      async (req, reply) => {
        requireAdmin(req);
        const scope = await currentVideoComparisonScope(req, db);
        const result = await refreshTitle(db, runtime, kind, (req.params as { id: string }).id, scope, req.id);
        reply.code(202);
        return result;
      }
    );
  }
}

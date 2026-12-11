import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { coldArchiveProposals } from "../services/coldArchive.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import type { Runtime } from "../services/runtime.js";

export function registerColdArchiveRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get(
    "/storage/cold-archive/proposals",
    {
      schema: {
        tags: ["storage"],
        querystring: z
          .object({
            domain: z.enum(["movie", "series"]).default("movie"),
            after: z.string().min(1).max(200).optional(),
            limit: z.coerce.number().int().min(1).max(100).default(25),
          })
          .strict(),
      },
    },
    async (req) => {
      const scope = await currentAdminReadScope(req, db);
      const query = req.query as { domain: "movie" | "series"; after?: string; limit: number };
      const result = await coldArchiveProposals({
        db,
        roots: runtime.workbench.roots(),
        adult: scope.adult,
        domain: query.domain,
        limit: query.limit,
        ...(query.after ? { after: query.after } : {}),
      });
      const current = await currentAdminReadScope(req, db);
      if (scope.key !== current.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current storage review scope changed.", 403);
      return result;
    }
  );
}

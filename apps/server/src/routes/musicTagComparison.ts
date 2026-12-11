import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { Runtime } from "../services/runtime.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { getMusicTagComparisonPage } from "../services/musicTagComparisonPage.js";

export function registerMusicTagComparisonRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  app.get("/music/albums/:albumId/editions/:editionId/tag-comparisons", { schema: {
    params: z.object({ albumId: z.uuid(), editionId: z.uuid() }).strict(),
    querystring: z.object({ offset: z.coerce.number().int().min(0).max(10000).default(0), limit: z.coerce.number().int().min(1).max(100).default(50) }).strict(), tags: ["music"],
  } }, async req => {
    const scope = await currentVideoComparisonScope(req, db);
    const result = await getMusicTagComparisonPage(db, runtime, { ...req.params as { albumId: string; editionId: string }, ...req.query as { offset: number; limit: number } });
    if ((await currentVideoComparisonScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current account or privacy scope changed", 403);
    return result;
  });
}

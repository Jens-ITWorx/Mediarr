import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { z } from "zod";
import type { Runtime } from "../services/runtime.js";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { bookEditionCover, refreshBookEditionFacts, saveBookTranslationCredits, translationCreditsBody } from "../services/bookEditionFacts.js";
import { searchArtworkUrl } from "./artwork.js";

export function registerBookEditionFactsRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "metadata" | "authorizeDatabaseMutation">) {
  const params = z.object({ id: z.uuid() });
  app.post("/books/editions/:id/bibliography/refresh", { schema: { params, body: z.object({}).strict(), tags: ["books"] } }, async req => {
    const scope = await currentAdminReadScope(req, db), { id } = req.params as { id: string };
    const abort = new AbortController(), cancel = () => abort.abort(); req.raw.once("aborted", cancel);
    try {
      const result = await refreshBookEditionFacts(db, id, runtime.metadata, currentAdminDatabaseWrite(req, runtime, "books.edition.bibliography.refresh"), abort.signal);
      if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Edition read scope changed", 403);
      return result;
    } finally { req.raw.removeListener("aborted", cancel); }
  });
  app.put("/books/editions/:id/translation-credits", { schema: { params, body: translationCreditsBody, tags: ["books"] } }, async req => {
    const actor = requireAdmin(req), scope = await currentAdminReadScope(req, db);
    const result = await saveBookTranslationCredits(db, (req.params as { id: string }).id, translationCreditsBody.parse(req.body),
      currentAdminDatabaseWrite(req, runtime, "books.edition.translation-credits.edit"), actor.id);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Edition read scope changed", 403);
    return result;
  });
  app.get("/books/editions/:id/cover", { schema: { params, tags: ["books"] } }, async (req, reply) => {
    const scope = await currentVideoComparisonScope(req, db), cover = await bookEditionCover(db, (req.params as { id: string }).id);
    if ((await currentVideoComparisonScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Edition read scope changed", 403);
    const proxy = cover ? searchArtworkUrl(db, cover) : null;
    if (!proxy) throw new AppError(ErrorCode.NOT_FOUND, "Edition cover is unavailable", 404);
    return reply.redirect(proxy);
  });
}

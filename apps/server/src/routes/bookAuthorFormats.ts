import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { authorFormatAckSchema, authorFormatApplySchema, authorFormatParamsSchema, authorFormatReviewQuerySchema, authorFormatReviewSchema } from "@mediarr/contracts/requests/book-author-formats";
import { nowIso, type Db } from "@mediarr/database";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { freshPrivacyScope } from "../services/adultScope.js";
import { applyBookAuthorFormats, reviewBookAuthorFormats } from "../services/bookAuthorFormats.js";
import { SESSION_COOKIE } from "../services/sessions.js";
import type { Runtime } from "../services/runtime.js";

async function currentReadScope(req: FastifyRequest, db: Db) {
  const actor = requireAdmin(req), signed = req.cookies[SESSION_COOKIE], unsigned = signed ? req.unsignCookie(signed) : null;
  const token = unsigned?.valid ? unsigned.value : null;
  const session = token ? await db.selectFrom("sessions").innerJoin("users", "users.id", "sessions.user_id")
    .select(["users.id", "users.role", "users.disabled_at", "sessions.expires_at"])
    .where("sessions.token_hash", "=", createHash("sha256").update(token).digest("hex")).executeTakeFirst() : null;
  if (!session || session.id !== actor.id || session.role !== "admin" || session.disabled_at !== null || session.expires_at <= nowIso()) throw new AppError(ErrorCode.FORBIDDEN, "Current administrator session is unavailable", 403);
  const privacy = await freshPrivacyScope(req, db);
  return createHash("sha256").update(JSON.stringify([actor.id, actor.role, privacy.adult])).digest("hex");
}
export function registerBookAuthorFormatRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  app.get("/books/authors/:authorId/formats/review", { schema: { params: authorFormatParamsSchema, querystring: authorFormatReviewQuerySchema, response: { 200: authorFormatReviewSchema }, tags: ["books"] } }, async (req, reply) => {
    const controller = new AbortController(), abort = () => controller.abort(new Error("Author-format review disconnected"));
    const close = () => { if (!reply.raw.writableEnded) abort(); };
    req.raw.once("aborted", abort); reply.raw.once("close", close); if (req.raw.aborted || reply.raw.destroyed) abort();
    try {
      controller.signal.throwIfAborted();
      const scope = await currentReadScope(req, db), query = authorFormatReviewQuerySchema.parse(req.query), { authorId } = authorFormatParamsSchema.parse(req.params);
      return await reviewBookAuthorFormats(db, authorId, query.formats ? query.formats.split(",") : [], scope, { ...(query.after ? { after: query.after } : {}), ...(query.expectedRevision ? { expectedRevision: query.expectedRevision } : {}), signal: controller.signal,
        assertCurrent: async () => { if (await currentReadScope(req, db) !== scope) throw new AppError(ErrorCode.FORBIDDEN, "Current review scope changed", 403); } });
    } finally { req.raw.off("aborted", abort); reply.raw.off("close", close); }
  });
  app.put("/books/authors/:authorId/formats", { schema: { params: authorFormatParamsSchema, body: authorFormatApplySchema, response: { 200: authorFormatAckSchema }, tags: ["books"] } }, async req => {
    const { authorId } = authorFormatParamsSchema.parse(req.params), input = authorFormatApplySchema.parse(req.body), scope = await currentReadScope(req, db);
    const authority = currentAdminDatabaseWrite(req, runtime, "books.formats.edit");
    return applyBookAuthorFormats(db, authorId, input, scope, async trx => {
      await authority(trx);
      if (await currentReadScope(req, trx) !== scope) throw new AppError(ErrorCode.FORBIDDEN, "Current review scope changed", 403);
    });
  });
}

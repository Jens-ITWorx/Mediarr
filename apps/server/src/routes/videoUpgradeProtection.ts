import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError, ErrorCode, videoUpgradeProtectionParamsSchema, videoUpgradeProtectionSnapshotSchema, videoUpgradeProtectionWriteSchema, videoUpgradeProtectionReceiptSchema } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { freshPrivacyScope } from "../services/adultScope.js";
import { SESSION_COOKIE } from "../services/sessions.js";
import { lockVideoUpgradePrivacyGraph, readVideoUpgradeProtection, setVideoUpgradeProtection } from "../services/videoUpgradeProtection.js";
import type { Runtime } from "../services/runtime.js";

async function currentRead(req: FastifyRequest, db: Db): Promise<string> {
  const signed = req.cookies[SESSION_COOKIE], unsigned = signed ? req.unsignCookie(signed) : null, token = unsigned?.valid ? unsigned.value : null;
  const actor = req.sessionUser;
  const current = token ? await db.selectFrom("sessions").innerJoin("users", "users.id", "sessions.user_id").select(["users.id", "users.role", "users.disabled_at", "sessions.expires_at"]).where("sessions.token_hash", "=", createHash("sha256").update(token).digest("hex")).executeTakeFirst() : null;
  if (!current || !actor || current.id !== actor.id || current.role !== actor.role || current.disabled_at !== null || current.expires_at <= nowIso()) throw new AppError(ErrorCode.UNAUTHENTICATED, "Current video read authority is unavailable", 401);
  const privacy = await freshPrivacyScope(req, db);
  return createHash("sha256").update(JSON.stringify([token, current.id, current.role, privacy.adult])).digest("hex");
}
async function assertPrivacy(req: FastifyRequest, db: Db, kind: "movie" | "series", id: string): Promise<void> {
  const { adult } = await freshPrivacyScope(req, db); if (adult) return;
  const files = kind === "movie"
    ? sql`select ef.file_asset_id from movie_edition_files ef join movie_editions e on e.id=ef.edition_id where e.movie_identity_id=${id} union select rf.file_asset_id from movie_representation_files rf join movie_representations r on r.id=rf.representation_id join movie_editions e on e.id=r.edition_id where e.movie_identity_id=${id}`
    : sql`select ef.file_asset_id from episode_file_mappings ef join episodes e on e.identity_id=ef.episode_identity_id where e.series_identity_id=${id} union select rf.file_asset_id from episode_representation_files rf join episode_representations r on r.id=rf.representation_id join episodes e on e.identity_id=r.episode_identity_id where e.series_identity_id=${id}`;
  if ((await sql`select a.identity_id from adult_scenes a where a.file_asset_id in (${files}) limit 1`.execute(db)).rows.length) throw new AppError(ErrorCode.NOT_FOUND, "Video title not found", 404);
}
export function registerVideoUpgradeProtectionRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const schema = { params: videoUpgradeProtectionParamsSchema, tags: ["library"] };
  app.get("/library/:kind/:id/upgrade-protection", { schema: { ...schema, response: { 200: videoUpgradeProtectionSnapshotSchema } } }, async (req, reply) => {
    const { kind, id } = videoUpgradeProtectionParamsSchema.parse(req.params), controller = new AbortController();
    const abort = () => controller.abort(new Error("Upgrade protection read disconnected")), close = () => { if (!reply.raw.writableEnded) abort(); };
    req.raw.once("aborted", abort); reply.raw.once("close", close);
    try {
      if (req.raw.aborted || reply.raw.destroyed) abort();
      const before = await currentRead(req, db); controller.signal.throwIfAborted(); await assertPrivacy(req, db, kind, id);
      const result = await readVideoUpgradeProtection(db, kind, id, controller.signal); controller.signal.throwIfAborted();
      await assertPrivacy(req, db, kind, id); if (before !== await currentRead(req, db)) throw new AppError(ErrorCode.FORBIDDEN, "Video read scope changed", 403);
      return result;
    } finally { req.raw.off("aborted", abort); reply.raw.off("close", close); }
  });
  app.put("/library/:kind/:id/upgrade-protection", { schema: { ...schema, body: videoUpgradeProtectionWriteSchema, response: { 200: videoUpgradeProtectionReceiptSchema } } }, async req => {
    const actor = requireAdmin(req), { kind, id } = videoUpgradeProtectionParamsSchema.parse(req.params);
    let lockedTransaction: Db | undefined;
    const privacy = async (trx: Db) => {
      if (lockedTransaction !== trx) { await lockVideoUpgradePrivacyGraph(trx, kind, actor.id); lockedTransaction = trx; }
      await assertPrivacy(req, trx, kind, id);
    };
    return setVideoUpgradeProtection(db, kind, id, req.body, actor.id, currentAdminDatabaseWrite(req, runtime, "library.upgrade-protection.set", `${kind}:${id}`), privacy);
  });
}

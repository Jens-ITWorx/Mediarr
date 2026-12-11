import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import { AppError, ErrorCode, videoUpgradeHistoryParamsSchema, videoUpgradeHistoryQuerySchema, videoUpgradeHistoryPageSchema, videoRecentUpgradesQuerySchema, videoRecentUpgradesPageSchema, type VideoUpgradeHistoryPage, type VideoRecentUpgradesPage } from "@mediarr/contracts";
import { SESSION_COOKIE } from "../services/sessions.js";
import { freshPrivacyScope } from "../services/adultScope.js";
import { assertVideoUpgradeEntriesVisible, readVideoUpgradeHistory, readRecentVideoUpgrades, type VideoHistoryReadScope } from "../services/videoUpgradeHistory.js";
import { VideoUpgradeHistoryCursor } from "../services/videoUpgradeHistoryCursor.js";

/** Pure reads of the CURRENT signed session/role/privacy; never updates session activity. */
async function currentScope(req: FastifyRequest, db: Db): Promise<VideoHistoryReadScope> {
  const actor = req.sessionUser, signed = req.cookies[SESSION_COOKIE], unsigned = signed ? req.unsignCookie(signed) : null, token = unsigned?.valid ? unsigned.value : null;
  const row = actor && token ? await db.selectFrom("sessions").innerJoin("users", "users.id", "sessions.user_id").select(["users.id", "users.role", "users.disabled_at", "sessions.expires_at"]).where("sessions.token_hash", "=", createHash("sha256").update(token).digest("hex")).executeTakeFirst() : null;
  if (!actor || !row || row.id !== actor.id || row.role !== actor.role || row.disabled_at !== null || row.expires_at <= nowIso() || req.raw.aborted) throw new AppError(ErrorCode.UNAUTHENTICATED, "Current signed-in read scope is unavailable", 401);
  const { adult } = await freshPrivacyScope(req, db);
  return { key: createHash("sha256").update(JSON.stringify([token, row.id, row.role, adult])).digest("hex"), adult };
}

export function registerVideoUpgradeHistoryRoutes(app: FastifyInstance, db: Db, config: Pick<AppConfig, "secretKey" | "secretKeyPrevious">): void {
  const codec = new VideoUpgradeHistoryCursor(config.secretKey, config.secretKeyPrevious ?? undefined);
  async function observed<T extends VideoUpgradeHistoryPage | VideoRecentUpgradesPage>(req: FastifyRequest, reply: FastifyReply, read: (scope: VideoHistoryReadScope, signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController(), abort = () => controller.abort(new Error("Upgrade-history read disconnected")), close = () => { if (!reply.raw.writableEnded) abort(); };
    req.raw.once("aborted", abort); reply.raw.once("close", close); if (req.raw.aborted || reply.raw.destroyed) abort();
    try {
      const initial = await currentScope(req, db); controller.signal.throwIfAborted();
      const result = await read(initial, controller.signal); controller.signal.throwIfAborted();
      const current = await currentScope(req, db); if (initial.key !== current.key) throw new AppError(ErrorCode.FORBIDDEN, "Upgrade-history read scope changed", 403);
      const ids = "entries" in result ? result.entries.map(entry => entry.id) : result.items.map(item => item.latestUpgrade.id);
      await assertVideoUpgradeEntriesVisible(db, ids, current); controller.signal.throwIfAborted();
      if ((await currentScope(req, db)).key !== initial.key) throw new AppError(ErrorCode.FORBIDDEN, "Upgrade-history read scope changed", 403);
      controller.signal.throwIfAborted(); return result;
    } finally { req.raw.off("aborted", abort); reply.raw.off("close", close); }
  }
  app.get("/library/:kind/:id/upgrade-history", { schema: { params: videoUpgradeHistoryParamsSchema, querystring: videoUpgradeHistoryQuerySchema, response: { 200: videoUpgradeHistoryPageSchema }, tags: ["library"] } }, (req, reply) => observed(req, reply, (scope, signal) => {
    const { kind, id } = videoUpgradeHistoryParamsSchema.parse(req.params), query = videoUpgradeHistoryQuerySchema.parse(req.query);
    return readVideoUpgradeHistory(db, { kind, id, limit: query.limit, ...(query.cursor ? { cursor: query.cursor } : {}) }, scope, codec, signal);
  }));
  app.get("/library/recent-upgrades", { schema: { querystring: videoRecentUpgradesQuerySchema, response: { 200: videoRecentUpgradesPageSchema }, tags: ["library"] } }, (req, reply) => observed(req, reply, (scope, signal) => {
    const query = videoRecentUpgradesQuerySchema.parse(req.query);
    return readRecentVideoUpgrades(db, { kind: query.kind, q: query.q, days: query.days, limit: query.limit, ...(query.cursor ? { cursor: query.cursor } : {}) }, scope, codec, signal);
  }));
}

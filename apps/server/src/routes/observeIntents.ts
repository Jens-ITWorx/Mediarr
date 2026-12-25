import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { observeIntentSchema, observeIntentRequest, type ObserveIntent } from "@mediarr/contracts/requests/observe-intents";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import type { Runtime } from "../services/runtime.js";
import { SESSION_COOKIE } from "../services/sessions.js";
import { lockWriteAuthority } from "../services/writeAuthority.js";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const params = z.object({ id: z.uuid() }).strict();
const confirmation = z.object({ expectedRevision: z.uuid(), confirmed: z.literal(true) }).strict();
const EXPIRES_MS = 7 * 24 * 60 * 60 * 1000;

/** Inert personal plans. Only a fresh explicit confirmation invokes the existing guarded action. */
export function registerObserveIntentRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const target = async (connection: Db, action: ObserveIntent) => {
    const [kind, id] = action.kind === "search-item" ? action.resourceRef.split(":") : [action.kind === "movie-monitor" ? "movie" : "series", action.id];
    const identity = await connection.selectFrom("media_identities").selectAll().where("id", "=", id!).where("kind", "=", kind as "movie" | "series" | "episode").executeTakeFirst();
    if (!identity) throw new AppError(ErrorCode.NOT_FOUND, "Saved action target is unavailable", 404);
    const facts = kind === "movie" ? await connection.selectFrom("movies").selectAll().where("identity_id", "=", id!).executeTakeFirst()
      : kind === "series" ? await connection.selectFrom("series").selectAll().where("identity_id", "=", id!).executeTakeFirst()
      : await connection.selectFrom("episodes").selectAll().where("identity_id", "=", id!).executeTakeFirst();
    if (!facts) throw new AppError(ErrorCode.NOT_FOUND, "Saved action target is unavailable", 404);
    return { revision: hash([identity, facts]), title: ("title" in facts && typeof facts.title === "string" ? facts.title : id!).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200) };
  };
  const assertSame = async (req: FastifyRequest, key: string, connection: Db = db) => {
    if ((await currentAdminReadScope(req, connection)).key !== key) throw new AppError(ErrorCode.FORBIDDEN, "Current saved-action permission changed", 403);
  };
  const lockPlan = async (req: FastifyRequest, trx: Db, key: string) => {
    const actor = requireAdmin(req), signed = req.cookies[SESSION_COOKIE], unsigned = signed ? req.unsignCookie(signed) : null;
    if (!isPostgresDb(trx)) await trx.updateTable("app_settings").set({ value: sql<string>`value` }).where("key", "=", "runtime.denyAllSideEffects").execute();
    await lockWriteAuthority(trx, actor.id, unsigned?.valid ? unsigned.value : null, "observe-intent.plan");
    await assertSame(req, key, trx);
  };
  app.get("/observe-intents", { schema: { tags: ["ops"] } }, async (req, reply) => {
    const scope = await currentAdminReadScope(req, db), actor = requireAdmin(req);
    const rows = await db.selectFrom("observe_action_intents").selectAll().where("actor_id", "=", actor.id).where("state", "!=", "discarded").orderBy("updated_at", "desc").orderBy("id").limit(100).execute();
    const intents = [];
    for (const row of rows) {
      const action = observeIntentSchema.parse(JSON.parse(row.action_json));
      let current: Awaited<ReturnType<typeof target>> | null = null;
      try { current = await target(db, action); } catch (error) { if (!(error instanceof AppError && error.statusCode === 404)) throw error; }
      const expired = Date.parse(row.created_at) + EXPIRES_MS < Date.now();
      intents.push({ id: row.id, revision: row.revision, action, title: current?.title ?? null, createdAt: row.created_at, updatedAt: row.updated_at,
        state: row.state === "applying" ? "unknown" : row.state === "pending" && (expired || current?.revision !== row.source_revision) ? "outdated" : row.state,
        reason: row.reason, expiresAt: new Date(Date.parse(row.created_at) + EXPIRES_MS).toISOString() });
    }
    await assertSame(req, scope.key); reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie"); return { intents };
  });
  app.post("/observe-intents", { schema: { body: z.object({ action: observeIntentSchema }).strict(), tags: ["ops"] } }, async req => {
    const scope = await currentAdminReadScope(req, db), actor = requireAdmin(req), action = (req.body as { action: ObserveIntent }).action;
    const canonical = JSON.stringify(observeIntentSchema.parse(action));
    return db.transaction().execute(async trx => {
      await lockPlan(req, trx, scope.key);
      const source = await target(trx, action);
      const existing = await trx.selectFrom("observe_action_intents").select(["id", "revision", "source_revision", "created_at"]).where("actor_id", "=", actor.id).where("state", "=", "pending").where("action_json", "=", canonical).executeTakeFirst();
      if (existing) {
        const expired = Date.parse(existing.created_at) + EXPIRES_MS < Date.now();
        if (!expired && existing.source_revision === source.revision) {
          return { id: existing.id, revision: existing.revision };
        }
        // An explicit new save can refresh an inert plan, never an attempted action.
        const revision = randomUUID(), at = nowIso();
        const refreshed = await trx.updateTable("observe_action_intents")
          .set({ source_revision: source.revision, revision, created_at: at, updated_at: at, reason: null })
          .where("id", "=", existing.id).where("actor_id", "=", actor.id)
          .where("state", "=", "pending").where("revision", "=", existing.revision).executeTakeFirst();
        if (refreshed.numUpdatedRows !== 1n) throw new AppError(ErrorCode.CONFLICT, "Saved action changed; reload its current state", 409);
        await assertSame(req, scope.key, trx);
        return { id: existing.id, revision };
      }
      const count = await trx.selectFrom("observe_action_intents").select(eb => eb.fn.countAll<number>().as("n")).where("actor_id", "=", actor.id).where("state", "!=", "discarded").executeTakeFirstOrThrow();
      if (Number(count.n) >= 100) throw new AppError(ErrorCode.CONFLICT, "Review or discard saved actions before remembering more", 409);
      const id = randomUUID(), revision = randomUUID(), at = nowIso();
      await trx.insertInto("observe_action_intents").values({ id, actor_id: actor.id, action_json: canonical, source_revision: source.revision, revision, state: "pending", reason: null, created_at: at, updated_at: at, attempted_at: null }).execute();
      await assertSame(req, scope.key, trx); return { id, revision };
    });
  });
  app.delete("/observe-intents/:id", { schema: { params, body: confirmation, tags: ["ops"] } }, async req => {
    const scope = await currentAdminReadScope(req, db), actor = requireAdmin(req), id = params.parse(req.params).id, body = confirmation.parse(req.body);
    await db.transaction().execute(async trx => {
      await lockPlan(req, trx, scope.key);
      const result = await trx.updateTable("observe_action_intents").set({ state: "discarded", revision: randomUUID(), updated_at: nowIso() })
        .where("id", "=", id).where("actor_id", "=", actor.id).where("revision", "=", body.expectedRevision).where("state", "!=", "applying").executeTakeFirst();
      if (result.numUpdatedRows !== 1n) throw new AppError(ErrorCode.CONFLICT, "Saved action changed; reload its current state", 409);
      await assertSame(req, scope.key, trx);
    }); return { ok: true };
  });
  app.post("/observe-intents/:id/confirm", { schema: { params, body: confirmation, tags: ["ops"] } }, async req => {
    const scope = await currentAdminReadScope(req, db), actor = requireAdmin(req), id = params.parse(req.params).id, body = confirmation.parse(req.body);
    const authorize = currentAdminDatabaseWrite(req, runtime, "observe-intent.confirm");
    const action = await db.transaction().execute(async trx => {
      await authorize(trx); await assertSame(req, scope.key, trx);
      const row = await trx.selectFrom("observe_action_intents").selectAll().where("id", "=", id).where("actor_id", "=", actor.id).executeTakeFirst();
      if (!row || row.revision !== body.expectedRevision || row.state !== "pending" || Date.parse(row.created_at) + EXPIRES_MS < Date.now()) throw new AppError(ErrorCode.CONFLICT, "Saved action is no longer ready; review its current target", 409);
      const parsed = observeIntentSchema.parse(JSON.parse(row.action_json));
      if ((await target(trx, parsed)).revision !== row.source_revision) throw new AppError(ErrorCode.CONFLICT, "The target changed since this action was remembered; review it again", 409);
      const result = await trx.updateTable("observe_action_intents").set({ state: "applying", attempted_at: nowIso(), updated_at: nowIso(), revision: randomUUID() }).where("id", "=", id).where("revision", "=", body.expectedRevision).where("state", "=", "pending").executeTakeFirst();
      if (result.numUpdatedRows !== 1n) throw new AppError(ErrorCode.CONFLICT, "Saved action was already claimed", 409);
      await authorize(trx); return parsed;
    });
    // No owning transaction is held over the ordinary route. Its normal authentication, mode,
    // privacy, policy and durable mutation-receipt gates all run again. No stored request is replayed.
    let state: "succeeded" | "refused" | "unknown" = "unknown", reason = "outcome-unknown";
    try {
      await assertSame(req, scope.key);
      const request = observeIntentRequest(action);
      const result = await app.inject({ method: request.method, url: `/api/v1${request.path}`, payload: request.body, remoteAddress: req.ip,
        headers: { cookie: req.headers.cookie ?? "", host: req.headers.host ?? "localhost", "idempotency-key": `observe_intent_${id}`, ...(req.headers["user-agent"] ? { "user-agent": req.headers["user-agent"] } : {}) } });
      const receipt = result.headers["x-mediarr-request-state"];
      if (result.statusCode >= 200 && result.statusCode < 300 && (receipt === "completed" || receipt === "replayed")) { state = "succeeded"; reason = "acknowledged"; }
      else if (receipt === "not-claimed") { state = "refused"; reason = "normal-route-refused"; }
    } finally {
      await db.updateTable("observe_action_intents").set({ state, reason, revision: randomUUID(), updated_at: nowIso() }).where("id", "=", id).where("actor_id", "=", actor.id).where("state", "=", "applying").execute();
    }
    await assertSame(req, scope.key); return { id, state, reason };
  });
}

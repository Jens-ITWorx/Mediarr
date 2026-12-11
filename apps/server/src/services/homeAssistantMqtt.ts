import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { SecretBox } from "@mediarr/config";
import { nowIso, sql, type Db } from "@mediarr/database";
import { publishHomeAssistantMqtt, type HomeAssistantSensorSnapshot } from "@mediarr/integrations";
import type { JobContext } from "@mediarr/jobs";
import type { EffectCapability } from "@mediarr/effects";
import { openSettings, sealSettings } from "./secret-fields.js";
import { hidePrivateIncident, hideAdultRef, hidePrivateCorrelation, ADULT_ROOT_ID } from "./adultScope.js";

const KEY = "homeAssistant.mqtt", STATUS = "homeAssistant.mqtt.lastPublication";
const hash = (value: string | null) => createHash("sha256").update(value ?? "unconfigured").digest("hex");
export const homeAssistantMqttInput = z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), enabled: z.boolean(), host: z.string().min(1).max(253).regex(/^[a-z0-9.:-]+$/i), port: z.number().int().min(1).max(65535), tls: z.boolean(), username: z.string().max(128).nullable(), password: z.string().max(1024).optional() }).strict();
const storedSchema = homeAssistantMqttInput.omit({ expectedRevision: true }).extend({ version: z.literal(1), deviceId: z.string().regex(/^mediarr_[a-f0-9]{32}$/), actorId: z.uuid(), nonce: z.uuid() }).strict();

/** Existing recorded observations only. Unknown/stale data never becomes a numeric zero. */
export async function homeAssistantSensorSnapshot(db: Db, now = new Date()): Promise<HomeAssistantSensorSnapshot> {
  const fresh = new Date(now.getTime() - 120_000).toISOString();
  const clients = await db.selectFrom("download_clients as c").leftJoin("download_client_health as h", "h.client_id", "c.id")
    .select(["c.id", "c.updated_at", "h.state", "h.last_ok_at", "h.last_test_at", "h.job_count"]).where("c.enabled", "=", 1).limit(1001).execute();
  const coverage = clients.length && clients.length <= 1000 ? await db.selectFrom("download_client_observed_jobs").select(eb => ["client_id", eb.fn.countAll<number>().as("n"), eb.fn.min("last_seen_at").as("oldest"), eb.fn.max("last_seen_at").as("newest")]).where("client_id", "in", clients.map(row => row.id)).where("gone_at", "is", null).groupBy("client_id").execute() : [];
  const byClient = new Map(coverage.map(row => [row.client_id, row]));
  const complete = clients.length <= 1000 && clients.every(row => {
    const observed = byClient.get(row.id);
    return row.state === "healthy" && row.last_ok_at && row.last_test_at && row.last_ok_at >= fresh && row.last_ok_at <= now.toISOString() && row.last_test_at >= row.updated_at && row.job_count !== null && Number(observed?.n ?? 0) === row.job_count && (!observed || (observed.oldest !== null && observed.oldest >= fresh && observed.newest !== null && observed.newest <= now.toISOString()));
  });
  const active = complete ? await db.selectFrom("download_client_observed_jobs as j").innerJoin("download_clients as c", "c.id", "j.client_id").innerJoin("grabs as g", "g.id", "j.grab_id")
    .select(eb => eb.fn.countAll<number>().as("n")).where("c.enabled", "=", 1).where("j.ownership", "=", "mediarr").where("j.gone_at", "is", null).where("j.state", "=", "downloading").where("j.last_seen_at", ">=", fresh).where(hideAdultRef("g.resource_ref")).where(hidePrivateCorrelation("g.correlation_id")).executeTakeFirstOrThrow() : null;
  const roots = await db.selectFrom("root_folders").select(["id", "path"]).where("id", "!=", ADULT_ROOT_ID).where(hideAdultRef("domain")).limit(1001).execute();
  const samples = roots.length && roots.length <= 1000 ? await db.selectFrom("storage_capacity_samples as s").innerJoin("root_folders as r", "r.id", "s.root_id")
    .select(["s.root_id", "s.free_bytes", "s.sampled_at"]).where("r.id", "in", roots.map(row => row.id)).whereRef("s.root_path", "=", "r.path").where("s.sampled_at", ">=", new Date(now.getTime() - 30 * 60_000).toISOString()).where("s.sampled_at", "<=", now.toISOString())
    .where(sql<boolean>`not exists (select 1 from storage_capacity_samples newer where newer.root_id=s.root_id and newer.root_path=s.root_path and (newer.sampled_at>s.sampled_at or (newer.sampled_at=s.sampled_at and newer.id>s.id)))`).execute() : [];
  const free = samples.length === roots.length && roots.length > 0 && roots.length <= 1000 && samples.every(row => Number.isSafeInteger(Number(row.free_bytes)) && Number(row.free_bytes) >= 0) ? Math.min(...samples.map(row => Number(row.free_bytes))) : null;
  const attention = await db.selectFrom("attention_incidents").select(eb => eb.fn.countAll<number>().as("n")).where("state", "=", "open").where(hidePrivateIncident("privacy_scope")).executeTakeFirstOrThrow();
  const today = new Date(now); today.setUTCHours(0, 0, 0, 0);
  const titles = await db.selectFrom("media_identities").select(eb => eb.fn.countAll<number>().as("n")).where("kind", "in", ["movie", "series", "work", "album", "audiobook-edition", "comic-series", "game"])
    .where("created_at", ">=", today.toISOString()).where("created_at", "<=", now.toISOString()).executeTakeFirstOrThrow();
  return { activeDownloads: active ? Number(active.n) : null, freeSpaceBytes: free, attention: Number(attention.n), newTitlesToday: Number(titles.n) };
}

export function createHomeAssistantMqtt(db: Db, options: { secretBox?: SecretBox; allowPrivateHosts: readonly string[]; authorize: (transaction?: Db) => Promise<EffectCapability> }) {
  const load = async (connection: Db = db) => {
    const row = await connection.selectFrom("app_settings").select(sql<string | null>`case when length(value)<=8192 then value else null end`.as("value")).where("key", "=", KEY).executeTakeFirst();
    if (row && !row.value) throw new AppError(ErrorCode.CONFLICT, "Review the MQTT configuration", 409);
    const config = row?.value ? storedSchema.parse(openSettings(row.value, options.secretBox)) : null;
    if (config?.password && !options.secretBox) throw new AppError(ErrorCode.EFFECT_DENIED, "Broker credentials require the active encryption key", 503);
    return { raw: row?.value ?? null, config, revision: hash(row?.value ?? null) };
  };
  const settings = async () => {
    const source = await load(), c = source.config;
    const last = await db.selectFrom("app_settings").select("value").where("key", "=", STATUS).executeTakeFirst();
    return { revision: source.revision, enabled: c?.enabled ?? false, host: c?.host ?? "", port: c?.port ?? 8883, tls: c?.tls ?? true, username: c?.username ?? null, passwordConfigured: Boolean(c?.password), deviceId: c?.deviceId ?? null, lastPublication: last?.value && last.value.length <= 1024 ? JSON.parse(last.value) as unknown : null };
  };
  const save = async (input: unknown, actorId: string, authorize: (trx: Db) => Promise<void>) => {
    const body = homeAssistantMqttInput.parse(input);
    return db.transaction().execute(async trx => {
      await authorize(trx); const old = await load(trx);
      if (body.expectedRevision !== old.revision) throw new AppError(ErrorCode.CONFLICT, "MQTT configuration changed; reload before saving", 409);
      if (old.config?.password && body.password === undefined && ["host", "port", "tls", "username"].some(key => body[key as "host" | "port" | "tls" | "username"] !== old.config![key as "host" | "port" | "tls" | "username"])) throw new AppError(ErrorCode.VALIDATION_FAILED, "Enter the broker password again when changing its connection identity", 400);
      const config = storedSchema.parse({ version: 1, deviceId: old.config?.deviceId ?? `mediarr_${randomUUID().replaceAll("-", "")}`, actorId, nonce: randomUUID(), enabled: body.enabled, host: body.host, port: body.port, tls: body.tls, username: body.username, password: body.password ?? old.config?.password ?? "" });
      if (config.password && !config.username) throw new AppError(ErrorCode.VALIDATION_FAILED, "A broker password requires its username", 400);
      if (config.password && !options.secretBox) throw new AppError(ErrorCode.EFFECT_DENIED, "Broker credentials require the active encryption key", 503);
      const value = sealSettings(config, options.secretBox), at = nowIso();
      if (old.raw === null) await trx.insertInto("app_settings").values({ key: KEY, value, updated_at: at }).execute();
      else { const result = await trx.updateTable("app_settings").set({ value, updated_at: at }).where("key", "=", KEY).where("value", "=", old.raw).executeTakeFirst(); if (result.numUpdatedRows !== 1n) throw new AppError(ErrorCode.CONFLICT, "MQTT configuration changed", 409); }
      await authorize(trx); return { ok: true as const, revision: hash(value) };
    });
  };
  const run = async (ctx: JobContext) => {
    const payload = z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().parse(ctx.payload ?? {});
    const source = await load(), config = source.config;
    if (!config?.enabled) return { skipped: "disabled" };
    if (payload.expectedRevision && payload.expectedRevision !== source.revision) return { skipped: "configuration-changed" };
    const authorize = async () => {
      ctx.signal.throwIfAborted(); if (!ctx.assertActive) throw new Error("MQTT job generation is unavailable"); await ctx.assertActive();
      const check = async () => {
        const current = await load();
        const actor = await db.selectFrom("users").select(["role", "disabled_at"]).where("id", "=", config.actorId).executeTakeFirst();
        const job = await db.selectFrom("jobs").select(["type", "status", "actor_user_id"]).where("id", "=", ctx.jobId).executeTakeFirst();
        if (current.revision !== source.revision || !current.config?.enabled || actor?.role !== "admin" || actor.disabled_at !== null || !job || job.type !== "home-assistant.publish" || job.status !== "running" || (job.actor_user_id && job.actor_user_id !== config.actorId)) throw new AppError(ErrorCode.FORBIDDEN, "Current MQTT publication policy is unavailable", 403);
        await ctx.assertActive!(); ctx.signal.throwIfAborted();
      };
      await check(); const grant = await options.authorize(); await check(); return grant;
    };
    await authorize(); const snapshot = await homeAssistantSensorSnapshot(db); await authorize();
    const attemptedAt = nowIso(); let result: "acknowledged" | "unknown" = "unknown";
    try {
      const receipt = await publishHomeAssistantMqtt({ host: config.host, port: config.port, tls: config.tls, ...(config.username ? { username: config.username } : {}), ...(config.password ? { password: config.password } : {}) }, config.deviceId, snapshot, { policy: { allowPrivateHosts: options.allowPrivateHosts }, signal: ctx.signal, authorize });
      result = "acknowledged"; return { ...receipt, snapshot };
    } finally {
      if (!ctx.withActiveTransaction) throw new Error("MQTT publication receipt requires its current job generation");
      await ctx.withActiveTransaction(async trx => {
        const value = JSON.stringify({ configRevision: source.revision, attemptedAt, state: result, acknowledgedAt: result === "acknowledged" ? nowIso() : null });
        await trx.insertInto("app_settings").values({ key: STATUS, value, updated_at: nowIso() })
          .onConflict(conflict => conflict.column("key").doUpdateSet({ value, updated_at: nowIso() })).execute();
      });
    }
  };
  const reviewPublication = async (trx: Db, expected: string, actorId: string) => {
    const current = await load(trx);
    if (!current.config?.enabled || current.revision !== expected || current.config.actorId !== actorId) throw new AppError(ErrorCode.CONFLICT, "Review and enable the current MQTT configuration before publishing", 409);
  };
  return { api: { settings, save, reviewPublication, preview: () => homeAssistantSensorSnapshot(db) }, run };
}
export type HomeAssistantMqttApi = ReturnType<typeof createHomeAssistantMqtt>["api"];

import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SecretBox } from "@mediarr/config";
import { nowIso, sql, type Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { Outbox } from "@mediarr/jobs";
import type { HttpRequester } from "@mediarr/networking";

export const COMPLETION_WEBHOOK_KEY = "operations.completionWebhook";
const targetSchema = z.object({ id: z.string().uuid(), scheduleName: z.string().min(1).max(200), endpoint: z.string().max(2048).optional() }).strict();
export const completionWebhookInput = z.object({ expectedRevision: z.string().uuid().nullable(), enabled: z.boolean(), targets: z.array(targetSchema).max(16) }).strict();
const storedSchema = z.object({ revision: z.string().uuid(), enabled: z.boolean(), enabledAt: z.string().datetime(),
  targets: z.array(targetSchema.omit({ endpoint: true })).max(16), credentials: z.string().min(1) }).strict();
type Stored = z.infer<typeof storedSchema>;
function unavailable(): never { throw new AppError(ErrorCode.CONFLICT, "Completion monitoring is unavailable; check its encryption key or save its targets again", 409); }
function parse(value: string): Stored { try { return storedSchema.parse(JSON.parse(value)); } catch { return unavailable(); } }
function endpoint(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || !url.hostname) throw new Error();
    return url.toString();
  } catch { throw new AppError(ErrorCode.VALIDATION_FAILED, "A completion target requires an HTTPS ping URL without login credentials or a fragment", 422); }
}
async function raw(db: Db) { return db.selectFrom("app_settings").select("value").where("key", "=", COMPLETION_WEBHOOK_KEY).executeTakeFirst(); }
function publicValue(value: Stored | null) {
  return { revision: value?.revision ?? null, enabled: value?.enabled ?? false,
    targets: value?.targets.map(({ id, scheduleName }) => ({ id, scheduleName, endpointPresent: true })) ?? [] };
}
function longSchedule(value: string): boolean {
  try { const spec = JSON.parse(value) as { kind?: unknown; everyMs?: unknown };
    return spec.kind === "interval" && typeof spec.everyMs === "number" && Number.isFinite(spec.everyMs) && spec.everyMs >= 6 * 60 * 60_000;
  } catch { return false; }
}
function openCredentials(value: Stored, box: SecretBox | undefined): Record<string, string> {
  if (!box || !box.isEncrypted(value.credentials)) unavailable();
  try {
    const result = z.record(z.string().uuid(), z.string().max(2048)).parse(JSON.parse(box.decrypt(value.credentials)));
    if (Object.keys(result).length > 16) unavailable();
    return result;
  } catch { return unavailable(); }
}
export async function readCompletionWebhook(db: Db) {
  const row = await raw(db);
  const schedules = await db.selectFrom("job_schedules").select(["name", "job_type", "schedule", "enabled"]).orderBy("name").limit(501).execute();
  return { ...publicValue(row ? parse(row.value) : null), schedules: schedules.slice(0, 500).flatMap((entry) => {
    try {
      const spec: unknown = JSON.parse(entry.schedule);
      if (!spec || typeof spec !== "object" || !("everyMs" in spec) || typeof spec.everyMs !== "number" || !Number.isFinite(spec.everyMs)) return [];
      return [{ name: entry.name, jobType: entry.job_type, enabled: entry.enabled === 1, everyMs: spec.everyMs }];
    } catch { return []; }
  }), schedulesIncomplete: schedules.length > 500 };
}
export async function saveCompletionWebhook(db: Db, input: z.infer<typeof completionWebhookInput>, box: SecretBox | undefined,
  authorize: (trx: Db) => Promise<void>) {
  const row = await raw(db), prior = row ? parse(row.value) : null;
  if ((prior?.revision ?? null) !== input.expectedRevision) throw new AppError(ErrorCode.CONFLICT, "Completion settings changed. Reload before saving", 409);
  if (new Set(input.targets.map((target) => target.id)).size !== input.targets.length || new Set(input.targets.map((target) => target.scheduleName)).size !== input.targets.length)
    throw new AppError(ErrorCode.VALIDATION_FAILED, "Use one distinct completion target per schedule", 422);
  const retainOpaque = !input.enabled && prior && input.targets.every((target) => !target.endpoint &&
    prior.targets.some((old) => old.id === target.id && old.scheduleName === target.scheduleName));
  const priorCredentials = !retainOpaque && prior && input.targets.some((target) => !target.endpoint) ? openCredentials(prior, box) : {};
  const targets: Stored["targets"] = [], credentials: Record<string, string> = {};
  for (const target of input.targets) {
    const existing = prior?.targets.find((entry) => entry.id === target.id && entry.scheduleName === target.scheduleName);
    if (target.endpoint) {
      if (!box) unavailable();
      targets.push({ id: target.id, scheduleName: target.scheduleName }); credentials[target.id] = endpoint(target.endpoint);
    } else if (existing) {
      targets.push(existing);
      if (!retainOpaque) {
        if (!priorCredentials[target.id]) unavailable();
        credentials[target.id] = endpoint(priorCredentials[target.id]!);
      }
    }
    else throw new AppError(ErrorCode.VALIDATION_FAILED, "A new completion target requires its ping URL", 422);
  }
  if (input.enabled && !targets.length) throw new AppError(ErrorCode.VALIDATION_FAILED, "Choose at least one completion schedule", 422);
  if (!retainOpaque && !box) unavailable();
  const value: Stored = { revision: randomUUID(), enabled: input.enabled, enabledAt: nowIso(), targets,
    credentials: retainOpaque ? prior!.credentials : box!.encrypt(JSON.stringify(credentials)) };
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    for (const target of targets) {
      // Revocation must remain possible when an old schedule disappeared or changed cadence.
      if (!input.enabled) continue;
      const schedule = await trx.selectFrom("job_schedules").select("schedule").where("name", "=", target.scheduleName).executeTakeFirst();
      if (!schedule || !longSchedule(schedule.schedule))
        throw new AppError(ErrorCode.CONFLICT, "Choose a registered schedule with an interval of at least six hours", 409);
    }
    if (row) {
      const result = await trx.updateTable("app_settings").set({ value: JSON.stringify(value), updated_at: nowIso() })
        .where("key", "=", COMPLETION_WEBHOOK_KEY).where("value", "=", row.value).executeTakeFirst();
      if (Number(result.numUpdatedRows) !== 1) throw new AppError(ErrorCode.CONFLICT, "Completion settings changed. Reload before saving", 409);
    } else {
      const result = await trx.insertInto("app_settings").values({ key: COMPLETION_WEBHOOK_KEY, value: JSON.stringify(value), updated_at: nowIso() })
        .onConflict((conflict) => conflict.column("key").doNothing()).executeTakeFirst();
      if (Number(result.numInsertedOrUpdatedRows) !== 1) throw new AppError(ErrorCode.CONFLICT, "Completion settings changed. Reload before saving", 409);
    }
    await authorize(trx);
  });
  return publicValue(value);
}

/** Observe only recent scheduler-owned successful jobs; manual runs, failures and historical jobs cannot heal a dead-man check. */
export async function queueCompletionWebhooks(db: Db, assertActive: (trx: Db) => Promise<void>) {
  const row = await raw(db); if (!row) return { queued: 0, incomplete: false };
  const config = parse(row.value); if (!config.enabled) return { queued: 0, incomplete: false };
  const cutoff = new Date(Math.max(Date.parse(config.enabledAt), Date.now() - 10 * 60_000)).toISOString();
  let queued = 0, incomplete = false;
  for (const target of config.targets) {
    const schedule = await db.selectFrom("job_schedules").select(["job_type", "enabled", "schedule"]).where("name", "=", target.scheduleName).executeTakeFirst();
    if (!schedule || schedule.enabled !== 1 || !longSchedule(schedule.schedule)) continue;
    const prefix = `${config.revision}:${target.id}:`;
    const jobs = await db.selectFrom("jobs").select(["id", "execution_generation", "finished_at"]).where("type", "=", schedule.job_type)
      .where("idempotency_key", "=", `schedule:${target.scheduleName}`).where("actor_user_id", "is", null)
      .where("status", "=", "succeeded").where("finished_at", ">=", cutoff).where("finished_at", "<=", nowIso())
      .where(sql<boolean>`not exists (select 1 from outbox where kind = 'operations.completion-ping' and dedupe_key = ${prefix} || jobs.id)`)
      .orderBy("finished_at").orderBy("id").limit(101).execute();
    incomplete ||= jobs.length > 100;
    for (const job of jobs.slice(0, 100)) {
      if (queued >= 100) { incomplete = true; break; }
      await db.transaction().execute(async (trx) => {
        await assertActive(trx);
        if ((await raw(trx))?.value !== row.value) throw new AppError(ErrorCode.CONFLICT, "Completion settings changed", 409);
        if (await trx.selectFrom("outbox").select("id").where("kind", "=", "operations.completion-ping").where("dedupe_key", "=", prefix + job.id).executeTakeFirst()) return;
        await new Outbox(trx).enqueue("operations.completion-ping", { jobId: job.id, generation: job.execution_generation,
          revision: config.revision, targetId: target.id, finishedAt: job.finished_at }, { dedupeKey: prefix + job.id, maxAttempts: 1 });
        queued++;
      });
    }
  }
  return { queued, incomplete };
}

export async function deliverCompletionWebhook(db: Db, http: HttpRequester, box: SecretBox | undefined, payload: unknown) {
  const parsed = z.object({ jobId: z.string().uuid(), generation: z.number().int().nonnegative(), revision: z.string().uuid(), targetId: z.string().uuid(), finishedAt: z.string().datetime() }).strict().safeParse(payload);
  if (!parsed.success) return { notSent: "invalid-completion-proof" };
  const proof = parsed.data, row = await raw(db); if (!row) return { notSent: "completion-monitor-disabled" };
  const config = parse(row.value), target = config.targets.find((item) => item.id === proof.targetId);
  if (!config.enabled || config.revision !== proof.revision || !target) return { notSent: "completion-target-changed" };
  if (Date.parse(proof.finishedAt) < Date.now() - 10 * 60_000 || Date.parse(proof.finishedAt) > Date.now()) return { notSent: "completion-proof-expired" };
  const job = await db.selectFrom("jobs").select(["type", "status", "execution_generation", "finished_at", "idempotency_key", "actor_user_id"]).where("id", "=", proof.jobId).executeTakeFirst();
  const schedule = await db.selectFrom("job_schedules").select(["job_type", "enabled", "schedule"]).where("name", "=", target.scheduleName).executeTakeFirst();
  if (!job || !schedule || schedule.enabled !== 1 || !longSchedule(schedule.schedule) || job.type !== schedule.job_type || job.actor_user_id !== null ||
    job.status !== "succeeded" || job.execution_generation !== proof.generation || job.finished_at !== proof.finishedAt ||
    job.idempotency_key !== `schedule:${target.scheduleName}`) return { notSent: "completion-proof-changed" };
  let url: string; try { url = endpoint(openCredentials(config, box)[target.id]!); } catch { return unavailable(); }
  try {
    const response = await http.request(url, { method: "GET", maxResponseBytes: 4096 });
    if (response.statusCode < 200 || response.statusCode >= 300 || /not found|rate limited/i.test(response.body.toString())) throw new Error();
  } catch { throw new Error("Completion ping could not be acknowledged"); }
}

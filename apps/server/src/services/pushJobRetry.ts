import { createHmac } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db, type JobsTable } from "@mediarr/database";
import type { Runtime } from "./runtime.js";
import { hidePrivateCorrelation } from "./adultScope.js";

const TTL = 5 * 60_000;
const uuid = z.string().uuid();
const videoRef = z.string().regex(/^(movie|episode):[0-9a-f-]{36}$/i);
const payloads = {
  "acquire.search": z.object({ resourceRef: videoRef, representationSlot: z.string().min(1).max(80).nullable().optional() }).strict(),
  "books.acquire": z.object({ resourceRef: z.string().regex(/^book-(?:work|edition):[0-9a-f-]{36}$/i), format: z.string().min(1).max(80), targetId: uuid.nullable().optional() }).strict(),
};
export const pushRetryTokenSchema = z.string().regex(/^\d{13}\.[a-f0-9]{64}$/);
export type PushRetryReason = "ready" | "not-failed" | "unsupported-job" | "active-work" | "mode-blocked";
type BrokerRuntime = Pick<Runtime, "effectBrokerForDatabase">;
function gone(): never { throw new AppError(ErrorCode.NOT_FOUND, "Job not found.", 404); }
function changed(): never { throw new AppError(ErrorCode.CONFLICT, "The job or retry review changed. Review it again.", 409); }

function supported(job: JobsTable): boolean {
  if (!Object.hasOwn(payloads, job.type) || job.payload.length > 8192) return false;
  try {
    const result = payloads[job.type as keyof typeof payloads].safeParse(JSON.parse(job.payload));
    if (!result.success) return false;
    return job.resource_ref === result.data.resourceRef;
  } catch { return false; }
}
async function ownJob(db: Db, id: string, actorId: string) {
  const job = await db.selectFrom("jobs").selectAll().where("id", "=", id)
    .where("actor_user_id", "=", actorId).where(hidePrivateCorrelation("jobs.correlation_id")).executeTakeFirst();
  if (!job || !job.resource_ref || job.resource_ref.startsWith("adult-") || job.type.startsWith("adult.")) gone();
  return job;
}
function digest(job: JobsTable, actorId: string, actorProof: string, stamp: string): string {
  return createHmac("sha256", actorProof).update(JSON.stringify([stamp, actorId, job])).digest("hex");
}
async function reasonFor(db: Db, runtime: BrokerRuntime, job: JobsTable): Promise<PushRetryReason> {
  if (!supported(job)) return "unsupported-job";
  if (job.type === "books.acquire") {
    const [kind, id] = job.resource_ref!.split(":");
    const owner = kind === "book-work"
      ? await db.selectFrom("works").select("identity_id").where("identity_id", "=", id!).executeTakeFirst()
      : await db.selectFrom("book_editions").innerJoin("works", "works.identity_id", "book_editions.work_identity_id")
        .select("works.identity_id").where("book_editions.id", "=", id!).executeTakeFirst();
    if (!owner) return "unsupported-job";
  }
  if (job.status !== "failed" || !job.finished_at || job.cancel_requested !== 0) return "not-failed";
  if (!Number.isSafeInteger(job.execution_generation) || job.execution_generation < 0 || job.execution_generation >= Number.MAX_SAFE_INTEGER - 1 ||
      !Number.isSafeInteger(job.attempt) || job.attempt < 0 || job.attempt >= 1_000_000) return "unsupported-job";
  const lease = await db.selectFrom("resource_leases").select("id").where("job_id", "=", job.id)
    .where("released_at", "is", null).where("expires_at", ">", nowIso()).limit(1).executeTakeFirst();
  const duplicate = job.idempotency_key ? await db.selectFrom("jobs").select("id").where("type", "=", job.type)
    .where("idempotency_key", "=", job.idempotency_key).where("id", "!=", job.id).where("status", "in", ["queued", "running"]).limit(1).executeTakeFirst() : null;
  if (lease || duplicate || (job.lease_expires_at && job.lease_expires_at > nowIso())) return "active-work";
  if (!(await runtime.effectBrokerForDatabase(db).authorize("ACQUISITION", job.type)).granted) return "mode-blocked";
  return "ready";
}

/** A push URL is a locator only. Every read rechecks the exact owner and current execution facts. */
export async function previewPushJobRetry(db: Db, runtime: BrokerRuntime, id: string, actorId: string, actorProof: string) {
  const job = await ownJob(db, id, actorId), reason = await reasonFor(db, runtime, job);
  const stamp = String(Date.now());
  return { jobId: job.id, type: job.type, status: job.status, retryAllowed: reason === "ready", reason,
    reviewToken: reason === "ready" ? `${stamp}.${digest(job, actorId, actorProof, stamp)}` : null,
    expiresAt: reason === "ready" ? new Date(Number(stamp) + TTL).toISOString() : null };
}

/** Reuse the same durable job and immutable payload; one new attempt, with a new execution fence. */
export async function confirmPushJobRetry(db: Db, runtime: BrokerRuntime, id: string, actorId: string, actorProof: string, token: string,
  authorize: (transaction: Db) => Promise<void>) {
  const parsed = pushRetryTokenSchema.safeParse(token);
  if (!parsed.success) changed();
  const [stamp, signature] = parsed.data.split(".");
  if (Number(stamp) > Date.now() || Date.now() - Number(stamp) > TTL) changed();
  return db.transaction().execute(async trx => {
    await authorize(trx);
    const job = await ownJob(trx, id, actorId);
    if (digest(job, actorId, actorProof, stamp!) !== signature) changed();
    const reason = await reasonFor(trx, runtime, job);
    if (reason === "mode-blocked") throw new AppError(ErrorCode.EFFECT_DENIED, "Retry is blocked by the current runtime mode.", 503);
    if (reason !== "ready") changed();
    await runtime.effectBrokerForDatabase(trx).require("ACQUISITION", job.type);
    const result = await trx.updateTable("jobs").set({ status: "queued", run_at: nowIso(), max_attempts: job.attempt + 1,
      execution_generation: job.execution_generation + 1, started_at: null, finished_at: null, worker_id: null, lease_expires_at: null,
      heartbeat_at: null, cancel_requested: 0, error: null, result: null, phase: null, waiting_reason: null,
      progress_current: null, progress_total: null, progress_unit: null })
      .where("id", "=", job.id).where("actor_user_id", "=", actorId).where("status", "=", "failed")
      .where("execution_generation", "=", job.execution_generation).where("payload", "=", job.payload)
      .where("finished_at", "=", job.finished_at).executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) changed();
    await authorize(trx);
    return { jobId: job.id, status: "queued" as const };
  }).catch((error: unknown) => {
    // A different failed job with the same active idempotency key may win after our read.
    if (error && typeof error === "object" && "code" in error &&
        ["23505", "SQLITE_CONSTRAINT_UNIQUE"].includes(String(error.code))) changed();
    throw error;
  });
}

/** No fuzzy/latest-job inference: an incident must identify one failed, owned supported job. */
export async function pushRetryJobForIncidents(db: Db, actorId: string, incidentIds: readonly string[]): Promise<string | null> {
  if (incidentIds.length !== 1) return null;
  const incident = await db.selectFrom("notification_incidents").select(["correlation_id", "resource_ref", "event_class", "privacy_scope"])
    .where("id", "=", incidentIds[0]!).executeTakeFirst();
  if (!incident || incident.privacy_scope || !incident.correlation_id || !incident.resource_ref ||
      !["ACQUISITION_FAILED", "IMPORT_FAILED", "DOWNLOAD_STALLED"].includes(incident.event_class)) return null;
  const jobs = await db.selectFrom("jobs").selectAll().where("correlation_id", "=", incident.correlation_id)
    .where("resource_ref", "=", incident.resource_ref).where(hidePrivateCorrelation("jobs.correlation_id"))
    .where("status", "=", "failed").limit(2).execute();
  const job = jobs[0];
  return jobs.length === 1 && job?.actor_user_id === actorId && supported(job) ? job.id : null;
}

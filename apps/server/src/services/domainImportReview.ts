import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { readDomainImport, readBoundedMultipartImportJournal, domainImportDigest, DomainImportCompletionConflict } from "@mediarr/storage";
import type { Runtime } from "./runtime.js";

export const domainImportRecoveryJob = z.object({ reviewId: z.uuid(), planId: z.uuid(), actorId: z.uuid(),
  payloadSha256: z.string().regex(/^[a-f0-9]{64}$/), reviewRevision: z.string().regex(/^[a-f0-9]{64}$/),
  evidenceRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

const cursorSchema = z.object({ createdAt: z.string().datetime({ offset: true }), planId: z.uuid() }).strict();
export async function listDomainImportRecoveries(db: Db, options: { limit: number; cursor?: string | undefined }) {
  let cursor: z.infer<typeof cursorSchema> | null = null;
  if (options.cursor) {
    try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8"))); }
    catch { throw new AppError(ErrorCode.VALIDATION_FAILED, "Invalid import recovery cursor", 400); }
  }
  let query = db.selectFrom("domain_import_completions as c")
    .leftJoin("import_plans as p", "p.id", "c.plan_id").leftJoin("jobs as j", "j.id", "c.origin_job_id")
    .select(["c.plan_id as planId", "c.domain", "c.entity_id as entityId", "c.status", "p.status as journalStatus",
      "j.status as originStatus", "c.created_at as createdAt"])
    .where("c.domain", "in", ["podcast", "periodical", "creator", "comic"])
    .where("c.status", "in", ["pending", "needs_review"]);
  if (cursor) { const after = cursor;
    query = query.where(eb => eb.or([eb("c.created_at", ">", after.createdAt), eb.and([
      eb("c.created_at", "=", after.createdAt), eb("c.plan_id", ">", after.planId)])]));
  }
  const limit = Math.min(50, Math.max(1, options.limit));
  const rows = await query.orderBy("c.created_at").orderBy("c.plan_id").limit(limit + 1).execute();
  const items = rows.slice(0, limit), last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last
    ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, planId: last.planId })).toString("base64url") : null };
}

const attemptStatus = z.enum(["queued", "running", "paused", "succeeded", "failed", "cancelled"]);
async function latestAttempt(db: Db, planId: string, payloadSha256: string) {
  const payloadBytes = isPostgresDb(db) ? sql<number>`octet_length(coalesce(j.payload, ''))`
    : sql<number>`length(cast(coalesce(j.payload, '') as blob))`;
  const query = () => db.selectFrom("domain_import_completion_reviews as r").leftJoin("jobs as j", "j.id", "r.job_id")
    .select(["r.id", "r.job_id", "r.created_at", "r.actor_id", "r.review_revision", "r.evidence_revision", "j.type",
      "j.status", "j.finished_at", "j.actor_user_id", sql<string | null>`case when ${payloadBytes} <= 16384 then j.payload else null end`.as("payload")])
    .where("r.plan_id", "=", planId).where("r.payload_sha256", "=", payloadSha256).orderBy("r.created_at", "desc").orderBy("r.id", "desc").limit(1);
  const row = await query().where("j.status", "in", ["queued", "running"]).executeTakeFirst()
    ?? await query().executeTakeFirst();
  if (!row) return null;
  const expected = domainImportRecoveryJob.safeParse({ reviewId: row.id, planId, actorId: row.actor_id, payloadSha256,
    reviewRevision: row.review_revision, evidenceRevision: row.evidence_revision });
  const status = attemptStatus.safeParse(row.status);
  const valid = expected.success && row.type === "domain.import-recover" && row.actor_user_id === row.actor_id &&
    row.payload === JSON.stringify(expected.data) && status.success;
  return { reviewId: row.id, jobId: row.job_id, status: valid && status.success ? status.data : null,
    requestedAt: row.created_at, finishedAt: valid ? row.finished_at : null };
}

export async function readDomainImportRecoveryState(db: Db, planId: string) {
  const { row, intent } = await readDomainImport(db, planId);
  const proof = await readBoundedMultipartImportJournal(db, planId, { targetCount: intent.targets.length,
    budget: { remainingBytes: 1_048_576 } });
  const origin = intent.originJobId ? await db.selectFrom("jobs").select(["status", "cancel_requested"])
    .where("id", "=", intent.originJobId).executeTakeFirst() : null;
  const table = ({ podcast: "podcast_episodes", periodical: "periodical_issues", creator: "creator_media", comic: "comic_issues" } as const)[intent.domain];
  const subject = await db.selectFrom(table).select(sql<string | null>`case when length(title) <= 1024 then title else null end`.as("title"))
    .where("identity_id", "=", intent.entityId).executeTakeFirst();
  const subjectTitle = subject?.title ?? null;
  const physical: (string[] | null)[] = [];
  for (const evidence of [...intent.sources, ...intent.targets]) {
    const stat = await lstat(evidence.targetPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw new DomainImportCompletionConflict("original physical evidence is unavailable", planId);
    });
    physical.push(stat ? [stat.dev.toString(), stat.ino.toString(), stat.size.toString(), stat.mtimeNs.toString(),
      stat.ctimeNs.toString(), stat.nlink.toString(), stat.isFile() ? "file" : "other"] : null);
  }
  const evidenceRevision = domainImportDigest({ payload: row.payload_sha256, status: row.status, result: row.result, proof, physical, origin, subjectTitle });
  const recoveryAttempt = await latestAttempt(db, planId, row.payload_sha256);
  const reviewRevision = domainImportDigest({ evidenceRevision, recoveryAttempt });
  const active = origin && !["succeeded", "failed", "cancelled"].includes(origin.status);
  const recoveryActive = recoveryAttempt && (recoveryAttempt.status === null || ["queued", "running", "paused"].includes(recoveryAttempt.status));
  const canRequest = row.status !== "completed" && proof.journal.status !== "invalidated" && !active && !recoveryActive;
  const preview = { version: 1 as const, planId, domain: intent.domain, entityId: intent.entityId, subjectTitle, status: row.status,
    journalStatus: proof.journal.status, originJobId: intent.originJobId, originStatus: origin?.status ?? null,
    recoveryAttempt, reviewRevision, canRequest, reason: canRequest ? null : row.status === "completed" ? "already_completed"
      : active ? "original_job_active" : proof.journal.status === "invalidated" ? "original_plan_invalidated"
        : recoveryAttempt?.status === null ? "recovery_job_unknown" : "recovery_job_active" };
  return { preview, evidenceRevision };
}
export async function domainImportRecoveryPreview(db: Db, planId: string) {
  return (await readDomainImportRecoveryState(db, planId)).preview;
}

export async function enqueueDomainImportRecovery(db: Db, runtime: Pick<Runtime, "engine">,
  input: { planId: string; expectedRevision: string; actorId: string }, current: (db: Db) => Promise<void>) {
  return db.transaction().execute(async trx => {
    await current(trx);
    if (isPostgresDb(trx)) await trx.selectFrom("domain_import_completions").select("plan_id")
      .where("plan_id", "=", input.planId).forUpdate().execute();
    else await trx.updateTable("domain_import_completions").set({ status: sql.ref("status") }).where("plan_id", "=", input.planId).execute();
    const state = await readDomainImportRecoveryState(trx, input.planId), preview = state.preview;
    if (!preview.canRequest || preview.reviewRevision !== input.expectedRevision)
      throw new AppError(ErrorCode.CONFLICT, "Original import recovery review changed; refresh its preview", 409);
    const existing = await trx.selectFrom("domain_import_completion_reviews as r").innerJoin("jobs as j", "j.id", "r.job_id")
      .select("j.id").where("r.plan_id", "=", input.planId).where("j.status", "in", ["queued", "running"]).executeTakeFirst();
    if (existing) throw new AppError(ErrorCode.CONFLICT, "An original-plan recovery job is already active", 409);
    const record = await readDomainImport(trx, input.planId);
    const value = domainImportRecoveryJob.parse({ reviewId: randomUUID(), planId: input.planId, actorId: input.actorId,
      payloadSha256: record.row.payload_sha256, reviewRevision: preview.reviewRevision, evidenceRevision: state.evidenceRevision });
    const job = await runtime.engine.enqueueInTransaction(trx, "domain.import-recover", value, {
      actorUserId: input.actorId, resourceRef: `import-plan:${input.planId}`, maxAttempts: 1,
      idempotencyKey: `domain-import-review:${value.reviewId}` });
    await trx.insertInto("domain_import_completion_reviews").values({ id: value.reviewId, plan_id: value.planId,
      payload_sha256: value.payloadSha256, review_revision: value.reviewRevision, evidence_revision: value.evidenceRevision, actor_id: value.actorId,
      job_id: job.id, created_at: nowIso() }).execute();
    await current(trx);
    if ((await readDomainImportRecoveryState(trx, input.planId)).evidenceRevision !== state.evidenceRevision)
      throw new AppError(ErrorCode.CONFLICT, "Original import evidence changed during recovery admission", 409);
    return { accepted: true as const, planId: input.planId, jobId: job.id };
  });
}

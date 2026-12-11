import { applicationMessage } from "@mediarr/contracts/api-messages";
import path from "node:path";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { BookIsbnWriteError, isPostgresDb, lockBookIsbnWrite, sql, type Db } from "@mediarr/database";
import { assertCapability } from "@mediarr/effects";
import {
  BookFulfillmentConflict, bookImportReviewRevision, fulfillBookImport, readBookImportIntent,
  type BookFulfillmentScope,
} from "@mediarr/books";
import { EventLog, type JobContext } from "@mediarr/jobs";
import { ImportJournalProofConflict, readCompletedImportReceipt } from "@mediarr/storage";
import type { Runtime } from "./runtime.js";

const recoveryJob = z.object({
  domain: z.literal("book"), planId: z.uuid(), editionId: z.uuid(), workIdentityId: z.uuid(),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), actorId: z.uuid(),
}).strict();
type RecoveryJob = z.infer<typeof recoveryJob>;
type RecoveryRuntime = Pick<Runtime, "workbench" | "authorizeDatabaseMutation" | "engine">;
const conflict = (message: ConstructorParameters<typeof AppError>[1]) => new AppError(ErrorCode.CONFLICT, message, 409);
const bytes = (db: Db, column: string) => isPostgresDb(db)
  ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
  : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
const jobStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "cancelled", "paused"]);
const boundedJobStatus = (db: Db) => sql<string | null>`case when ${bytes(db, "status")} <= 32
  and status in ('queued','running','succeeded','failed','cancelled','paused') then status else null end`;
async function assertOriginalJournal(db: Db, intent: Awaited<ReturnType<typeof readBookImportIntent>>) {
  try { await readCompletedImportReceipt(db, intent.payload.plan); }
  catch (error) {
    if (error instanceof ImportJournalProofConflict) throw conflict(applicationMessage("apiMessage.original_book_journal_or_placement_43ea81b7e1"));
    throw error;
  }
}

function libraryRoot(runtime: Pick<Runtime, "workbench">): string {
  const roots = runtime.workbench.roots().filter((root) => root.domain === "book" && root.kind === "library");
  if (roots.length !== 1) throw conflict(applicationMessage("apiMessage.a_single_book_library_must_107a41ad27"));
  return roots[0]!.path;
}
async function assertEdition(db: Db, workId: string, editionId: string) {
  if (!(await db.selectFrom("book_editions").select("id").where("id", "=", editionId)
    .where("work_identity_id", "=", workId).where("kind", "=", "ebook").executeTakeFirst()))
    throw conflict(applicationMessage("apiMessage.original_ebook_edition_is_unavailable_d2ef66bf40"));
}
async function assertStoppedOrigin(db: Db, intent: Awaited<ReturnType<typeof readBookImportIntent>>) {
  const origin = intent.payload.provenance;
  if (origin.kind !== "grab" || !origin.jobId) return;
  let query = db.selectFrom("jobs").select(boundedJobStatus(db).as("status")).where("id", "=", origin.jobId);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
  const job = await query.executeTakeFirst();
  if (!job || !["succeeded", "failed", "cancelled"].includes(job.status ?? ""))
    throw conflict(applicationMessage("apiMessage.the_original_import_execution_must_14aef93893"));
}
async function requireAuthority(
  db: Db, runtime: Pick<Runtime, "authorizeDatabaseMutation">, actorId: string,
  active: (trx: Db) => Promise<void>
) {
  const verify = async () => {
    await active(db);
    let user = db.selectFrom("users").select("id").where("id", "=", actorId)
      .where("role", "=", "admin").where("disabled_at", "is", null);
    if (isPostgresDb(db)) user = user.forShare().noWait();
    if (!(await user.executeTakeFirst())) throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.current_administrator_access_is_required_4a10e2a8c8"), 403);
  };
  await verify();
  const grant = await runtime.authorizeDatabaseMutation(db, "books.import.recover");
  if (!grant) throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.current_runtime_policy_denies_book_f1cba91252"), 403);
  assertCapability(grant, "DB_MUTATE", "books.import.recover");
  await verify();
  return grant;
}

export async function listBookImportRecoveries(db: Db, runtime: RecoveryRuntime, workId: string, editionId: string) {
  await assertEdition(db, workId, editionId);
  const root = libraryRoot(runtime);
  const rows = await db.selectFrom("book_import_fulfillments")
    .select([sql<string | null>`case when ${bytes(db, "plan_id")} <= 36 then plan_id else null end`.as("id")])
    .where("edition_id", "=", editionId).orderBy("created_at", "desc").orderBy("plan_id").limit(51).execute();
  const jobs = await db.selectFrom("jobs")
    .select([sql<string | null>`case when ${bytes(db, "id")} <= 36 then id else null end`.as("id"),
      boundedJobStatus(db).as("status"),
      sql<string | null>`case when ${bytes(db, "payload")} <= 16384 then payload else null end`.as("payload")])
    .where("type", "=", "books.import-recover").where("resource_ref", "=", `book-edition:${editionId}`)
    .orderBy("queued_at", "desc").orderBy("id").limit(128).execute();
  const imports = [];
  for (const row of rows.slice(0, 50)) {
    if (!row.id || !z.uuid().safeParse(row.id).success) continue;
    let job: { id: string; status: string } | null = null;
    let jobsUnprovable = jobs.length === 128;
    for (const candidate of jobs) {
      let parsed: ReturnType<typeof recoveryJob.safeParse>;
      try { parsed = recoveryJob.safeParse(JSON.parse(candidate.payload ?? "null")); }
      catch { jobsUnprovable = true; continue; }
      if (!parsed.success || !candidate.id || !z.uuid().safeParse(candidate.id).success ||
          !candidate.status || !jobStatusSchema.safeParse(candidate.status).success) { jobsUnprovable = true; continue; }
      if (!job && parsed.data.planId === row.id && parsed.data.editionId === editionId && parsed.data.workIdentityId === workId)
        job = { id: candidate.id, status: candidate.status };
    }
    try {
      const intent = await readBookImportIntent(db, row.id);
      if (intent.payload.binding.workId !== workId || path.resolve(intent.payload.libraryRoot) !== path.resolve(root))
        throw conflict(applicationMessage("apiMessage.original_import_scope_or_configured_697fef6958"));
      const journal = await db.selectFrom("import_plans").select(sql<string | null>`case when ${bytes(db, "status")} <= 32
        and status in ('planned','executing','completed','failed','needs_review','invalidated') then status else null end`.as("status"))
        .where("id", "=", row.id).executeTakeFirst();
      let reason: string | null = null;
      if (journal?.status !== "completed" || !intent.materialized) reason = "Original placement needs review";
      else try { await assertOriginalJournal(db, intent); } catch { reason = "Original placement needs review"; }
      if (reason === null && intent.row.status === "pending") {
        if (jobsUnprovable) reason = "Recovery job evidence needs review";
        else if (job && ["queued", "running", "paused"].includes(job.status)) reason = "Recovery is already registered";
        else try { await assertStoppedOrigin(db, intent); } catch { reason = "Original import execution must stop"; }
      }
      imports.push({ planId: row.id, format: intent.row.format, status: intent.row.status,
        journalStatus: journal?.status ?? null,
        targetRelativePath: path.relative(root, intent.payload.plan.files[0]!.targetPath).split(path.sep).join("/"),
        createdAt: intent.row.created_at, completedAt: intent.row.completed_at, fileAssetId: intent.row.file_asset_id,
        reviewRevision: bookImportReviewRevision(intent), recoveryAllowed: intent.row.status === "pending" && reason === null,
        reason, job });
    } catch {
      imports.push({ planId: row.id, format: null, status: "review_required", journalStatus: null,
        targetRelativePath: null, createdAt: null, completedAt: null, fileAssetId: null,
        reviewRevision: null, recoveryAllowed: false, reason: "Original import evidence cannot be verified", job });
    }
  }
  return { workIdentityId: workId, editionId, imports,
    truncated: rows.length > 50 || rows.some((row) => !row.id || !z.uuid().safeParse(row.id).success) };
}

export async function enqueueBookImportRecovery(
  db: Db, runtime: RecoveryRuntime, input: RecoveryJob,
  session: (trx: Db) => Promise<void>
) {
  const value = recoveryJob.parse(input), root = libraryRoot(runtime);
  return db.transaction().execute(async (trx) => {
    await lockBookIsbnWrite(trx);
    await requireAuthority(trx, runtime, value.actorId, session);
    await assertEdition(trx, value.workIdentityId, value.editionId);
    const intent = await readBookImportIntent(trx, value.planId);
    if (intent.payload.binding.editionId !== value.editionId || intent.payload.binding.workId !== value.workIdentityId ||
        path.resolve(intent.payload.libraryRoot) !== path.resolve(root) || bookImportReviewRevision(intent) !== value.expectedRevision)
      throw conflict(applicationMessage("apiMessage.book_recovery_review_changed_refresh_f490855a58"));
    await assertStoppedOrigin(trx, intent);
    if (intent.row.status !== "pending" || !intent.materialized)
      throw conflict(applicationMessage("apiMessage.original_book_placement_is_not_8c581d9366"));
    await assertOriginalJournal(trx, intent);
    const job = await runtime.engine.enqueueInTransaction(trx, "books.import-recover", value, {
      resourceRef: `book-edition:${value.editionId}`, maxAttempts: 1,
      idempotencyKey: `book-import-recovery:${value.planId}:${value.expectedRevision}:${value.actorId}`,
    });
    const assertRegisteredJob = async () => {
      if (!(await trx.selectFrom("jobs").select("id").where("id", "=", job.id)
        .where("type", "=", "books.import-recover").where("resource_ref", "=", `book-edition:${value.editionId}`)
        .where("payload", "=", JSON.stringify(value)).executeTakeFirst()))
        throw conflict(applicationMessage("apiMessage.registered_book_recovery_job_no_ba7c848193"));
    };
    await assertRegisteredJob();
    if (job.disposition === "queued") await new EventLog(trx).append("books.import.recovery.queued", {
      resourceRef: `book-edition:${value.editionId}`, jobId: job.id,
      payload: { planId: value.planId, actorId: value.actorId },
    });
    await requireAuthority(trx, runtime, value.actorId, session);
    await assertRegisteredJob();
    if (bookImportReviewRevision(await readBookImportIntent(trx, value.planId)) !== value.expectedRevision)
      throw conflict(applicationMessage("apiMessage.book_recovery_review_changed_during_5414b825d7"));
    await assertOriginalJournal(trx, intent);
    return { accepted: true as const, workIdentityId: value.workIdentityId, editionId: value.editionId,
      planId: value.planId, reviewRevision: value.expectedRevision, jobId: job.id, status: job.disposition };
  });
}

export async function executeBookImportRecovery(db: Db, runtime: RecoveryRuntime, ctx: JobContext) {
  const input = recoveryJob.parse(ctx.payload), root = libraryRoot(runtime);
  if (!ctx.assertActive) throw conflict(applicationMessage("apiMessage.book_recovery_requires_current_job_01e4c85999"));
  const assertActive = ctx.assertActive;
  const active = async (connection: Db) => {
    await assertActive(connection);
    if (!(await connection.selectFrom("jobs").select("id").where("id", "=", ctx.jobId)
      .where("type", "=", "books.import-recover").where("status", "=", "running")
      .where("resource_ref", "=", `book-edition:${input.editionId}`)
      .where("payload", "=", JSON.stringify(input)).executeTakeFirst()))
      throw conflict(applicationMessage("apiMessage.book_recovery_execution_no_longer_76f2e33254"));
  };
  const authorize = async (trx: Db = db) => {
    const grant = await requireAuthority(trx, runtime, input.actorId, active);
    const intent = await readBookImportIntent(trx, input.planId);
    await assertStoppedOrigin(trx, intent);
    return grant;
  };
  const scope: BookFulfillmentScope = { editionId: input.editionId, workIdentityId: input.workIdentityId, libraryRoot: root };
  await ctx.setPhase("verifying-original-book-placement");
  const result = await fulfillBookImport(db, input.planId, scope, authorize, {
    expectedRevision: input.expectedRevision, actorId: input.actorId, jobId: ctx.jobId,
    signal: ctx.signal,
  });
  return result;
}

export function mapBookRecoveryError(error: unknown): never {
  if (error instanceof BookFulfillmentConflict || error instanceof BookIsbnWriteError) throw conflict(error.message);
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  if (typeof code === "string" && ["40001", "40P01", "55P03", "SQLITE_BUSY", "SQLITE_LOCKED"].includes(code))
    throw conflict(applicationMessage("apiMessage.book_recovery_could_not_retain_e9505f5fbb"));
  throw error;
}

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { z } from "zod";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { sourceContentSnapshot, lstatSourceIdentity, statIdentity, sameFence, existingAncestor, type ContentFence } from "./fsops.js";
import { captureTargetContainment, verifyTargetContainment, targetContainmentVerifier, realPathAllowingMissing, isWithin, type TargetContainmentEvidence } from "./target-containment.js";
import { containExistingPath } from "./pathmap.js";
import { ImportExecutor, type TargetReceipt } from "./executor.js";
import { completedImportReceiptsFromJournal, readBoundedMultipartImportJournal } from "./import-journal-proof.js";
import type { ImportPlan } from "./plan.js";
import { OwnershipGraph } from "./ownership.js";
import { hasOtherDeletionTargetReferences, hasCanonicalFileReferences, withPresentFileBinding } from "./deletion-target.js";

const text = z.string().min(1).max(8192);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const containment = z.object({ rootPath: text, rootRealPath: text, rootDeviceId: text,
  rootInode: text, relativePath: z.string().max(8192), targetPath: text }).strict();
const intentSchema = z.object({ version: z.literal(1), domain: z.enum(["podcast", "periodical", "creator", "comic"]),
  entityId: text, parentId: text.nullable(), operationRef: text, sourceKey: text, planId: text, planDigest: hash,
  bindingDigest: hash, originJobId: text.nullable(), originActorId: text.nullable(),
  targets: z.array(containment).min(1).max(128), sources: z.array(containment).min(1).max(128), staging: containment.nullable(),
  data: z.record(z.string(), z.unknown()),
}).strict();
export type DomainImportIntent = z.infer<typeof intentSchema>;
export type DomainImportKind = DomainImportIntent["domain"];
export interface DomainImportAuthority {
  jobId?: string | undefined;
  operationRef?: string | undefined;
  authorizeMutation: (db: Db) => Promise<EffectCapability | null>;
  assertCurrent?: ((db: Db) => Promise<void>) | undefined;
  signal?: AbortSignal | undefined;
  /** Only an immutable, actor/job-bound explicit review receipt can supersede a stopped origin. */
  reviewId?: string | undefined;
}
export class DomainImportCompletionConflict extends Error {
  constructor(message: string, readonly planId: string | null = null, cause?: unknown) {
    super(`Original import ${planId ?? "context"} needs review: ${message}`, cause === undefined ? undefined : { cause });
    this.name = "DomainImportCompletionConflict";
  }
}
export const domainImportDigest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function domainImportRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DomainImportCompletionConflict("invalid recorded domain metadata");
  return value as Record<string, unknown>;
}
export function domainImportString(value: unknown): string {
  if (typeof value !== "string" || value.length > 32768) throw new DomainImportCompletionConflict("invalid recorded domain text");
  return value;
}
export function domainImportStrings(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 128) throw new DomainImportCompletionConflict("invalid recorded metadata list");
  return value.map(domainImportString);
}
const bytes = (db: Db, column: string) => isPostgresDb(db)
  ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
  : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
const maxPayload = 524_288;

export async function readDomainImport(db: Db, planId: string) {
  const row = await db.selectFrom("domain_import_completions").selectAll()
    .where("plan_id", "=", planId).where(bytes(db, "payload"), "<=", maxPayload)
    .where(bytes(db, "result"), "<=", maxPayload).executeTakeFirst();
  if (!row || row.payload_sha256 !== createHash("sha256").update(row.payload).digest("hex"))
    throw new DomainImportCompletionConflict("missing, changed or oversized completion context", planId);
  let intent: DomainImportIntent;
  try { intent = intentSchema.parse(JSON.parse(row.payload)); }
  catch { throw new DomainImportCompletionConflict("invalid completion context", planId); }
  if (intent.planId !== row.plan_id || intent.domain !== row.domain || intent.entityId !== row.entity_id || intent.parentId !== row.parent_id ||
      intent.originJobId !== row.origin_job_id || intent.originActorId !== row.origin_actor_id ||
      intent.operationRef !== row.operation_ref || intent.sourceKey !== row.source_key)
    throw new DomainImportCompletionConflict("completion identity differs from its journal binding", planId);
  return { row, intent };
}

/** Lookup precedes any new download/staging/path choice. A held original is never replaced. */
export async function findDomainImport(db: Db, domain: DomainImportKind, entityId: string,
  operationRef?: string, sourceKey?: string) {
  const rows = await db.selectFrom("domain_import_completions").select("plan_id")
    .where("domain", "=", domain).where("entity_id", "=", entityId)
    .where(eb => eb.or([eb("status", "!=", "completed"), ...(operationRef ? [eb.and([
      eb("operation_ref", "=", operationRef), ...(sourceKey ? [eb("source_key", "=", sourceKey)] : []),
    ])] : [])])).orderBy("created_at", "desc").limit(2).execute();
  if (rows.length > 1) throw new DomainImportCompletionConflict("ambiguous original import contexts");
  return rows[0] ? readDomainImport(db, rows[0].plan_id) : null;
}

async function authority(db: Db, port: DomainImportAuthority, intent?: DomainImportIntent) {
  port.signal?.throwIfAborted();
  await port.assertCurrent?.(db);
  let observeQuery = db.selectFrom("app_settings").select("value").where("key", "=", "runtime.denyAllSideEffects");
  if (db.isTransaction && isPostgresDb(db)) observeQuery = observeQuery.forShare().noWait();
  if ((await observeQuery.executeTakeFirst())?.value !== "0")
    throw new DomainImportCompletionConflict("current metadata mutation authority is denied", intent?.planId);
  if (db.isTransaction && isPostgresDb(db)) {
    // Same commit-duration share fences as canonical server writeAuthority/book recovery, without
    // manufacturing a request session for a worker. Reads outside a TX remain fresh preflights.
    await db.selectFrom("app_settings").select("key").where("key", "=", "runtime.mode")
      .forShare().noWait().execute();
    const jobIds = [...new Set([port.jobId, intent?.originJobId].filter((id): id is string => typeof id === "string"))].sort();
    const jobs = jobIds.length ? await db.selectFrom("jobs").select("actor_user_id").where("id", "in", jobIds)
      .orderBy("id").forShare().noWait().execute() : [];
    const review = port.reviewId ? db.selectFrom("domain_import_completion_reviews").select("actor_id").where("id", "=", port.reviewId) : null;
    const reviewActor = review ? await review.forShare().noWait().executeTakeFirst() : null;
    const actorIds = [...new Set([...jobs.map(job => job.actor_user_id), intent?.originActorId, reviewActor?.actor_id]
      .filter((id): id is string => typeof id === "string"))].sort();
    if (actorIds.length) await db.selectFrom("users").select("id").where("id", "in", actorIds)
      .orderBy("id").forShare().noWait().execute();
  }
  if (port.jobId) {
    const current = await db.selectFrom("jobs").select("actor_user_id").where("id", "=", port.jobId).executeTakeFirst();
    if (!current || (current.actor_user_id && !(await db.selectFrom("users").select("id")
      .where("id", "=", current.actor_user_id).where("disabled_at", "is", null).executeTakeFirst())))
      throw new DomainImportCompletionConflict("current job actor is unavailable", intent?.planId);
  }
  const cap = await port.authorizeMutation(db);
  if (!cap) throw new DomainImportCompletionConflict("current metadata mutation authority is denied", intent?.planId);
  assertCapability(cap, "DB_MUTATE", "domain.import.complete");
  let reviewed = false;
  if (port.reviewId && intent && port.jobId) {
    const review = await db.selectFrom("domain_import_completion_reviews as r").innerJoin("jobs as j", "j.id", "r.job_id")
      .innerJoin("users as u", "u.id", "r.actor_id").select(["r.id", "r.actor_id", "r.review_revision", "r.evidence_revision", "j.payload"])
      .where("r.id", "=", port.reviewId).where("r.plan_id", "=", intent.planId)
      .where("r.payload_sha256", "=", domainImportDigest(intent)).where("r.job_id", "=", port.jobId)
      .whereRef("j.actor_user_id", "=", "r.actor_id").where("j.type", "=", "domain.import-recover")
      .where("j.status", "=", "running").where("j.cancel_requested", "=", 0)
      .where("u.role", "=", "admin").where("u.disabled_at", "is", null).executeTakeFirst();
    if (!review || review.payload !== JSON.stringify({ reviewId: review.id, planId: intent.planId, actorId: review.actor_id,
      payloadSha256: domainImportDigest(intent), reviewRevision: review.review_revision, evidenceRevision: review.evidence_revision }))
      throw new DomainImportCompletionConflict("explicit recovery review is no longer current", intent.planId);
    reviewed = true;
  }
  if (intent?.originJobId) {
    const job = await db.selectFrom("jobs").select(["status", "cancel_requested", "actor_user_id"])
      .where("id", "=", intent.originJobId).executeTakeFirst();
    if (!reviewed && (!job || job.actor_user_id !== intent.originActorId || job.cancel_requested === 1))
      throw new DomainImportCompletionConflict("original job is missing, changed or operator-cancelled", intent.planId);
    if (job && intent.originJobId !== port.jobId && !["succeeded", "failed", "cancelled"].includes(job.status))
      throw new DomainImportCompletionConflict("original execution is still active", intent.planId);
    // Existing domain acquisition admits users as well as admins. Current broker/domain callbacks
    // retain that policy; the historical actor must still exist and be enabled, not acquire a new role.
    if (!reviewed && intent.originActorId && !(await db.selectFrom("users").select("id").where("id", "=", intent.originActorId)
      .where("disabled_at", "is", null).executeTakeFirst()))
      throw new DomainImportCompletionConflict("original actor no longer has current authority", intent.planId);
  }
  await port.assertCurrent?.(db);
}
export async function assertDomainImportAuthority(db: Db, port: DomainImportAuthority): Promise<void> {
  await authority(db, port);
}

/** Fence planning's temporary native probes before any plan or journal exists. The same original
 * target evidence is later sealed into the completion context, never recaptured after a swap. */
export async function prepareDomainImportProbe(input: {
  libraryRoot: string;
  targetPaths: readonly string[];
  authorizeWrite: () => Promise<EffectCapability | null>;
  assertCurrent: () => Promise<void>;
}) {
  if (!input.targetPaths.length || input.targetPaths.length > 128)
    throw new DomainImportCompletionConflict("import target budget exceeded before topology probe");
  const declaredRoot = await realPathAllowingMissing(input.libraryRoot);
  const evidence = await Promise.all(input.targetPaths.map(target => captureTargetContainment(input.libraryRoot, target)));
  const verify = async () => {
    for (const target of evidence) if (!(await verifyTargetContainment(target)))
      throw new DomainImportCompletionConflict("target containment changed before topology probe");
  };
  const probeParentsContained = async () => {
    for (const target of evidence) {
      const parent = await realpath(await existingAncestor(path.dirname(target.targetPath)));
      if (!isWithin(declaredRoot, parent)) return false;
    }
    return true;
  };
  const current = async () => { await verify(); await input.assertCurrent(); await verify(); };
  await current();
  return { evidence, authorizeProbe: async () => {
    await current();
    // The first import may target a not-yet-created root. Never probe its outside ancestor;
    // absence of a capability simply keeps the planner's existing conservative fallback.
    if (!(await probeParentsContained())) return null;
    const grant = await input.authorizeWrite();
    await current();
    if (!(await probeParentsContained())) return null;
    return grant;
  } };
}

/** Full source evidence is captured before the short materialization transaction. */
export async function prepareDomainImport(db: Db, input: {
  domain: DomainImportKind; entityId: string; parentId?: string | null; operationRef?: string;
  sourceKey: string; bindingDigest: string; libraryRoot: string; stagingRoot?: string; sourceRoot?: string;
  plan: ImportPlan; data: Record<string, unknown>; authority: DomainImportAuthority;
  targetEvidence?: readonly TargetContainmentEvidence[];
}): Promise<DomainImportIntent> {
  await authority(db, input.authority);
  const plan = input.plan;
  const sourceRoot = input.stagingRoot ?? input.sourceRoot;
  if (!sourceRoot) throw new DomainImportCompletionConflict("an explicit owned/registered source root is required", plan.id);
  if (!plan.files.length || plan.files.length > 128) throw new DomainImportCompletionConflict("import target budget exceeded", plan.id);
  for (const file of plan.files) {
    if (!(await containExistingPath(sourceRoot, file.sourcePath)))
      throw new DomainImportCompletionConflict("plan source escapes its owned/registered source root", plan.id);
    const snapshot = await sourceContentSnapshot(file.sourcePath, { deviceId: file.sourceDevice,
      inode: file.sourceInode, type: file.sourceType, sizeBytes: file.sizeBytes }, input.authority.signal);
    if (file.sourceContentSha256 !== undefined && file.sourceContentSha256 !== snapshot.sha256)
      throw new DomainImportCompletionConflict("source bytes differ from their original inspection witness", plan.id);
    file.sourceContentSha256 = snapshot.sha256;
    if (snapshot.identity.linkCount !== undefined) file.sourceLinkCount = snapshot.identity.linkCount;
  }
  plan.captureTargetIdentity = true;
  const job = input.authority.jobId ? await db.selectFrom("jobs").select(["id", "actor_user_id"])
    .where("id", "=", input.authority.jobId).executeTakeFirst() : null;
  if (input.authority.jobId && !job) throw new DomainImportCompletionConflict("origin job missing", plan.id);
  const targets = input.targetEvidence ? [...input.targetEvidence]
    : await Promise.all(plan.files.map(file => captureTargetContainment(input.libraryRoot, file.targetPath)));
  if (targets.length !== plan.files.length || targets.some((target, index) => target.targetPath !== path.resolve(plan.files[index]!.targetPath)))
    throw new DomainImportCompletionConflict("original target evidence differs from the planned target set", plan.id);
  for (const target of targets) if (!(await verifyTargetContainment(target)))
    throw new DomainImportCompletionConflict("original target containment changed during planning", plan.id);
  const intent = intentSchema.parse({ version: 1, domain: input.domain, entityId: input.entityId,
    parentId: input.parentId ?? null, operationRef: input.operationRef ?? input.authority.operationRef ?? input.authority.jobId ?? randomUUID(),
    sourceKey: input.sourceKey, planId: plan.id, planDigest: domainImportDigest(plan), bindingDigest: input.bindingDigest,
    originJobId: job?.id ?? null, originActorId: job?.actor_user_id ?? null,
    targets,
    sources: await Promise.all(plan.files.map(file => captureTargetContainment(sourceRoot, file.sourcePath))),
    staging: input.stagingRoot ? await captureTargetContainment(input.stagingRoot, input.stagingRoot) : null,
    data: input.data });
  if (Buffer.byteLength(JSON.stringify(intent)) > maxPayload) throw new DomainImportCompletionConflict("completion context budget exceeded", plan.id);
  return intent;
}

/** Called ONLY by createPlan(onMaterialized), in the same transaction as every original step. */
export async function admitDomainImport(db: Db, intent: DomainImportIntent, port: DomainImportAuthority,
  assertBinding: (db: Db) => Promise<void>): Promise<void> {
  if (!db.isTransaction) throw new DomainImportCompletionConflict("admission requires the journal transaction", intent.planId);
  await authority(db, port, intent); await assertBinding(db);
  const payload = JSON.stringify(intent);
  await db.insertInto("domain_import_completions").values({ plan_id: intent.planId, domain: intent.domain,
    entity_id: intent.entityId, parent_id: intent.parentId, origin_job_id: intent.originJobId, origin_actor_id: intent.originActorId,
    operation_ref: intent.operationRef, source_key: intent.sourceKey,
    payload, payload_sha256: createHash("sha256").update(payload).digest("hex"), status: "pending", result: null,
    created_at: nowIso(), completed_at: null }).execute();
  await authority(db, port, intent);
}

export interface CompletedDomainAsset { path: string; fileAssetId: string }
type ContentObservation = ContentFence & { ctimeNs: string };
async function currentContent(file: string): Promise<ContentObservation> {
  const stat = await lstat(file, { bigint: true });
  return { deviceId: String(stat.dev), inode: String(stat.ino), sizeBytes: Number(stat.size),
    type: stat.isFile() ? "file" : stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "symlink" : "other",
    linkCount: Number(stat.nlink), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) };
}
const sameContent = (a: ContentObservation, b: ContentObservation) => sameFence(a, b) && a.ctimeNs === b.ctimeNs;

/** Serialize canonical identity reads with monitoring/deletion/policy edits in the owning TX. */
export async function lockDomainImportEntity(db: Db, domain: DomainImportKind, entityId: string): Promise<void> {
  if (!db.isTransaction) return;
  const table = ({ podcast: "podcast_episodes", periodical: "periodical_issues", creator: "creator_media", comic: "comic_issues" } as const)[domain];
  if (isPostgresDb(db)) await db.selectFrom(table).select("identity_id").where("identity_id", "=", entityId).forUpdate().execute();
  else await db.updateTable(table).set({ updated_at: sql.ref("updated_at") }).where("identity_id", "=", entityId).execute();
}
export async function lockDomainImportParent(db: Db, domain: DomainImportKind, parentId: string): Promise<void> {
  if (!db.isTransaction) return;
  const table = ({ podcast: "podcast_shows", periodical: "periodical_publications", creator: "creators", comic: "comic_series" } as const)[domain];
  if (isPostgresDb(db)) await db.selectFrom(table).select("identity_id").where("identity_id", "=", parentId).forUpdate().execute();
  else await db.updateTable(table).set({ updated_at: sql.ref("updated_at") }).where("identity_id", "=", parentId).execute();
}

export async function assertDomainImportAttachment(db: Db, intent: DomainImportIntent, input: {
  digest: string; fileAssetId: string | null; completed: boolean; assets: CompletedDomainAsset[]; resourceRef: string; wanted?: boolean;
}): Promise<void> {
  if (input.digest !== intent.bindingDigest)
    throw new DomainImportCompletionConflict("current canonical source, policy or destination differs", intent.planId);
  const original = intent.data.originalFileAssetId;
  if (original !== null && typeof original !== "string")
    throw new DomainImportCompletionConflict("invalid original attachment witness", intent.planId);
  if (input.fileAssetId !== original && !(input.completed && input.assets.some(asset => asset.fileAssetId === input.fileAssetId)))
    throw new DomainImportCompletionConflict("canonical attachment changed", intent.planId);
  if (input.wanted !== undefined && !input.completed && input.wanted !== intent.data.originalWanted)
    throw new DomainImportCompletionConflict("current acquisition intent changed", intent.planId);
  if (await db.selectFrom("deletion_tombstones").select("id").where("resource_ref", "=", input.resourceRef)
    .where("blocks_reacquire", "=", 1).where("cleared_at", "is", null).executeTakeFirst())
    throw new DomainImportCompletionConflict("a current deliberate-deletion fence prevents attachment", intent.planId);
}

/** Retry only the original journal, under its existing step-aware source/receipt recovery fences. */
export async function executeDomainImport(db: Db, planId: string, port: DomainImportAuthority, options: {
  authorizeWrite: () => Promise<EffectCapability | null>;
  assertBinding: (db: Db, intent: DomainImportIntent) => Promise<void>;
}): Promise<void> {
  const { intent } = await readDomainImport(db, planId);
  await authority(db, port, intent);
  const proof = await readBoundedMultipartImportJournal(db, planId, {
    targetCount: intent.targets.length, budget: { remainingBytes: 1_048_576 } });
  const plan: ImportPlan = JSON.parse(proof.journal.plan);
  if (domainImportDigest(plan) !== intent.planDigest)
    throw new DomainImportCompletionConflict("original plan changed", planId);
  if (proof.journal.status === "completed") return;
  await options.assertBinding(db, intent);
  if (proof.journal.status === "invalidated" || plan.files.some(file => !file.sourceContentSha256))
    throw new DomainImportCompletionConflict("invalidated original or missing source content witness", planId);
  // Do not demand sources already consumed by legitimate done placement/unlink steps. The shared
  // executor validates each remaining source and every recorded target/partial against this exact
  // full-content-bound plan. Its uncertain-object/no-replace decisions are not rewritten here.
  const check = async (connection: Db) => {
    await authority(connection, port, intent);
    const current = await readDomainImport(connection, planId);
    if (current.intent.planDigest !== intent.planDigest || current.row.status === "completed")
      throw new DomainImportCompletionConflict("original completion ownership changed", planId);
    await options.assertBinding(connection, intent);
    for (const source of intent.sources) {
      // Already retired sources are decided by the shared step-aware target receipts. Any source
      // that still exists must remain inside its original registered/owned namespace.
      const present = await lstatSourceIdentity(source.targetPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (present && !(await verifyTargetContainment(source)))
        throw new DomainImportCompletionConflict("original source containment changed", planId);
    }
  };
  const executor = new ImportExecutor(db, {
    // This durable original intent plus current authority is an explicit resume scope. The
    // executor still requires its original attempted placement and exact current target proof
    // before accepting a consumed atomic-move source. Copied moves retain their separate scope.
    resumeReviewedMoves: true,
    authorizeWrite: async () => { await check(db); return options.authorizeWrite(); },
    guardJournalWrite: check,
    verifyTarget: targetContainmentVerifier(intent.targets, async () => { await check(db); return true; }),
    ...(port.signal ? { signal: port.signal } : {}),
  });
  const report = await executor.execute(planId);
  if (report.status !== "completed") {
    const reason = report.reason?.replace(/[\r\n\u0000-\u001f]/g, " ").slice(0, 512);
    throw new DomainImportCompletionConflict(
      `journal execution ${report.status}${reason ? `: ${reason}` : ""}; review the original plan`, planId);
  }
}

/** Complete metadata from ORIGINAL current-content receipts. Never moves/replays/downloads files. */
export async function completeDomainImport<T>(db: Db, planId: string, port: DomainImportAuthority, options: {
  assertBinding: (db: Db, intent: DomainImportIntent, assets: CompletedDomainAsset[], completed: boolean) => Promise<void>;
  link: (db: Db, intent: DomainImportIntent, assets: CompletedDomainAsset[]) => Promise<T>;
  parseResult: (value: unknown) => T;
}): Promise<T> {
  const seed = await readDomainImport(db, planId), intent = seed.intent;
  await authority(db, port, intent);
  const proof = await readBoundedMultipartImportJournal(db, planId, {
    targetCount: intent.targets.length, budget: { remainingBytes: 1_048_576 } });
  let plan: ImportPlan;
  try { plan = JSON.parse(proof.journal.plan!); }
  catch { throw new DomainImportCompletionConflict("original plan is unavailable", planId); }
  if (domainImportDigest(plan) !== intent.planDigest || plan.id !== planId ||
      plan.files.some((f, i) => f.targetPath !== intent.targets[i]?.targetPath))
    throw new DomainImportCompletionConflict("original plan/target set changed", planId);
  const receipts = completedImportReceiptsFromJournal(plan, proof);
  const observations: { target: TargetContainmentEvidence; receipt: TargetReceipt; fence: ContentObservation }[] = [];
  for (const target of intent.targets) {
    if (!(await verifyTargetContainment(target))) throw new DomainImportCompletionConflict("target containment changed", planId);
    const receipt = receipts.get(target.targetPath)!;
    const snapshot = await sourceContentSnapshot(target.targetPath, { deviceId: receipt.deviceId,
      inode: receipt.inode, type: "file", sizeBytes: receipt.sizeBytes }, port.signal);
    if (snapshot.sha256 !== receipt.sha256) throw new DomainImportCompletionConflict("placed target bytes changed", planId);
    const fence: ContentObservation = { ...snapshot.identity, linkCount: snapshot.identity.linkCount!,
      mtimeNs: snapshot.mtimeNs, ctimeNs: snapshot.ctimeNs };
    if (!Number.isSafeInteger(fence.linkCount) || !sameContent(fence, await currentContent(target.targetPath)))
      throw new DomainImportCompletionConflict("target changed after content verification", planId);
    observations.push({ target, receipt, fence });
  }
  const work = async (trx: Db): Promise<T> => {
    await authority(trx, port, intent);
    if (isPostgresDb(trx)) await trx.selectFrom("domain_import_completions").select("plan_id").where("plan_id", "=", planId).forUpdate().execute();
    else await trx.updateTable("domain_import_completions").set({ status: sql.ref("status") }).where("plan_id", "=", planId).execute();
    const current = await readDomainImport(trx, planId);
    if (current.row.payload !== seed.row.payload) throw new DomainImportCompletionConflict("completion context changed", planId);
    const currentProof = await readBoundedMultipartImportJournal(trx, planId, {
      targetCount: intent.targets.length, budget: { remainingBytes: 1_048_576 } });
    if (domainImportDigest(currentProof) !== domainImportDigest(proof))
      throw new DomainImportCompletionConflict("original journal changed during completion", planId);
    const assets: CompletedDomainAsset[] = [];
    for (const { target, receipt, fence } of observations) {
      if (!(await verifyTargetContainment(target)) || !sameContent(fence, await currentContent(target.targetPath)))
        throw new DomainImportCompletionConflict("target changed before metadata commit", planId);
      let asset = await trx.selectFrom("file_assets").select(["id", "path", "device_id", "inode", "size_bytes"])
        .where("path", "=", target.targetPath).executeTakeFirst();
      if (asset && (asset.device_id !== receipt.deviceId || asset.inode !== receipt.inode || Number(asset.size_bytes) !== receipt.sizeBytes))
        throw new DomainImportCompletionConflict("target path belongs to another inventory object", planId);
      if (!asset && current.row.status === "completed") throw new DomainImportCompletionConflict("completed asset was removed", planId);
      const id = asset?.id ?? randomUUID();
      const foreign = await trx.selectFrom("ownership_claims as c").innerJoin("physical_files as p", "p.id", "c.physical_file_id")
        .select("c.id").where("c.active", "=", 1).where("c.owner_kind", "=", "library").where("c.owner_ref", "!=", id)
        .where(eb => eb.or([eb("c.path", "=", target.targetPath), eb.and([eb("p.device_id", "=", receipt.deviceId), eb("p.inode", "=", receipt.inode)])])).executeTakeFirst();
      if (foreign) throw new DomainImportCompletionConflict("placed object has another library owner", planId);
      const identity = await statIdentity(target.targetPath), now = nowIso();
      if (identity.deviceId !== fence.deviceId || identity.inode !== fence.inode || identity.sizeBytes !== fence.sizeBytes ||
        identity.linkCount !== fence.linkCount || identity.mtime !== new Date(Number(BigInt(fence.mtimeNs) / 1_000_000n)).toISOString() ||
        !sameContent(fence, await currentContent(target.targetPath)))
        throw new DomainImportCompletionConflict("placed object changed before inventory admission", planId);
      if (!asset) {
        await trx.insertInto("file_assets").values({ id, path: target.targetPath, size_bytes: identity.sizeBytes,
          device_id: identity.deviceId, inode: identity.inode, link_count: identity.linkCount, mtime: identity.mtime,
          media_info: null, quick_hash: null, post_processing_until: null, discovered_at: now, verified_at: now,
          missing_since: null, import_quality: null, import_revision: null, created_at: now, updated_at: now }).execute();
        asset = { id, path: target.targetPath, device_id: identity.deviceId, inode: identity.inode, size_bytes: identity.sizeBytes };
      }
      await withPresentFileBinding(trx, id, async () => undefined);
      const own = intent.domain === "podcast" && intent.parentId ? { kind: "podcast-episode" as const,
        episodeId: intent.entityId, showId: intent.parentId, fileAssetId: id } : intent.domain !== "podcast" ? {
        kind: "attachment" as const, domain: ({ creator: "creator-media", comic: "comic-issue", periodical: "periodical-issue" } as const)[intent.domain],
        identityId: intent.entityId, fileAssetId: id } : null;
      const other = own ? await hasOtherDeletionTargetReferences(trx, own) : await hasCanonicalFileReferences(trx, id);
      if (other) throw new DomainImportCompletionConflict("asset has a different canonical attachment", planId);
      await new OwnershipGraph(trx).ingestLibraryFile(id, target.targetPath, identity);
      assets.push({ path: target.targetPath, fileAssetId: id });
    }
    await options.assertBinding(trx, intent, assets, current.row.status === "completed");
    if (current.row.status === "completed") return options.parseResult(JSON.parse(current.row.result ?? "null"));
    let result: T;
    try { result = await options.link(trx, intent, assets); }
    catch (error) { throw new DomainImportCompletionConflict("canonical metadata finalization failed; original context retained", planId, error); }
    const encoded = JSON.stringify(result);
    if (Buffer.byteLength(encoded) > maxPayload) throw new DomainImportCompletionConflict("completion result exceeds budget", planId);
    await authority(trx, port, intent);
    for (const { target, fence } of observations)
      if (!sameContent(fence, await currentContent(target.targetPath))) throw new DomainImportCompletionConflict("target changed at metadata commit", planId);
    const changed = await trx.updateTable("domain_import_completions").set({ status: "completed", result: encoded, completed_at: nowIso() })
      .where("plan_id", "=", planId).where("status", "in", ["pending", "needs_review"]).executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1) throw new DomainImportCompletionConflict("completion ownership changed", planId);
    return result;
  };
  return db.isTransaction ? work(db) : db.transaction().execute(work);
}

/** Preserve only the original context-bound staging needed by an incomplete journal. */
export async function retainDomainImportStaging(db: Db, planId: string, stagingRoot: string,
  completedCleanup = false): Promise<boolean> {
  if (!(await db.selectFrom("domain_import_completions").select("plan_id").where("plan_id", "=", planId).executeTakeFirst()))
    return (await db.selectFrom("import_plans").select("id").where("id", "=", planId).executeTakeFirst()) !== undefined;
  const record = await readDomainImport(db, planId);
  if (!record.intent.staging || path.resolve(record.intent.staging.targetPath) !== path.resolve(stagingRoot)) return true;
  if (!(await verifyTargetContainment(record.intent.staging))) return true; // never delete a replaced directory
  const journal = await db.selectFrom("import_plans").select(["status", "plan"]).where("id", "=", planId).executeTakeFirst();
  // The original caller's finally is resource cleanup, not a fresh deletion grant. Completed
  // contexts are retired only through cleanupCompletedDomainImportStaging's current authority.
  if (journal?.status === "completed") return record.row.status !== "completed" || !completedCleanup;
  if (!journal || Buffer.byteLength(journal.plan) > 1_048_576) return true;
  const plan: ImportPlan = JSON.parse(journal.plan);
  if (domainImportDigest(plan) !== record.intent.planDigest) return true;
  for (const file of plan.files) {
    if (!isWithin(stagingRoot, file.sourcePath)) continue;
    const source = await lstatSourceIdentity(file.sourcePath).catch(() => null);
    // A replaced object is review evidence too, never permission to recursively remove it.
    if (source) return true;
  }
  return (await readdir(stagingRoot)).length > 0;
}

/** A cold recovery has no original caller's finally block. Retire only that context's own private
 * staging directory after successful target-backed completion, with fresh mode/actor/FS authority. */
export async function cleanupCompletedDomainImportStaging(db: Db, planId: string, port: DomainImportAuthority,
  authorizeWrite: () => Promise<EffectCapability | null>): Promise<void> {
  const record = await readDomainImport(db, planId);
  if (record.row.status !== "completed" || !record.intent.staging) return;
  const stage = record.intent.staging.targetPath;
  if (await retainDomainImportStaging(db, planId, stage, true)) return;
  const proof = await readBoundedMultipartImportJournal(db, planId, {
    targetCount: record.intent.targets.length, budget: { remainingBytes: 1_048_576 } });
  const plan: ImportPlan = JSON.parse(proof.journal.plan);
  if (domainImportDigest(plan) !== record.intent.planDigest)
    throw new DomainImportCompletionConflict("original staging cleanup plan changed", planId);
  const receipts = completedImportReceiptsFromJournal(plan, proof);
  const known = new Map(plan.files.map(file => [path.resolve(file.sourcePath), file]));
  if (known.size !== plan.files.length) throw new DomainImportCompletionConflict("ambiguous staging cleanup source", planId);
  const allowedDirectories = new Set([path.resolve(stage)]);
  for (const file of plan.files) {
    if (!isWithin(stage, file.sourcePath)) throw new DomainImportCompletionConflict("cleanup source escaped owned staging", planId);
    for (let directory = path.dirname(file.sourcePath); directory !== path.resolve(stage); directory = path.dirname(directory)) {
      if (!isWithin(stage, directory)) throw new DomainImportCompletionConflict("cleanup parent escaped owned staging", planId);
      allowedDirectories.add(directory);
    }
  }
  const observations = new Map<string, ContentObservation>();
  const targetObservations = new Map<string, { path: string; fence: ContentObservation }>();
  const directories: string[] = [];
  // Never recursively delete a stage. Only original planned files may be retired; unknown files,
  // links, replaced bytes, or writable/foreign directory namespaces preserve the whole stage.
  const inspect = async (directory: string): Promise<void> => {
    const stat = await lstat(directory, { bigint: true });
    if (!stat.isDirectory() || (process.platform !== "win32" &&
      ((stat.mode & 0o022n) !== 0n || (process.getuid && stat.uid !== BigInt(process.getuid())))))
      throw new DomainImportCompletionConflict("owned staging namespace changed", planId);
    directories.push(directory);
    const entries = await readdir(directory);
    if (directories.length + observations.size + entries.length > 1024)
      throw new DomainImportCompletionConflict("staging cleanup exceeds bounded inventory", planId);
    for (const name of entries) {
      const item = path.join(directory, name);
      if (allowedDirectories.has(item)) { await inspect(item); continue; }
      const file = known.get(item);
      const containment = record.intent.sources.find(source => source.targetPath === item);
      if (!file || !containment || !(await verifyTargetContainment(containment)))
        throw new DomainImportCompletionConflict("unrecognized object in owned staging", planId);
      const source = await sourceContentSnapshot(item, { deviceId: file.sourceDevice, inode: file.sourceInode,
        type: file.sourceType, sizeBytes: file.sizeBytes }, port.signal);
      const receipt = receipts.get(file.targetPath)!;
      const targetContainment = record.intent.targets.find(entry => entry.targetPath === file.targetPath);
      if (!targetContainment || !(await verifyTargetContainment(targetContainment)))
        throw new DomainImportCompletionConflict("completed target containment changed before cleanup", planId);
      const target = await sourceContentSnapshot(file.targetPath, receipt, port.signal);
      const expectedLinks = file.sourceLinkCount === undefined ? undefined
        : file.sourceLinkCount + (file.strategy === "hardlink" ? 1 : 0);
      if (source.sha256 !== file.sourceContentSha256 || target.sha256 !== receipt.sha256 ||
        source.identity.linkCount !== expectedLinks)
        throw new DomainImportCompletionConflict("staging or completed target bytes changed", planId);
      const fence = await currentContent(item);
      if (fence.deviceId !== source.identity.deviceId || fence.inode !== source.identity.inode ||
        fence.sizeBytes !== source.identity.sizeBytes || fence.type !== source.identity.type ||
        fence.linkCount !== source.identity.linkCount || fence.mtimeNs !== source.mtimeNs || fence.ctimeNs !== source.ctimeNs)
        throw new DomainImportCompletionConflict("staging source changed after cleanup proof", planId);
      observations.set(item, fence);
      const targetFence = await currentContent(file.targetPath);
      if (targetFence.deviceId !== target.identity.deviceId || targetFence.inode !== target.identity.inode ||
        targetFence.sizeBytes !== target.identity.sizeBytes || targetFence.type !== target.identity.type ||
        targetFence.linkCount !== target.identity.linkCount || targetFence.mtimeNs !== target.mtimeNs || targetFence.ctimeNs !== target.ctimeNs)
        throw new DomainImportCompletionConflict("completed target changed after cleanup proof", planId);
      targetObservations.set(item, { path: file.targetPath, fence: targetFence });
    }
  };
  await inspect(stage);
  await authority(db, port, record.intent);
  const grant = await authorizeWrite();
  if (!grant) return;
  assertCapability(grant, "FILESYSTEM_WRITE", "domain.import.cleanup-staging");
  await authority(db, port, record.intent);
  if (await retainDomainImportStaging(db, planId, stage, true)) return;
  for (const [file, fence] of observations) {
    const source = record.intent.sources.find(entry => entry.targetPath === file);
    const target = targetObservations.get(file)!;
    const targetContainment = record.intent.targets.find(entry => entry.targetPath === target.path);
    await authority(db, port, record.intent);
    if (!source || !targetContainment || !(await verifyTargetContainment(source)) || !(await verifyTargetContainment(targetContainment)) ||
      !sameContent(target.fence, await currentContent(target.path)) ||
      !sameContent(fence, await currentContent(file)))
      throw new DomainImportCompletionConflict("staging source changed before cleanup", planId);
    await unlink(file);
  }
  for (const directory of directories.reverse()) await rmdir(directory); // New/unknown children are never removed.
}

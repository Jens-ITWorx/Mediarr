import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { getBookWorkSeriesMetadata, BookWorkSeriesMetadataError } from "@mediarr/domain";
import {
  BookIsbnWriteError,
  isPostgresDb,
  lockBookIsbnWrite,
  nowIso,
  sql,
  type Db,
} from "@mediarr/database";
import {
  assertBookOrganizationMetadata,
  BookOrganizationConflict,
  bookImportPath,
  parseBookOrganizationRenamePayload,
  readBookOrganizationBinding,
} from "@mediarr/books";
import { assertCapability } from "@mediarr/effects";
import { EventLog, type JobContext } from "@mediarr/jobs";
import {
  captureTargetContainment,
  ImportExecutor,
  ImportJournalProofConflict,
  importOperationsForPlan,
  OwnershipGraph,
  PlanningError,
  planImport,
  readBoundedImportJournal,
  readCompletedImportReceipt,
  sourceContentSnapshot,
  statIdentity,
  verifyTargetContainment,
  WorkbenchPathError,
  type ExecutorOptions,
} from "@mediarr/storage";
import type { Runtime } from "./runtime.js";

export const bookOrganizationTarget = z
  .object({
    workIdentityId: z.uuid(),
    editionId: z.uuid(),
    fileAssetId: z.uuid(),
    format: z.enum(["epub", "pdf", "mobi", "azw3"]),
  })
  .strict();
type Target = z.infer<typeof bookOrganizationTarget>;
type OrganizationRuntime = Pick<
  Runtime,
  "workbench" | "engine" | "effectBroker" | "authorizeDatabaseMutation"
>;
const jobSchema = bookOrganizationTarget
  .extend({
    domain: z.literal("book"),
    planId: z.string().regex(/^book-rename-[a-f0-9]{64}$/),
    actorId: z.uuid(),
    recovery: z.boolean(),
    operationRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  })
  .strict()
  .refine((value) => value.recovery === (value.operationRevision !== null));
const conflict = (message: ConstructorParameters<typeof AppError>[1]) => new AppError(ErrorCode.CONFLICT, message, 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const byteLength = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;

async function cancellationRevision(db: Db, scope: Target) {
  const rows = await db
    .selectFrom("rename_operations")
    .select([
      sql<
        string | null
      >`case when ${byteLength(db, "plan_id")} <= 256 then plan_id else null end`.as("id"),
    ])
    .where("resource_ref", "=", `book-edition:${scope.editionId}`)
    .where("file_asset_id", "=", scope.fileAssetId)
    .where("status", "=", "cancelled")
    .where("active_file_asset_id", "is", null)
    .orderBy("plan_id")
    .limit(129)
    .execute();
  if (
    rows.length > 128 ||
    rows.some((row) => !row.id || !/^book-rename-[a-f0-9]{64}$/.test(row.id))
  )
    throw conflict(applicationMessage("apiMessage.book_organization_retirement_history_requires_d75274a694"));
  return rows.length ? digest(rows.map((row) => row.id)) : null;
}
function reviewToken(
  sourceRevision: string,
  containment: ReturnType<typeof parseBookOrganizationRenamePayload>["targetContainment"],
  afterCancellation: string | null,
  seriesAuthorityRevision?: string
) {
  return digest({
    version: 1,
    sourceRevision,
    afterCancellation,
    ...(seriesAuthorityRevision === undefined ? {} : { seriesAuthorityRevision }),
    target: {
      rootPath: containment.rootPath,
      rootRealPath: containment.rootRealPath,
      rootDeviceId: containment.rootDeviceId,
      rootInode: containment.rootInode,
      relativePath: containment.relativePath,
      targetPath: containment.targetPath,
    },
  });
}

async function seriesAuthority(db: Db, workId: string) {
  try { return await getBookWorkSeriesMetadata(db, workId); }
  catch (error) {
    if (error instanceof BookWorkSeriesMetadataError)
      throw conflict(applicationMessage("apiMessage.book_organization_series_authority_requires_d3ed5fda71"));
    throw error;
  }
}
async function assertSeriesReview(db: Db, payload: ReturnType<typeof parseBookOrganizationRenamePayload>) {
  const current = await seriesAuthority(db, payload.source.scope.workIdentityId);
  if (payload.seriesAuthorityRevision === undefined
    ? current.field.locked
    : current.revision !== payload.seriesAuthorityRevision)
    throw conflict(applicationMessage("apiMessage.book_organization_series_review_changed_73e0e16eef"));
}

function rootFor(runtime: OrganizationRuntime) {
  const roots = runtime.workbench
    .roots()
    .filter((root) => root.kind === "library" && root.domain === "book");
  if (roots.length !== 1) throw conflict(applicationMessage("apiMessage.one_registered_book_library_is_517100ac33"));
  return roots[0]!;
}
function publicScope(target: Target) {
  return {
    workIdentityId: target.workIdentityId,
    editionId: target.editionId,
    fileAssetId: target.fileAssetId,
    format: target.format,
  };
}

async function assertScope(db: Db, target: Target) {
  if (
    !(await db
      .selectFrom("book_editions as edition")
      .innerJoin("edition_format_assets as mapping", "mapping.edition_id", "edition.id")
      .select("edition.id")
      .where("edition.id", "=", target.editionId)
      .where("edition.kind", "=", "ebook")
      .where("edition.work_identity_id", "=", target.workIdentityId)
      .where("mapping.file_asset_id", "=", target.fileAssetId)
      .where("mapping.format", "=", target.format)
      .executeTakeFirst())
  )
    throw conflict(applicationMessage("apiMessage.original_book_organization_target_is_5692ff1ba1"));
}

async function authority(
  db: Db,
  runtime: OrganizationRuntime,
  actorId: string,
  active: (trx: Db) => Promise<void>,
  physical: boolean
) {
  const verify = async () => {
    await active(db);
    let query = db
      .selectFrom("users")
      .select("id")
      .where("id", "=", actorId)
      .where("role", "=", "admin")
      .where("disabled_at", "is", null);
    if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
    if (!(await query.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.current_administrator_access_is_required_4a10e2a8c8"), 403);
    if (physical && !rootFor(runtime).writable)
      throw conflict(applicationMessage("apiMessage.the_registered_book_library_is_f06b6c7ade"));
  };
  await verify();
  const settings = () =>
    db
      .selectFrom("app_settings")
      .select([
        "key",
        sql<string | null>`case when ${byteLength(db, "value")} <= 32 then value else null end`.as(
          "value"
        ),
      ])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"])
      .orderBy("key")
      .execute();
  const before = await settings();
  const modeRow = before.find((row) => row.key === "runtime.mode");
  const mode = modeRow ? modeRow.value : "normal";
  if (
    before.some((row) => row.key === "runtime.denyAllSideEffects" && row.value !== "0") ||
    mode === null ||
    !["normal", "safe", "paused", "maintenance", "drain"].includes(mode) ||
    (physical && mode === "safe")
  )
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      applicationMessage("apiMessage.book_organization_is_denied_by_ad82b84fa3"),
      403
    );
  const grant = await runtime.authorizeDatabaseMutation(db, "books.organize");
  if (!grant)
    throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.book_organization_metadata_is_denied_faa032aa29"), 403);
  assertCapability(grant, "DB_MUTATE", "books.organize");
  await verify();
  if (JSON.stringify(await settings()) !== JSON.stringify(before))
    throw conflict(applicationMessage("apiMessage.book_organization_authority_changed_6b8844045f"));
}

async function review(db: Db, runtime: OrganizationRuntime, raw: Target) {
  const target = bookOrganizationTarget.parse(raw),
    root = rootFor(runtime);
  const series = await seriesAuthority(db, target.workIdentityId);
  const source = await readBookOrganizationBinding(db, { ...target, libraryRoot: root.path });
  const binding = source.binding;
  if (series.seriesName !== binding.series || series.seriesPosition !== binding.seriesPosition ||
      (await seriesAuthority(db, target.workIdentityId)).revision !== series.revision)
    throw conflict(applicationMessage("apiMessage.book_organization_series_changed_during_1335f5fd77"));
  const destination = path.resolve(
    bookImportPath(
      root.path,
      {
        author: binding.author,
        title: binding.title,
        series: binding.series,
        seriesPosition: binding.seriesPosition,
        language: binding.language,
        isbn: binding.isbn,
        year: binding.year,
        format: target.format,
        confidence: 1,
        evidence: [],
      },
      source.naming.templates
    )
  );
  const relative = (file: string) => path.relative(root.path, file).split(path.sep).join("/");
  const projection = {
    ...publicScope(target),
    sourceRelativePath: relative(source.asset.path),
    targetRelativePath: relative(destination),
  };
  if (source.asset.path === destination)
    return { source, projection, payload: null, token: null, reason: null };
  const plan = await planImport({
    files: [
      {
        sourcePath: source.asset.path,
        targetPath: destination,
        sourceContentSha256: source.source.sha256,
        role: "media",
      },
    ],
    policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
    probeCapabilities: false,
  });
  if (
    plan.collisions.length ||
    plan.files.length !== 1 ||
    plan.files[0]!.strategy !== "move" ||
    plan.files[0]!.crossDevice
  )
    throw conflict(applicationMessage("apiMessage.book_organization_requires_an_unoccupied_583ff640d3"));
  const targetContainment = await captureTargetContainment(root.path, destination);
  const afterCancellation = await cancellationRevision(db, target);
  const token = reviewToken(source.revision, targetContainment, afterCancellation, series.revision);
  plan.id = `book-rename-${token}`;
  plan.correlationId = plan.id;
  plan.captureTargetIdentity = true;
  plan.files[0]!.sourceLinkCount = 1;
  const payload = parseBookOrganizationRenamePayload({
    version: 1,
    kind: "book-organization",
    originalPlanId: source.original.planId,
    previousPlanId: source.latest.renameCount ? source.latest.planId : null,
    afterCancellation,
    seriesAuthorityRevision: series.revision,
    source,
    targetContainment,
    plan,
  });
  const parent = await lstat(path.dirname(destination)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const reason = !root.writable
    ? "The Book library is read-only"
    : !parent && process.platform !== "linux"
      ? "Reviewed directory creation requires Linux"
      : null;
  if (
    !parent &&
    process.platform === "linux" &&
    !(await verifyTargetContainment(targetContainment))
  )
    throw conflict(applicationMessage("apiMessage.book_destination_containment_changed_during_d0e53a59db"));
  await assertBookOrganizationMetadata(db, source);
  await assertSeriesReview(db, payload);
  return { source, projection, payload, token, reason };
}

export async function reviewBookOrganization(db: Db, runtime: OrganizationRuntime, target: Target) {
  const value = await review(db, runtime, target);
  const physical = await runtime.effectBroker.authorize("FILESYSTEM_DESTRUCTIVE", "books.organize");
  if (value.payload) await assertSeriesReview(db, value.payload);
  return {
    ...value.projection,
    status: value.payload ? (value.reason ? "review_required" : "ready") : "unchanged",
    expectedRevision: value.payload && !value.reason ? value.token : null,
    canApply: !!value.payload && !value.reason && physical.granted,
    reason: value.reason,
  };
}

async function load(db: Db, planId: string) {
  const row = await db
    .selectFrom("rename_operations")
    .selectAll()
    .where("plan_id", "=", planId)
    .where(byteLength(db, "payload"), "<=", 1_000_000)
    .where(byteLength(db, "status"), "<=", 32)
    .where(byteLength(db, "resource_ref"), "<=", 80)
    .where(byteLength(db, "actor_id"), "<=", 36)
    .where(byteLength(db, "file_asset_id"), "<=", 36)
    .where(byteLength(db, "active_file_asset_id"), "<=", 36)
    .where(byteLength(db, "created_at"), "<=", 40)
    .where(byteLength(db, "updated_at"), "<=", 40)
    .where(byteLength(db, "error"), "<=", 2000)
    .executeTakeFirst();
  if (!row) throw conflict(applicationMessage("apiMessage.original_book_organization_is_unavailable_05ab5d2418"));
  const payload = parseBookOrganizationRenamePayload(row.payload);
  if (
    payload.plan.id !== planId ||
    row.resource_ref !== `book-edition:${payload.source.scope.editionId}` ||
    planId !==
      `book-rename-${reviewToken(payload.source.revision, payload.targetContainment, payload.afterCancellation, payload.seriesAuthorityRevision)}` ||
    row.file_asset_id !== payload.source.scope.fileAssetId ||
    !z.uuid().safeParse(row.actor_id).success ||
    ![
      "planned",
      "executing",
      "metadata_pending",
      "needs_review",
      "completed",
      "cancelled",
    ].includes(row.status)
  )
    throw conflict(applicationMessage("apiMessage.original_book_organization_scope_changed_1f6e450fe8"));
  return { row, payload };
}

function operationRevision(row: Awaited<ReturnType<typeof load>>["row"]) {
  return digest({
    version: 1,
    planId: row.plan_id,
    fileAssetId: row.file_asset_id,
    resourceRef: row.resource_ref,
    activeFileAssetId: row.active_file_asset_id,
    payload: row.payload,
    status: row.status,
    actorId: row.actor_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

async function originalExecutionStopped(db: Db, planId: string, exceptJobId?: string) {
  let query = db
    .selectFrom("jobs")
    .select(sql<number>`1`.as("present"))
    .where("correlation_id", "=", planId)
    .where("type", "in", ["books.organize", "books.organize-recover"])
    .where((eb) =>
      eb.or([
        eb("status", "not in", ["succeeded", "failed", "cancelled"]),
        eb("status", "is", null),
      ])
    );
  if (exceptJobId) query = query.where("id", "!=", exceptJobId);
  if (await query.limit(1).executeTakeFirst())
    throw conflict(applicationMessage("apiMessage.the_original_book_organization_execution_0aa99b7dd3"));
}

async function assertOriginalJob(db: Db, saved: Awaited<ReturnType<typeof load>>) {
  const rows = await db
    .selectFrom("jobs")
    .select([
      sql<string | null>`case when ${byteLength(db, "id")} <= 36 then id else null end`.as("id"),
      sql<
        string | null
      >`case when ${byteLength(db, "payload")} <= 2000 then payload else null end`.as("payload"),
    ])
    .where("correlation_id", "=", saved.row.plan_id)
    .where("resource_ref", "=", saved.row.resource_ref)
    .where("type", "=", "books.organize")
    .limit(2)
    .execute();
  if (rows.length !== 1 || !z.uuid().safeParse(rows[0]!.id).success || !rows[0]!.payload)
    throw conflict(applicationMessage("apiMessage.original_book_organization_job_evidence_9c4f77c687"));
  let parsed: ReturnType<typeof jobSchema.safeParse>;
  try {
    parsed = jobSchema.safeParse(JSON.parse(rows[0]!.payload));
  } catch {
    throw conflict(applicationMessage("apiMessage.original_book_organization_job_evidence_9c4f77c687"));
  }
  if (
    !parsed.success ||
    parsed.data.recovery ||
    parsed.data.actorId !== saved.row.actor_id ||
    parsed.data.planId !== saved.row.plan_id ||
    JSON.stringify(publicScope(parsed.data)) !==
      JSON.stringify(publicScope(saved.payload.source.scope)) ||
    JSON.stringify(parsed.data) !== rows[0]!.payload
  )
    throw conflict(applicationMessage("apiMessage.original_book_organization_job_evidence_9e91b45502"));
}

async function untouchedJournal(
  db: Db,
  saved: Awaited<ReturnType<typeof load>>,
  cancelled = false
) {
  const result = await reviewedJournal(db, saved.payload, cancelled);
  if (
    !(cancelled
      ? result.journal.status === "invalidated"
      : ["planned", "executing"].includes(result.journal.status)) ||
    result.journal.completed_at !== null ||
    result.steps.some(
      (step) =>
        step.state !== "pending" ||
        step.attempt !== 0 ||
        step.started_at !== null ||
        step.finished_at !== null
    )
  )
    throw conflict(applicationMessage("apiMessage.book_organization_has_attempted_physical_4a16ebdc4c"));
}

const receiptSchema = z
  .object({
    deviceId: z.string().regex(/^\d{1,64}$/),
    inode: z.string().regex(/^\d{1,64}$/),
    type: z.literal("file"),
    sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    linkCount: z.number().int().positive().optional(),
  })
  .strict();
const completedTimestamp = z.string().max(40).datetime({ offset: true });
async function reviewedJournal(
  db: Db,
  payload: ReturnType<typeof parseBookOrganizationRenamePayload>,
  allowInvalidated = false
) {
  const value = await readBoundedImportJournal(db, payload.plan.id, payload.plan),
    expected = importOperationsForPlan(payload.plan);
  if (
    !["planned", "executing", "completed", ...(allowInvalidated ? ["invalidated"] : [])].includes(
      value.journal.status
    )
  )
    throw conflict(applicationMessage("apiMessage.book_organization_journal_requires_explicit_524fc0159c"));
  let placed: z.infer<typeof receiptSchema> | null = null;
  for (const [index, step] of value.steps.entries()) {
    const original = expected[index]!;
    let wire: Record<string, unknown>;
    try {
      wire = z.record(z.string(), z.unknown()).parse(JSON.parse(step.expected));
    } catch {
      throw conflict(applicationMessage("apiMessage.book_organization_step_evidence_is_70fe17faee"));
    }
    const { targetReceipt, ...source } = wire;
    const started = completedTimestamp.safeParse(step.started_at).success;
    const finished = completedTimestamp.safeParse(step.finished_at).success;
    if (
      step.state === "pending"
        ? step.attempt !== 0 ||
          step.started_at !== null ||
          step.finished_at !== null ||
          targetReceipt !== undefined
        : step.state === "in_progress"
          ? step.attempt < 1 || !started || step.finished_at !== null
          : step.state !== "done" || step.attempt < 1 || !started || !finished
    )
      throw conflict(applicationMessage("apiMessage.book_organization_step_lifecycle_changed_9c43671b44"));
    if (step.kind === "place" && step.state === "done" && targetReceipt === undefined)
      throw conflict(applicationMessage("apiMessage.completed_book_placement_lacks_its_de550889fc"));
    const reviewed: Record<string, unknown> = JSON.parse(original.expected);
    if (
      step.step_index !== original.step_index ||
      step.kind !== original.kind ||
      step.source_path !== original.source_path ||
      step.target_path !== original.target_path ||
      Object.keys(source).length !== Object.keys(reviewed).length ||
      Object.keys(reviewed).some((key) => source[key] !== reviewed[key])
    )
      throw conflict(applicationMessage("apiMessage.book_organization_journal_differs_from_67f11b680c"));
    if (targetReceipt !== undefined) {
      const receipt = receiptSchema.safeParse(targetReceipt),
        file = payload.plan.files[0]!;
      if (
        !receipt.success ||
        placed ||
        step.kind !== "place" ||
        step.target_path !== file.targetPath ||
        receipt.data.deviceId !== file.sourceDevice ||
        receipt.data.inode !== file.sourceInode ||
        receipt.data.sizeBytes !== file.sizeBytes ||
        receipt.data.sha256 !== file.sourceContentSha256 ||
        (receipt.data.linkCount !== undefined && receipt.data.linkCount !== 1)
      )
        throw conflict(applicationMessage("apiMessage.book_organization_placement_receipt_changed_19362a0528"));
      if (step.state === "done") placed = receipt.data;
    }
  }
  return { ...value, placed };
}

async function sourceOrPlaced(
  db: Db,
  runtime: OrganizationRuntime,
  payload: ReturnType<typeof parseBookOrganizationRenamePayload>,
  signal?: AbortSignal
) {
  if (db.isTransaction)
    throw conflict(applicationMessage("apiMessage.book_organization_hashing_requires_an_61c88fd342"));
  const source = await lstat(payload.source.asset.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw conflict(applicationMessage("apiMessage.reviewed_book_source_is_unavailable_3943023bcf"));
  });
  if (source) {
    await assertReviewedSource(runtime, payload);
    return () => assertReviewedSource(runtime, payload);
  }
  const journal = await reviewedJournal(db, payload),
    file = payload.plan.files[0]!;
  const placing = journal.steps.find((step) => step.kind === "place");
  // The executor rechecks its target after the native rename, before it can persist the receipt.
  // Only this exact active in-progress step may finish; operator recovery still requires completion.
  if (
    !journal.placed &&
    !(placing?.state === "in_progress" && placing.attempt > 0 && placing.finished_at === null)
  )
    throw conflict(applicationMessage("apiMessage.original_book_placement_is_not_a717574782"));
  const target = await sourceContentSnapshot(file.targetPath, undefined, signal);
  if (
    target.identity.deviceId !== file.sourceDevice ||
    target.identity.inode !== file.sourceInode ||
    target.identity.sizeBytes !== file.sizeBytes ||
    target.identity.linkCount !== 1 ||
    target.sha256 !== file.sourceContentSha256
  )
    throw conflict(applicationMessage("apiMessage.original_book_placement_object_changed_1c79da41a6"));
  const verify = async () => {
    const object = await lstat(file.targetPath, { bigint: true });
    if (
      !object.isFile() ||
      String(object.dev) !== file.sourceDevice ||
      String(object.ino) !== file.sourceInode ||
      Number(object.size) !== file.sizeBytes ||
      object.nlink !== 1n ||
      String(object.mtimeNs) !== target.mtimeNs ||
      String(object.ctimeNs) !== target.ctimeNs ||
      path.resolve(rootFor(runtime).path) !== path.resolve(payload.source.scope.libraryRoot) ||
      !rootFor(runtime).writable ||
      !(await verifyTargetContainment(payload.targetContainment))
    )
      throw conflict(applicationMessage("apiMessage.original_book_placement_changed_during_b0c5aeeb32"));
  };
  await verify();
  return verify;
}

export async function listBookOrganizations(db: Db, runtime: OrganizationRuntime, raw: Target) {
  const target = bookOrganizationTarget.parse(raw),
    root = rootFor(runtime);
  await assertScope(db, target);
  const rows = await db
    .selectFrom("rename_operations")
    .select([
      sql<
        string | null
      >`case when ${byteLength(db, "plan_id")} <= 256 then plan_id else null end`.as("id"),
    ])
    .where("resource_ref", "=", `book-edition:${target.editionId}`)
    .where("file_asset_id", "=", target.fileAssetId)
    .orderBy("created_at", "desc")
    .orderBy("plan_id")
    .limit(51)
    .execute();
  const operations = [];
  for (const row of rows.slice(0, 50)) {
    if (!row.id || !/^book-rename-[a-f0-9]{64}$/.test(row.id)) continue;
    try {
      const saved = await load(db, row.id),
        scope = saved.payload.source.scope;
      if (
        JSON.stringify(publicScope(scope)) !== JSON.stringify(target) ||
        path.resolve(scope.libraryRoot) !== path.resolve(root.path)
      )
        throw conflict(applicationMessage("apiMessage.book_organization_history_scope_changed_7f41f20205"));
      let recoveryAllowed = false,
        cancellationAllowed = false;
      if (!["completed", "cancelled", "planned"].includes(saved.row.status)) {
        try {
          await assertOriginalJob(db, saved);
          await originalExecutionStopped(db, row.id);
          await readCompletedImportReceipt(db, saved.payload.plan);
          recoveryAllowed = true;
        } catch {
          /* Retain an inspectable, non-actionable operation. */
        }
      }
      if (
        ["planned", "executing"].includes(saved.row.status) &&
        saved.row.active_file_asset_id === target.fileAssetId
      ) {
        try {
          await assertOriginalJob(db, saved);
          await originalExecutionStopped(db, row.id);
          await untouchedJournal(db, saved);
          cancellationAllowed = true;
        } catch {
          /* Only an untouched stopped intent may be retired. */
        }
      }
      const jobs = await db
        .selectFrom("jobs")
        .select([
          sql<string | null>`case when ${byteLength(db, "id")} <= 36 then id else null end`.as(
            "id"
          ),
          sql<
            string | null
          >`case when status in ('queued','running','succeeded','failed','cancelled','paused') then status else null end`.as(
            "status"
          ),
          sql<
            string | null
          >`case when ${byteLength(db, "payload")} <= 2000 then payload else null end`.as(
            "payload"
          ),
        ])
        .where("correlation_id", "=", row.id)
        .where("resource_ref", "=", `book-edition:${target.editionId}`)
        .where("type", "in", ["books.organize", "books.organize-recover"])
        .orderBy("queued_at", "desc")
        .orderBy("id")
        .limit(128)
        .execute();
      let job: { id: string; status: string } | null = null,
        unprovable = jobs.length === 0 || jobs.length === 128;
      for (const candidate of jobs) {
        let parsed: ReturnType<typeof jobSchema.safeParse>;
        try {
          parsed = jobSchema.safeParse(JSON.parse(candidate.payload ?? "null"));
        } catch {
          unprovable = true;
          continue;
        }
        if (
          !parsed.success ||
          parsed.data.planId !== row.id ||
          JSON.stringify(publicScope(parsed.data)) !== JSON.stringify(target) ||
          !z.uuid().safeParse(candidate.id).success ||
          !candidate.status
        ) {
          unprovable = true;
          continue;
        }
        job ??= { id: candidate.id!, status: candidate.status };
      }
      const canRecover = recoveryAllowed && !unprovable,
        canRetire = cancellationAllowed && !unprovable;
      const stopped = job && ["succeeded", "failed", "cancelled"].includes(job.status);
      const status = canRecover
        ? "metadata_pending"
        : canRetire
          ? "planned"
          : stopped && ["executing", "metadata_pending"].includes(saved.row.status)
            ? "needs_review"
            : saved.row.status;
      operations.push({
        planId: row.id,
        status,
        expectedRevision: operationRevision(saved.row),
        recoveryAllowed: canRecover,
        cancellationAllowed: canRetire,
        job,
        sourceRelativePath: path
          .relative(root.path, saved.payload.source.asset.path)
          .split(path.sep)
          .join("/"),
        targetRelativePath: path
          .relative(root.path, saved.payload.plan.files[0]!.targetPath)
          .split(path.sep)
          .join("/"),
        reason: unprovable
          ? "Book organization job evidence requires review"
          : status === "needs_review"
            ? "Original Book file journal requires review"
            : null,
      });
    } catch {
      operations.push({
        planId: row.id,
        status: "review_required",
        expectedRevision: null,
        recoveryAllowed: false,
        cancellationAllowed: false,
        job: null,
        sourceRelativePath: null,
        targetRelativePath: null,
        reason: "Original Book organization evidence cannot be verified",
      });
    }
  }
  return {
    ...target,
    operations,
    truncated:
      rows.length > 50 || rows.some((row) => !row.id || !/^book-rename-[a-f0-9]{64}$/.test(row.id)),
  };
}

async function exactJob(db: Db, id: string, input: z.infer<typeof jobSchema>) {
  if (
    !(await db
      .selectFrom("jobs")
      .select("id")
      .where("id", "=", id)
      .where("type", "=", input.recovery ? "books.organize-recover" : "books.organize")
      .where("resource_ref", "=", `book-edition:${input.editionId}`)
      .where("correlation_id", "=", input.planId)
      .where("payload", "=", JSON.stringify(input))
      .executeTakeFirst())
  )
    throw conflict(applicationMessage("apiMessage.book_organization_job_no_longer_c4a8487b21"));
}

async function assertPlannedOperation(
  db: Db,
  payload: ReturnType<typeof parseBookOrganizationRenamePayload>,
  actorId: string
) {
  const current = await load(db, payload.plan.id);
  if (
    current.row.status !== "planned" ||
    current.row.actor_id !== actorId ||
    current.row.payload !== JSON.stringify(payload) ||
    current.row.active_file_asset_id !== payload.source.scope.fileAssetId
  )
    throw conflict(applicationMessage("apiMessage.original_book_organization_registration_changed_bf4853ec3f"));
}

async function assertReviewedSource(
  runtime: OrganizationRuntime,
  payload: ReturnType<typeof parseBookOrganizationRenamePayload>
) {
  const source = payload.source;
  try {
    const object = await lstat(source.asset.path, { bigint: true });
    if (
      !object.isFile() ||
      String(object.dev) !== source.asset.deviceId ||
      String(object.ino) !== source.asset.inode ||
      Number(object.size) !== source.asset.sizeBytes ||
      object.nlink !== 1n ||
      String(object.mtimeNs) !== source.source.mtimeNs ||
      String(object.ctimeNs) !== source.source.ctimeNs ||
      !rootFor(runtime).writable ||
      path.resolve(rootFor(runtime).path) !== path.resolve(source.scope.libraryRoot) ||
      !(await verifyTargetContainment(source.containment)) ||
      !(await verifyTargetContainment(payload.targetContainment))
    )
      throw new Error("changed");
  } catch {
    throw conflict(applicationMessage("apiMessage.reviewed_book_source_or_library_2dc4aabf61"));
  }
}

export async function enqueueBookOrganization(
  db: Db,
  runtime: OrganizationRuntime,
  target: Target,
  expectedRevision: string,
  actorId: string,
  session: (trx: Db) => Promise<void>
) {
  const scope = bookOrganizationTarget.parse(target),
    planId = `book-rename-${expectedRevision}`;
  const input = jobSchema.parse({
    ...scope,
    domain: "book",
    planId,
    actorId,
    recovery: false,
    operationRevision: null,
  });
  const previous = await db
    .selectFrom("rename_operations")
    .select("plan_id")
    .where("plan_id", "=", planId)
    .executeTakeFirst();
  if (previous)
    return db.transaction().execute(async (trx) => {
      await lockBookIsbnWrite(trx);
      await authority(trx, runtime, actorId, session, true);
      const saved = await load(trx, planId);
      if (
        JSON.stringify(publicScope(saved.payload.source.scope)) !== JSON.stringify(scope) ||
        saved.row.actor_id !== actorId
      )
        throw conflict(applicationMessage("apiMessage.registered_book_organization_belongs_to_557f27abce"));
      const job = await trx
        .selectFrom("jobs")
        .select("id")
        .where("idempotency_key", "=", `${planId}:${actorId}:execute`)
        .executeTakeFirst();
      if (!job) throw conflict(applicationMessage("apiMessage.original_book_organization_job_needs_d32c9ad76f"));
      await exactJob(trx, job.id, input);
      await authority(trx, runtime, actorId, session, true);
      await exactJob(trx, job.id, input);
      const final = await load(trx, planId);
      if (
        final.row.payload !== saved.row.payload ||
        final.row.actor_id !== actorId ||
        final.row.status !== saved.row.status
      )
        throw conflict(applicationMessage("apiMessage.original_book_organization_registration_changed_bf4853ec3f"));
      await assertSeriesReview(trx, saved.payload);
      return { accepted: true as const, ...scope, planId, jobId: job.id, status: "reused" };
    });
  await authority(db, runtime, actorId, session, true);
  const current = await review(db, runtime, scope);
  if (!current.payload || current.reason || current.token !== expectedRevision)
    throw conflict(applicationMessage("apiMessage.book_organization_review_changed_refresh_ca508ec949"));
  const payload = current.payload;
  return db.transaction().execute(async (trx) => {
    await lockBookIsbnWrite(trx);
    await authority(trx, runtime, actorId, session, true);
    await assertBookOrganizationMetadata(trx, payload.source);
    await assertSeriesReview(trx, payload);
    let jobId: string | null = null;
    await new ImportExecutor(trx, { authorizeWrite: async () => null }).createPlan(
      payload.plan,
      async (connection) => {
        const now = nowIso();
        await connection
          .insertInto("rename_operations")
          .values({
            plan_id: planId,
            resource_ref: `book-edition:${scope.editionId}`,
            file_asset_id: scope.fileAssetId,
            active_file_asset_id: scope.fileAssetId,
            payload: JSON.stringify(payload),
            status: "planned",
            error: null,
            actor_id: actorId,
            created_at: now,
            updated_at: now,
          })
          .execute();
        const job = await runtime.engine.enqueueInTransaction(connection, "books.organize", input, {
          correlationId: planId,
          resourceRef: `book-edition:${scope.editionId}`,
          maxAttempts: 1,
          idempotencyKey: `${planId}:${actorId}:execute`,
        });
        jobId = job.id;
        await new EventLog(connection).append("books.organization.queued", {
          resourceRef: `book-edition:${scope.editionId}`,
          jobId,
          payload: { planId, fileAssetId: scope.fileAssetId, actorId },
        });
      }
    );
    if (!jobId) throw conflict(applicationMessage("apiMessage.book_organization_plan_was_already_1cb13c3c43"));
    await authority(trx, runtime, actorId, session, true);
    await exactJob(trx, jobId, input);
    await assertPlannedOperation(trx, payload, actorId);
    await assertBookOrganizationMetadata(trx, payload.source, { excludePlanId: planId });
    await assertSeriesReview(trx, payload);
    if ((await cancellationRevision(trx, scope)) !== payload.afterCancellation)
      throw conflict(applicationMessage("apiMessage.book_organization_retirement_history_changed_be4b70b3be"));
    await assertReviewedSource(runtime, payload);
    return { accepted: true as const, ...scope, planId, jobId, status: "queued" };
  });
}

export async function enqueueBookOrganizationRecovery(
  db: Db,
  runtime: OrganizationRuntime,
  raw: Target,
  planId: string,
  expectedRevision: string,
  actorId: string,
  session: (trx: Db) => Promise<void>
) {
  const target = bookOrganizationTarget.parse(raw);
  const input = jobSchema.parse({
    ...target,
    domain: "book",
    planId,
    actorId,
    recovery: true,
    operationRevision: expectedRevision,
  });
  return db.transaction().execute(async (trx) => {
    await lockBookIsbnWrite(trx);
    await authority(trx, runtime, actorId, session, false);
    const saved = await load(trx, planId);
    if (
      JSON.stringify(publicScope(saved.payload.source.scope)) !== JSON.stringify(target) ||
      path.resolve(saved.payload.source.scope.libraryRoot) !==
        path.resolve(rootFor(runtime).path) ||
      operationRevision(saved.row) !== expectedRevision ||
      !["executing", "metadata_pending", "needs_review"].includes(saved.row.status)
    )
      throw conflict(applicationMessage("apiMessage.book_organization_recovery_review_changed_972e5a4f4e"));
    await assertOriginalJob(trx, saved);
    await originalExecutionStopped(trx, planId);
    await readCompletedImportReceipt(trx, saved.payload.plan);
    const job = await runtime.engine.enqueueInTransaction(trx, "books.organize-recover", input, {
      resourceRef: `book-edition:${target.editionId}`,
      correlationId: planId,
      maxAttempts: 1,
      idempotencyKey: `${planId}:${expectedRevision}:${actorId}:recover`,
    });
    if (job.disposition === "queued")
      await new EventLog(trx).append("books.organization.recovery.queued", {
        resourceRef: `book-edition:${target.editionId}`,
        jobId: job.id,
        payload: { planId, fileAssetId: target.fileAssetId, actorId },
      });
    await authority(trx, runtime, actorId, session, false);
    await exactJob(trx, job.id, input);
    const final = await load(trx, planId);
    if (operationRevision(final.row) !== expectedRevision)
      throw conflict(applicationMessage("apiMessage.book_organization_changed_during_recovery_c75f9ca922"));
    await assertOriginalJob(trx, final);
    await originalExecutionStopped(trx, planId, job.id);
    await readCompletedImportReceipt(trx, saved.payload.plan);
    return { accepted: true as const, ...target, planId, jobId: job.id, status: job.disposition };
  });
}

export async function cancelBookOrganization(
  db: Db,
  runtime: OrganizationRuntime,
  raw: Target,
  planId: string,
  expectedRevision: string,
  actorId: string,
  session: (trx: Db) => Promise<void>
) {
  const target = bookOrganizationTarget.parse(raw);
  return db.transaction().execute(async (trx) => {
    await lockBookIsbnWrite(trx);
    await authority(trx, runtime, actorId, session, false);
    const saved = await load(trx, planId);
    if (
      !["planned", "executing"].includes(saved.row.status) ||
      saved.row.active_file_asset_id !== target.fileAssetId ||
      JSON.stringify(publicScope(saved.payload.source.scope)) !== JSON.stringify(target) ||
      path.resolve(saved.payload.source.scope.libraryRoot) !==
        path.resolve(rootFor(runtime).path) ||
      operationRevision(saved.row) !== expectedRevision
    )
      throw conflict(applicationMessage("apiMessage.book_organization_retirement_review_changed_4357d4d349"));
    await assertOriginalJob(trx, saved);
    await originalExecutionStopped(trx, planId);
    await untouchedJournal(trx, saved);
    const changedAt = nowIso();
    const cancelled = await trx
      .updateTable("rename_operations")
      .set({ status: "cancelled", active_file_asset_id: null, error: null, updated_at: changedAt })
      .where("plan_id", "=", planId)
      .where("status", "in", ["planned", "executing"])
      .where("active_file_asset_id", "=", target.fileAssetId)
      .where("payload", "=", saved.row.payload)
      .executeTakeFirst();
    const retired = await trx
      .updateTable("import_plans")
      .set({
        status: "invalidated",
        error: "Cancelled before source movement",
        updated_at: changedAt,
      })
      .where("id", "=", planId)
      .where("status", "in", ["planned", "executing"])
      .executeTakeFirst();
    if (Number(cancelled.numUpdatedRows) !== 1 || Number(retired.numUpdatedRows) !== 1)
      throw conflict(applicationMessage("apiMessage.book_organization_started_before_retirement_efb6623687"));
    await new EventLog(trx).append("books.organization.cancelled", {
      resourceRef: `book-edition:${target.editionId}`,
      payload: { planId, fileAssetId: target.fileAssetId, actorId, expectedRevision },
    });
    await authority(trx, runtime, actorId, session, false);
    const current = await load(trx, planId);
    if (
      current.row.status !== "cancelled" ||
      current.row.active_file_asset_id !== null ||
      current.row.payload !== saved.row.payload ||
      current.row.actor_id !== saved.row.actor_id ||
      current.row.updated_at !== changedAt
    )
      throw conflict(applicationMessage("apiMessage.book_organization_retirement_changed_before_b76fb62838"));
    await assertOriginalJob(trx, current);
    await originalExecutionStopped(trx, planId);
    await untouchedJournal(trx, current, true);
    return {
      accepted: true as const,
      ...target,
      planId,
      expectedRevision,
      status: "cancelled" as const,
    };
  });
}

export async function executeBookOrganization(
  db: Db,
  runtime: OrganizationRuntime,
  ctx: JobContext,
  testOptions: Pick<ExecutorOptions, "failpoint" | "beforeMoveRename"> = {}
) {
  const input = jobSchema.parse(ctx.payload);
  if (!ctx.assertActive) throw conflict(applicationMessage("apiMessage.book_organization_requires_current_execution_7f96e57ca5"));
  const assertActive = ctx.assertActive;
  const active = async (connection: Db) => {
    await assertActive(connection);
    await exactJob(connection, ctx.jobId, input);
  };
  const saved = await load(db, input.planId),
    payload = saved.payload;
  if (!input.recovery && input.actorId !== saved.row.actor_id)
    throw conflict(applicationMessage("apiMessage.original_book_organization_actor_changed_0cff7e0aa1"));
  if (
    JSON.stringify(publicScope(payload.source.scope)) !== JSON.stringify(publicScope(input)) ||
    path.resolve(rootFor(runtime).path) !== path.resolve(payload.source.scope.libraryRoot)
  )
    throw conflict(applicationMessage("apiMessage.book_organization_scope_changed_4e6250f783"));
  if (saved.row.status === "completed") {
    await authority(db, runtime, input.actorId, active, false);
    const current = await readBookOrganizationBinding(db, payload.source.scope);
    await db.transaction().execute(async (trx) => {
      await lockBookIsbnWrite(trx);
      await authority(trx, runtime, input.actorId, active, false);
      const final = await load(trx, input.planId);
      if (
        final.row.status !== "completed" ||
        final.row.active_file_asset_id !== null ||
        final.row.payload !== saved.row.payload ||
        final.row.actor_id !== saved.row.actor_id ||
        path.resolve(rootFor(runtime).path) !== path.resolve(current.scope.libraryRoot)
      )
        throw conflict(applicationMessage("apiMessage.completed_book_organization_changed_before_200f366492"));
      await assertOriginalJob(trx, final);
      await assertBookOrganizationMetadata(trx, current);
      await readCompletedImportReceipt(trx, payload.plan);
      const object = await lstat(current.asset.path, { bigint: true });
      if (
        !object.isFile() ||
        String(object.dev) !== current.asset.deviceId ||
        String(object.ino) !== current.asset.inode ||
        Number(object.size) !== current.asset.sizeBytes ||
        object.nlink !== 1n ||
        String(object.mtimeNs) !== current.source.mtimeNs ||
        String(object.ctimeNs) !== current.source.ctimeNs ||
        !(await verifyTargetContainment(current.containment))
      )
        throw conflict(applicationMessage("apiMessage.completed_book_organization_object_changed_4f710faf86"));
    });
    return { planId: input.planId, status: "completed" };
  }
  if (input.recovery && operationRevision(saved.row) !== input.operationRevision)
    throw conflict(applicationMessage("apiMessage.book_organization_recovery_review_is_893959f7ec"));
  const metadata = async (
    connection: Db,
    moved = false,
    currentPath?: string,
    completedState = false
  ) => {
    await authority(connection, runtime, input.actorId, active, !moved);
    if (path.resolve(rootFor(runtime).path) !== path.resolve(payload.source.scope.libraryRoot))
      throw conflict(applicationMessage("apiMessage.registered_book_library_changed_2620ad32d1"));
    const current = await load(connection, input.planId);
    if (
      current.row.payload !== saved.row.payload ||
      current.row.actor_id !== saved.row.actor_id ||
      current.row.active_file_asset_id !== (completedState ? null : input.fileAssetId) ||
      !(completedState
        ? current.row.status === "completed"
        : ["planned", "executing", "metadata_pending", "needs_review"].includes(current.row.status))
    )
      throw conflict(applicationMessage("apiMessage.original_book_organization_intent_changed_3374952313"));
    if (input.recovery) await originalExecutionStopped(connection, input.planId, ctx.jobId);
    await assertOriginalJob(connection, current);
    await reviewedJournal(connection, payload);
    if (!moved) await assertSeriesReview(connection, payload);
    await assertBookOrganizationMetadata(connection, payload.source, {
      excludePlanId: input.planId,
      ignoreNaming: moved,
      ...(currentPath === undefined ? {} : { currentPath }),
    });
  };
  if (!input.recovery) {
    if (saved.row.status !== "planned")
      throw conflict(applicationMessage("apiMessage.book_organization_already_started_inspect_27de60baa9"));
    await runtime.effectBroker.require("FILESYSTEM_DESTRUCTIVE", "books.organize");
    await db.transaction().execute(async (trx) => {
      await lockBookIsbnWrite(trx);
      await metadata(trx);
      const changed = await trx
        .updateTable("rename_operations")
        .set({ status: "executing", updated_at: nowIso() })
        .where("plan_id", "=", input.planId)
        .where("status", "=", "planned")
        .where("payload", "=", JSON.stringify(payload))
        .executeTakeFirst();
      if (Number(changed.numUpdatedRows) !== 1)
        throw conflict(applicationMessage("apiMessage.book_organization_execution_was_superseded_497c6e4dd5"));
      await metadata(trx);
    });
    const createsDirectory = !(await lstat(path.dirname(payload.plan.files[0]!.targetPath)).catch(
      () => null
    ));
    let interrupted = false;
    const executor = new ImportExecutor(db, {
      ...testOptions,
      signal: ctx.signal,
      anchorMoveParents: true,
      ...(createsDirectory ? { directoryContainment: payload.targetContainment } : {}),
      guardJournalWrite: async (trx) => {
        await lockBookIsbnWrite(trx);
        await metadata(trx);
      },
      authorizeWrite: async () => {
        if (interrupted) return null;
        await metadata(db);
        await runtime.effectBroker.require("FILESYSTEM_DESTRUCTIVE", "books.organize");
        const grant = await runtime.effectBroker.authorize("FILESYSTEM_WRITE", "books.organize");
        const verify = await sourceOrPlaced(db, runtime, payload, ctx.signal);
        await metadata(db);
        await verify();
        return grant.granted ? grant.capability : null;
      },
      verifyTarget: async (targetPath) => {
        try {
          if (interrupted) return false;
          await metadata(db);
          if (
            !importOperationsForPlan(payload.plan).some(
              (step) => (step.target_path ?? "") === targetPath
            )
          )
            throw conflict(applicationMessage("apiMessage.book_organization_step_target_changed_8a81d8bd26"));
          const verify = await sourceOrPlaced(db, runtime, payload, ctx.signal);
          await metadata(db);
          await verify();
          return (
            (await verifyTargetContainment(payload.source.containment)) &&
            (await verifyTargetContainment(payload.targetContainment))
          );
        } catch {
          interrupted = true;
          return false;
        }
      },
    });
    const result = await executor.execute(input.planId);
    if (result.status !== "completed") throw conflict(applicationMessage("apiMessage.book_organization_journal_requires_review_93658f1e29"));
  }
  const receipt = await readCompletedImportReceipt(db, payload.plan),
    file = payload.plan.files[0]!;
  if (
    await lstat(file.sourcePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    })
  )
    throw conflict(applicationMessage("apiMessage.original_book_organization_source_path_02d25a2275"));
  const target = await sourceContentSnapshot(file.targetPath);
  if (
    target.identity.deviceId !== receipt.deviceId ||
    target.identity.inode !== receipt.inode ||
    target.identity.sizeBytes !== receipt.sizeBytes ||
    target.identity.linkCount !== 1 ||
    target.sha256 !== receipt.sha256 ||
    target.sha256 !== payload.source.source.sha256
  )
    throw conflict(applicationMessage("apiMessage.book_organization_destination_no_longer_975aad02ce"));
  const identity = await statIdentity(file.targetPath);
  const objectCurrent = async () => {
    const object = await lstat(file.targetPath, { bigint: true });
    if (
      !object.isFile() ||
      String(object.dev) !== receipt.deviceId ||
      String(object.ino) !== receipt.inode ||
      Number(object.size) !== receipt.sizeBytes ||
      object.nlink !== 1n ||
      String(object.mtimeNs) !== target.mtimeNs ||
      String(object.ctimeNs) !== target.ctimeNs ||
      !(await verifyTargetContainment(payload.targetContainment))
    )
      throw conflict(applicationMessage("apiMessage.book_organization_target_changed_before_378eeac7e8"));
  };
  await db.transaction().execute(async (trx) => {
    await lockBookIsbnWrite(trx);
    await metadata(trx, true);
    await objectCurrent();
    await readCompletedImportReceipt(trx, payload.plan);
    const changed = await trx
      .updateTable("file_assets")
      .set({
        path: file.targetPath,
        mtime: identity.mtime,
        // This is an actual journaled relocation, never the unchanged preview path.
        // Cached document source receipts name the old path/ctime and must be analysed again.
        media_info: null,
        verified_at: nowIso(),
        updated_at: nowIso(),
      })
      .where("id", "=", input.fileAssetId)
      .where("path", "=", file.sourcePath)
      .where("device_id", "=", receipt.deviceId)
      .where("inode", "=", receipt.inode)
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1)
      throw conflict(applicationMessage("apiMessage.original_book_fileasset_changed_before_aa302b50e2"));
    await new OwnershipGraph(trx).ingestLibraryFile(input.fileAssetId, file.targetPath, identity);
    await new EventLog(trx).append("books.organization.completed", {
      resourceRef: `book-edition:${input.editionId}`,
      jobId: ctx.jobId,
      payload: { planId: input.planId, fileAssetId: input.fileAssetId, actorId: input.actorId },
    });
    const completed = await trx
      .updateTable("rename_operations")
      .set({ status: "completed", active_file_asset_id: null, updated_at: nowIso(), error: null })
      .where("plan_id", "=", input.planId)
      .where("status", "in", ["executing", "metadata_pending", "needs_review"])
      .where("payload", "=", JSON.stringify(payload))
      .executeTakeFirst();
    if (Number(completed.numUpdatedRows) !== 1)
      throw conflict(applicationMessage("apiMessage.book_organization_intent_changed_during_30c9c27648"));
    await metadata(trx, true, file.targetPath, true);
    await readCompletedImportReceipt(trx, payload.plan);
    await objectCurrent();
  });
  return { planId: input.planId, status: "completed" };
}

export function mapBookOrganizationError(error: unknown): never {
  if (error instanceof BookOrganizationConflict || error instanceof BookIsbnWriteError)
    throw conflict(error.message);
  if (
    error instanceof ImportJournalProofConflict ||
    error instanceof PlanningError ||
    error instanceof WorkbenchPathError
  )
    throw conflict(applicationMessage("apiMessage.original_book_file_library_or_44a86d817e"));
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  if (
    typeof code === "string" &&
    [
      "40001",
      "40P01",
      "55P03",
      "23505",
      "SQLITE_BUSY",
      "SQLITE_LOCKED",
      "SQLITE_CONSTRAINT_UNIQUE",
    ].includes(code)
  )
    throw conflict(applicationMessage("apiMessage.book_organization_could_not_retain_7538964757"));
  throw error;
}

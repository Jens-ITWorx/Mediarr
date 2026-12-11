import { z } from "zod";
import nodePath from "node:path";
import {
  isPostgresDb,
  nowIso,
  sql,
  type Db,
  type StagedDerivationPhase,
  type StagedDerivationArtifactHoldsTable,
} from "@mediarr/database";
import {
  completedImportReceiptFromJournal,
  readBoundedImportJournal,
  readCompletedImportReceipt,
  type ImportJournalProof,
} from "./import-journal-proof.js";
import { importOperationsForPlan } from "./executor.js";
import { partialPathFor } from "./fsops.js";
import { isCopiedMove, type ImportPlan } from "./plan.js";

const number = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const objectId = z.string().regex(/^\d{1,64}$/);
const text = z
  .string()
  .min(1)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const label = text.max(256);
const path = text.max(8192);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const identitySchema = z
  .object({
    deviceId: objectId,
    inode: objectId,
    type: z.literal("file"),
    sizeBytes: number,
    linkCount: z.literal(1),
  })
  .strict();
const receiptSchema = identitySchema.extend({ sha256: hash }).strict();
const ownerSchema = z
  .object({ jobId: label, owner: label, token: label, generation: number })
  .strict();
const sealedSchema = z
  .object({
    version: z.literal(1),
    receipt: receiptSchema,
    sourceSha256: hash,
    proof: z.record(z.string(), z.unknown()),
  })
  .strict();
export type SealedDerivationEvidence = z.infer<typeof sealedSchema>;
export type DerivationExecutionOwner = z.infer<typeof ownerSchema>;
export type DerivationReceipt = z.infer<typeof receiptSchema>;
export const stagedDerivationRetirementSchema = z
  .object({
    version: z.literal(1),
    actorUserId: z.string().uuid(),
    original: receiptSchema,
    artifact: z.object({ path, identity: identitySchema }).strict().nullable(),
  })
  .strict();
export type StagedDerivationRetirement = z.infer<typeof stagedDerivationRetirementSchema>;
const phases: StagedDerivationPhase[] = [
  "planned",
  "copying",
  "copied",
  "mutating",
  "sealed",
  "placing",
  "metadata_pending",
  "completed",
  "needs_review",
  "cancelled",
];

export class StagedDerivationConflict extends Error {
  constructor(message = "Staged derivation evidence changed; review before continuing") {
    super(message);
    this.name = "StagedDerivationConflict";
  }
}

function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new StagedDerivationConflict("Invalid staged derivation evidence");
  return result.data;
}
function json(value: unknown, limit = 64_000): string {
  const encoded = JSON.stringify(value);
  if (!encoded || Buffer.byteLength(encoded) > limit)
    throw new StagedDerivationConflict("Staged derivation evidence exceeds its bounded limit");
  return encoded;
}
function cellBytes(db: Db, column: string) {
  const cell = sql.ref(column);
  return isPostgresDb(db)
    ? sql`octet_length(coalesce(${cell}, ''))`
    : sql`length(cast(coalesce(${cell}, '') as blob))`;
}

export interface MaterializedDerivation {
  id: string;
  kind: string;
  resourceRef: string;
  requestKey: string;
  sourceFileAssetId: string;
  copyPlanId: string;
  copyPlan: ImportPlan;
  stagePath: string;
  targetPath: string;
  intent: unknown;
  bindings?: unknown;
}

type DerivationRow = Awaited<ReturnType<StagedDerivationJournal["read"]>>;

function canonicalJson(value: string | null): unknown {
  if (value === null || Buffer.byteLength(value) > 64_000) throw new StagedDerivationConflict();
  const result: unknown = JSON.parse(value);
  // Internal writers persist canonical JSON; reject duplicate keys and ambiguous encodings.
  if (JSON.stringify(result) !== value) throw new StagedDerivationConflict();
  return result;
}

function normalize(value: string) {
  const absolute = nodePath.resolve(value);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function retirementCopyPlan(row: DerivationRow, proof: StagedDerivationRetirement) {
  const intent = JSON.parse(row.intent) as { version?: unknown; copyPlan?: ImportPlan };
  const plan = intent.copyPlan,
    file = plan?.files[0];
  if (
    intent.version !== 1 ||
    !plan ||
    !file ||
    plan.id !== row.copy_plan_id ||
    plan.files.length !== 1 ||
    !plan.preserveSource ||
    !plan.captureTargetIdentity ||
    plan.collisions.length !== 0 ||
    file.strategy !== "copy" ||
    file.sourceType !== "file" ||
    file.targetPath !== row.stage_path ||
    file.sourceContentSha256 !== proof.original.sha256 ||
    file.sizeBytes !== proof.original.sizeBytes ||
    file.sourceDevice !== proof.original.deviceId ||
    file.sourceInode !== proof.original.inode ||
    (file.sourceLinkCount !== undefined && file.sourceLinkCount !== 1) ||
    [row.stage_path, row.target_path].some(
      (value) => normalize(value) === normalize(file.sourcePath)
    ) ||
    normalize(row.stage_path) === normalize(row.target_path)
  )
    throw new StagedDerivationConflict("Retirement does not preserve its reviewed original");
  return plan;
}

/** A never-started retirement's retained ledger only; no fresh file or cleanup authority.
 * All input rows, holds and journal cells must be bounded and coherently captured by the caller.
 */
export function retiredUnstartedDerivationFromJournal(
  row: DerivationRow,
  { journal, steps }: ImportJournalProof,
  holds: readonly StagedDerivationArtifactHoldsTable[]
) {
  try {
    parsed(label, row.id);
    parsed(number, row.revision);
    parsed(path, row.stage_path);
    parsed(path, row.target_path);
    const sourceFileAssetId = parsed(z.string().uuid(), row.source_file_asset_id);
    const proof = parsed(
      stagedDerivationRetirementSchema
        .extend({
          artifact: z.null(),
          retiredAt: z.string().max(40).datetime({ offset: true }),
          previousOwner: ownerSchema.nullable(),
        })
        .strict(),
      canonicalJson(row.retirement_evidence)
    );
    if (
      row.phase !== "cancelled" ||
      row.active_source_file_asset_id !== null ||
      row.derived_file_asset_id !== null ||
      row.execution_job_id !== null ||
      row.execution_owner !== null ||
      row.execution_token !== null ||
      row.execution_generation !== null ||
      row.created_identity !== null ||
      row.copy_receipt !== null ||
      row.sealed_evidence !== null ||
      row.placement_plan_id !== null ||
      row.placement_plan !== null ||
      row.placement_receipt !== null ||
      row.completed_at !== null ||
      row.error !== null ||
      row.updated_at !== proof.retiredAt ||
      !z.string().max(40).datetime({ offset: true }).safeParse(row.created_at).success
    )
      throw new StagedDerivationConflict();
    canonicalJson(row.intent);
    const plan = retirementCopyPlan(row, proof);
    if (
      plan.preserveSource !== true ||
      plan.captureTargetIdentity !== true ||
      !Array.isArray(plan.collisions)
    )
      throw new StagedDerivationConflict();
    const expected = importOperationsForPlan(plan);
    if (
      journal.id !== row.copy_plan_id ||
      journal.status !== "invalidated" ||
      journal.completed_at !== null ||
      journal.updated_at !== proof.retiredAt ||
      journal.plan !== JSON.stringify(plan) ||
      !Number.isSafeInteger(journal.op_count) ||
      journal.op_count !== steps.length ||
      steps.length < 1 ||
      steps.length > 64 ||
      steps.length !== expected.length
    )
      throw new StagedDerivationConflict();
    for (const [index, step] of steps.entries()) {
      const initial = expected[index]!;
      if (
        step.plan_id !== plan.id ||
        step.step_index !== initial.step_index ||
        step.kind !== initial.kind ||
        step.source_path !== initial.source_path ||
        step.target_path !== initial.target_path ||
        step.expected !== initial.expected ||
        step.state !== "pending" ||
        step.attempt !== 0 ||
        step.started_at !== null ||
        step.finished_at !== null ||
        step.error !== null
      )
        throw new StagedDerivationConflict();
    }
    const retainedPaths = {
      stage: row.stage_path,
      partial: partialPathFor(row.stage_path),
      target: row.target_path,
    };
    if (holds.length !== 3 || new Set(holds.map((hold) => hold.role)).size !== 3)
      throw new StagedDerivationConflict();
    for (const hold of holds) {
      const expectedPath = retainedPaths[hold.role];
      if (
        !expectedPath ||
        hold.derivation_id !== row.id ||
        hold.path !== expectedPath ||
        hold.normalized_path !== normalize(expectedPath) ||
        hold.device_id !== null ||
        hold.inode !== null
      )
        throw new StagedDerivationConflict();
    }
    return { sourceFileAssetId, original: proof.original, retiredAt: proof.retiredAt };
  } catch {
    throw new StagedDerivationConflict("Retired derivation lacks an untouched retained journal");
  }
}

function placedReceiptFromJournal(
  row: DerivationRow,
  plan: ImportPlan,
  proof: ImportJournalProof
): DerivationReceipt {
  const sealed = parsed(sealedSchema, JSON.parse(row.sealed_evidence ?? "null"));
  if (
    !plan ||
    !row.placement_plan_id ||
    plan.id !== row.placement_plan_id ||
    plan.files.length !== 1 ||
    plan.files[0]!.sourcePath !== row.stage_path ||
    plan.files[0]!.targetPath !== row.target_path ||
    plan.files[0]!.strategy !== "move" ||
    (plan.files[0]!.crossDevice || isCopiedMove(plan.files[0]!)) ||
    plan.files[0]!.sourceLinkCount !== 1 ||
    !plan.captureTargetIdentity ||
    plan.preserveSource
  )
    throw new StagedDerivationConflict("Placement proof cannot explain this derivation");
  const receipt = parsed(receiptSchema, completedImportReceiptFromJournal(plan, proof));
  const expected = sealed.receipt;
  if (
    receipt.deviceId !== expected.deviceId ||
    receipt.inode !== expected.inode ||
    receipt.sizeBytes !== expected.sizeBytes ||
    receipt.sha256 !== expected.sha256
  )
    throw new StagedDerivationConflict("Placement differs from the immutable sealed stage");
  return receipt;
}

/** Historical structure only, never current file/codec/ownership or effect authority.
 * Callers must obtain bounded, coherent rows and journals within their shared read budget.
 */
export function completedStagedDerivationFromJournals(
  row: DerivationRow,
  copyProof: ImportJournalProof,
  placementProof: ImportJournalProof
) {
  try {
    parsed(label, row.id);
    parsed(number, row.revision);
    parsed(path, row.stage_path);
    parsed(path, row.target_path);
    const sourceFileAssetId = parsed(z.string().uuid(), row.source_file_asset_id);
    const derivedFileAssetId = parsed(z.string().uuid(), row.derived_file_asset_id);
    if (
      row.phase !== "completed" ||
      sourceFileAssetId === derivedFileAssetId ||
      row.active_source_file_asset_id !== null ||
      row.execution_job_id !== null ||
      row.execution_owner !== null ||
      row.execution_token !== null ||
      row.execution_generation !== null ||
      row.retirement_evidence !== null ||
      row.error !== null ||
      ![row.created_at, row.updated_at, row.completed_at].every(
        (value) => z.string().max(40).datetime({ offset: true }).safeParse(value).success
      ) ||
      row.copy_plan_id === row.placement_plan_id ||
      row.stage_path === row.target_path
    )
      throw new StagedDerivationConflict("Derivation is not a quiescent completed lineage");
    const intent = canonicalJson(row.intent) as { version: number; copyPlan: ImportPlan };
    const copyPlan = intent.copyPlan;
    const file = copyPlan.files[0];
    if (
      intent.version !== 1 ||
      copyPlan.id !== row.copy_plan_id ||
      copyPlan.files.length !== 1 ||
      !file ||
      file.strategy !== "copy" ||
      file.sourceType !== "file" ||
      copyPlan.preserveSource !== true ||
      copyPlan.captureTargetIdentity !== true ||
      !Array.isArray(copyPlan.collisions) ||
      copyPlan.collisions.length ||
      file.targetPath !== row.stage_path ||
      file.sourcePath === row.stage_path ||
      file.sourcePath === row.target_path ||
      !hash.safeParse(file.sourceContentSha256).success
    )
      throw new StagedDerivationConflict("Copy proof cannot preserve this original");
    const created = parsed(
      identitySchema.extend({ sizeBytes: z.literal(0) }),
      canonicalJson(row.created_identity)
    );
    const copied = parsed(receiptSchema, canonicalJson(row.copy_receipt));
    for (const proof of [copyProof, placementProof]) {
      if (proof.steps.length < 1 || proof.steps.length > 64) throw new StagedDerivationConflict();
      for (const step of proof.steps) canonicalJson(step.expected);
    }
    const actualCopy = parsed(
      receiptSchema,
      completedImportReceiptFromJournal(copyPlan, copyProof)
    );
    const sealed = parsed(sealedSchema, canonicalJson(row.sealed_evidence));
    const placement = canonicalJson(row.placement_plan) as ImportPlan;
    const placed = placedReceiptFromJournal(row, placement, placementProof);
    const recordedPlaced = parsed(receiptSchema, canonicalJson(row.placement_receipt));
    for (const key of ["deviceId", "inode", "sizeBytes", "sha256"] as const) {
      if (copied[key] !== actualCopy[key] || placed[key] !== recordedPlaced[key])
        throw new StagedDerivationConflict("Retained receipts differ from their journals");
    }
    if (
      created.deviceId !== copied.deviceId ||
      created.inode !== copied.inode ||
      (created.deviceId === file.sourceDevice && created.inode === file.sourceInode) ||
      sealed.sourceSha256 !== copied.sha256 ||
      sealed.receipt.deviceId !== copied.deviceId ||
      sealed.receipt.inode !== copied.inode ||
      sealed.receipt.sizeBytes !== copied.sizeBytes ||
      placement.collisions.length ||
      !Array.isArray(placement.collisions) ||
      placement.captureTargetIdentity !== true ||
      placement.preserveSource !== false ||
      (placement.files[0]!.crossDevice !== false || isCopiedMove(placement.files[0]!)) ||
      placement.requiredBytes !== 0 ||
      placement.files[0]!.sourceType !== "file" ||
      placement.files[0]!.role !== "media"
    )
      throw new StagedDerivationConflict("Sealed lineage differs from its exclusive copy");
    return { sourceFileAssetId, derivedFileAssetId, copied, placed };
  } catch {
    throw new StagedDerivationConflict("Completed staged lineage lacks exact journal proof");
  }
}

/** Domain-neutral ownership ledger. File movement remains exclusively in ImportExecutor. */
export class StagedDerivationJournal {
  constructor(
    private readonly db: Db,
    private readonly options: {
      guardWrite: (transaction: Db, derivationId: string) => Promise<void>;
      withWrite?: <T>(transaction: Db, derivationId: string, work: () => Promise<T>) => Promise<T>;
    }
  ) {}

  private withWrite<T>(transaction: Db, id: string, work: () => Promise<T>): Promise<T> {
    return this.options.withWrite ? this.options.withWrite(transaction, id, work) : work();
  }

  /** Called only inside ImportExecutor.createPlan's materialization transaction. */
  async materialize(transaction: Db, input: MaterializedDerivation): Promise<void> {
    if (!transaction.isTransaction)
      throw new StagedDerivationConflict("Derivation intent requires atomic plan materialization");
    return this.withWrite(transaction, input.id, () =>
      this.materializeWithinWrite(transaction, input)
    );
  }

  private async materializeWithinWrite(
    transaction: Db,
    input: MaterializedDerivation
  ): Promise<void> {
    if (!transaction.isTransaction)
      throw new StagedDerivationConflict("Derivation intent requires atomic plan materialization");
    for (const value of [
      input.id,
      input.kind,
      input.resourceRef,
      input.requestKey,
      input.copyPlanId,
    ])
      parsed(label, value);
    parsed(z.string().uuid(), input.sourceFileAssetId);
    parsed(path, input.stagePath);
    parsed(path, input.targetPath);
    if (input.stagePath === input.targetPath) throw new StagedDerivationConflict();
    const plan = input.copyPlan;
    const file = plan.files[0];
    if (
      plan.id !== input.copyPlanId ||
      plan.files.length !== 1 ||
      !file ||
      file.strategy !== "copy" ||
      !file.sourceContentSha256 ||
      file.sourceType !== "file" ||
      file.targetPath !== input.stagePath ||
      !plan.preserveSource ||
      !plan.captureTargetIdentity ||
      plan.collisions.length !== 0
    )
      throw new StagedDerivationConflict(
        "Derivation requires a fresh full-digest original-preserving copy plan"
      );
    const materialized = await transaction
      .selectFrom("import_plans")
      .select(["plan", "status"])
      .where("id", "=", plan.id)
      .where(cellBytes(transaction, "plan"), "<=", 64_000)
      .executeTakeFirst();
    if (!materialized || materialized.status !== "planned" || materialized.plan !== json(plan))
      throw new StagedDerivationConflict("Derivation copy plan changed during materialization");
    const intent = json({
      version: 1,
      review: input.intent,
      copyPlan: plan,
      ...(input.bindings === undefined ? {} : { bindings: input.bindings }),
    });
    await this.options.guardWrite(transaction, input.id);
    const stamp = nowIso();
    await transaction
      .insertInto("staged_derivations")
      .values({
        id: input.id,
        kind: input.kind,
        resource_ref: input.resourceRef,
        request_key: input.requestKey,
        source_file_asset_id: input.sourceFileAssetId,
        active_source_file_asset_id: input.sourceFileAssetId,
        derived_file_asset_id: null,
        copy_plan_id: input.copyPlanId,
        placement_plan_id: null,
        stage_path: input.stagePath,
        target_path: input.targetPath,
        placement_plan: null,
        intent,
        phase: "planned",
        revision: 0,
        execution_job_id: null,
        execution_owner: null,
        execution_token: null,
        execution_generation: null,
        created_identity: null,
        copy_receipt: null,
        sealed_evidence: null,
        placement_receipt: null,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      })
      .execute();
  }

  async read(id: string, db = this.db) {
    parsed(label, id);
    let query = db
      .selectFrom("staged_derivations")
      .selectAll()
      .where("id", "=", id)
      .where("revision", ">=", 0)
      .where(sql<boolean>`revision <= cast(${Number.MAX_SAFE_INTEGER} as bigint)`)
      .where("phase", "in", phases);
    for (const column of [
      "id",
      "kind",
      "resource_ref",
      "request_key",
      "copy_plan_id",
      "placement_plan_id",
      "execution_job_id",
      "execution_owner",
      "execution_token",
    ])
      query = query.where(cellBytes(db, column), "<=", 256);
    for (const column of [
      "source_file_asset_id",
      "active_source_file_asset_id",
      "derived_file_asset_id",
    ])
      query = query.where(cellBytes(db, column), "<=", 36);
    for (const column of [
      "intent",
      "created_identity",
      "copy_receipt",
      "sealed_evidence",
      "placement_receipt",
      "placement_plan",
      "retirement_evidence",
      "error",
    ])
      query = query.where(cellBytes(db, column), "<=", 64_000);
    query = query.where(cellBytes(db, "stage_path"), "<=", 8192);
    query = query.where(cellBytes(db, "target_path"), "<=", 8192);
    for (const column of ["created_at", "updated_at", "completed_at"])
      query = query.where(cellBytes(db, column), "<=", 40);
    const row = await query.executeTakeFirst();
    if (!row) throw new StagedDerivationConflict("Invalid or unbounded staged derivation evidence");
    parsed(number, row.revision);
    if (row.execution_generation !== null) parsed(number, row.execution_generation);
    return row;
  }

  /** Guard supplies current operator/job fencing; this transition never writes or deletes files. */
  async retireUnplaced(
    id: string,
    revision: number,
    evidence: unknown,
    commit?: (
      transaction: Db,
      row: Awaited<ReturnType<StagedDerivationJournal["read"]>>
    ) => Promise<void>
  ) {
    parsed(number, revision);
    if (revision === Number.MAX_SAFE_INTEGER) throw new StagedDerivationConflict();
    const proof = parsed(stagedDerivationRetirementSchema, evidence);
    const retire = async (trx: Db) => {
      await this.options.guardWrite(trx, id);
      const row = await this.read(id, trx);
      if (
        row.revision !== revision ||
        !["planned", "copying", "copied", "mutating", "sealed", "needs_review"].includes(
          row.phase
        ) ||
        row.active_source_file_asset_id !== row.source_file_asset_id ||
        row.derived_file_asset_id !== null ||
        row.retirement_evidence !== null ||
        row.placement_plan_id !== null ||
        row.placement_plan !== null ||
        row.placement_receipt !== null
      )
        throw new StagedDerivationConflict("Only a current unplaced derivation can be retired");
      const plan = retirementCopyPlan(row, proof),
        file = plan.files[0]!;
      const source = await trx
        .selectFrom("file_assets")
        .select(["path", "device_id", "inode", "size_bytes", "link_count"])
        .where("id", "=", row.source_file_asset_id)
        .where(cellBytes(trx, "path"), "<=", 8192)
        .where(cellBytes(trx, "device_id"), "<=", 64)
        .where(cellBytes(trx, "inode"), "<=", 64)
        .executeTakeFirst();
      if (
        !source ||
        normalize(source.path) !== normalize(file.sourcePath) ||
        source.device_id !== proof.original.deviceId ||
        source.inode !== proof.original.inode ||
        Number(source.size_bytes) !== proof.original.sizeBytes ||
        source.link_count !== 1
      )
        throw new StagedDerivationConflict("Original inventory no longer matches retirement");
      const { journal, steps } = await readBoundedImportJournal(trx, row.copy_plan_id);
      const expected = importOperationsForPlan(plan);
      if (journal.plan !== JSON.stringify(plan) || expected.length !== steps.length)
        throw new StagedDerivationConflict(
          "Retirement copy journal differs from its immutable review"
        );
      for (const [index, step] of steps.entries()) {
        const original = expected[index]!;
        const value: unknown = JSON.parse(step.expected);
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new StagedDerivationConflict();
        const { targetReceipt, ...fields } = value as Record<string, unknown>;
        const reviewed = JSON.parse(original.expected) as Record<string, unknown>;
        if (
          step.step_index !== original.step_index ||
          step.kind !== original.kind ||
          step.source_path !== original.source_path ||
          step.target_path !== original.target_path ||
          Object.keys(fields).length !== Object.keys(reviewed).length ||
          Object.keys(reviewed).some((key) => reviewed[key] !== fields[key])
        )
          throw new StagedDerivationConflict("Retirement operations no longer match review");
        if (targetReceipt !== undefined) {
          const receipt = parsed(receiptSchema, targetReceipt);
          if (
            step.kind !== "place" ||
            receipt.sha256 !== proof.original.sha256 ||
            !proof.artifact ||
            receipt.deviceId !== proof.artifact.identity.deviceId ||
            receipt.inode !== proof.artifact.identity.inode ||
            receipt.sizeBytes !== file.sizeBytes
          )
            throw new StagedDerivationConflict("Retirement target receipt is inconsistent");
        }
      }
      if (proof.artifact === null) {
        if (
          row.created_identity !== null ||
          row.copy_receipt !== null ||
          row.sealed_evidence !== null ||
          !steps.every(
            (step) =>
              step.state === "pending" &&
              step.attempt === 0 &&
              step.started_at === null &&
              step.finished_at === null &&
              step.error === null
          )
        )
          throw new StagedDerivationConflict(
            "Absence cannot retire an already-started unknown copy"
          );
      } else {
        const created = parsed(
          identitySchema.extend({ sizeBytes: z.literal(0) }),
          JSON.parse(row.created_identity ?? "null")
        );
        if (
          ![row.stage_path, partialPathFor(row.stage_path)].includes(proof.artifact.path) ||
          created.deviceId !== proof.artifact.identity.deviceId ||
          created.inode !== proof.artifact.identity.inode ||
          (created.deviceId === proof.original.deviceId && created.inode === proof.original.inode)
        )
          throw new StagedDerivationConflict(
            "Retirement must retain its exclusively created object"
          );
        if (row.copy_receipt !== null) {
          const copied = parsed(receiptSchema, JSON.parse(row.copy_receipt));
          if (
            copied.deviceId !== created.deviceId ||
            copied.inode !== created.inode ||
            copied.sha256 !== proof.original.sha256 ||
            copied.sizeBytes !== proof.original.sizeBytes
          )
            throw new StagedDerivationConflict("Retirement copy receipt changed");
        }
        if (journal.status === "completed") await readCompletedImportReceipt(trx, plan);
      }
      const stamp = nowIso();
      const previousOwner =
        row.execution_token === null
          ? null
          : parsed(ownerSchema, {
              jobId: row.execution_job_id,
              owner: row.execution_owner,
              token: row.execution_token,
              generation: row.execution_generation,
            });
      const holds = [
        { role: "stage" as const, path: row.stage_path },
        { role: "partial" as const, path: partialPathFor(row.stage_path) },
        { role: "target" as const, path: row.target_path },
      ];
      // Reserve the old namespace even when empty, so an already-loaded legacy plan cannot reuse it.
      await trx
        .insertInto("staged_derivation_artifact_holds")
        .values(
          holds.map((hold) => ({
            derivation_id: id,
            ...hold,
            normalized_path: normalize(hold.path),
            device_id: hold.path === proof.artifact?.path ? proof.artifact.identity.deviceId : null,
            inode: hold.path === proof.artifact?.path ? proof.artifact.identity.inode : null,
          }))
        )
        .execute();
      if (journal.status !== "completed") {
        await trx
          .updateTable("import_plans")
          .set({
            status: "invalidated",
            updated_at: stamp,
            error: "Reviewed derivation retired; no filesystem replay permitted",
          })
          .where("id", "=", row.copy_plan_id)
          .where("status", "=", journal.status)
          .execute();
        await trx
          .updateTable("space_reservations")
          .set({ released_at: stamp })
          .where("plan_id", "=", row.copy_plan_id)
          .where("released_at", "is", null)
          .execute();
      }
      await commit?.(trx, row);
      await this.options.guardWrite(trx, id);
      const result = await trx
        .updateTable("staged_derivations")
        .set({
          phase: "cancelled",
          revision: revision + 1,
          active_source_file_asset_id: null,
          execution_job_id: null,
          execution_owner: null,
          execution_token: null,
          execution_generation: null,
          retirement_evidence: json({ ...proof, retiredAt: stamp, previousOwner }),
          updated_at: stamp,
          error: null,
        })
        .where("id", "=", id)
        .where("revision", "=", revision)
        .where("phase", "=", row.phase)
        .executeTakeFirst();
      if (result.numUpdatedRows !== 1n) throw new StagedDerivationConflict();
      return this.read(id, trx);
    };
    const admittedRetire = (trx: Db) => this.withWrite(trx, id, () => retire(trx));
    return this.db.isTransaction
      ? admittedRetire(this.db)
      : this.db.transaction().execute(admittedRetire);
  }

  async claimCopy(id: string, revision: number, owner: DerivationExecutionOwner) {
    parsed(ownerSchema, owner);
    return this.change(id, revision, "planned", null, async () => ({
      phase: "copying" as const,
      execution_job_id: owner.jobId,
      execution_owner: owner.owner,
      execution_token: owner.token,
      execution_generation: owner.generation,
    }));
  }

  async recordCreated(
    id: string,
    revision: number,
    owner: DerivationExecutionOwner,
    evidence: unknown
  ) {
    const identity = parsed(identitySchema.extend({ sizeBytes: z.literal(0) }), evidence);
    return this.change(id, revision, "copying", owner, async (row, trx) => {
      if (row.created_identity !== null)
        throw new StagedDerivationConflict("Stage already created");
      const source = await trx
        .selectFrom("file_assets")
        .select(["device_id", "inode"])
        .where("id", "=", row.source_file_asset_id)
        .where(cellBytes(trx, "device_id"), "<=", 64)
        .where(cellBytes(trx, "inode"), "<=", 64)
        .executeTakeFirst();
      if (
        !source ||
        !objectId.safeParse(source.device_id).success ||
        !objectId.safeParse(source.inode).success ||
        (source.device_id === identity.deviceId && source.inode === identity.inode)
      )
        throw new StagedDerivationConflict("Stage cannot alias an unknown or original object");
      return { created_identity: json(identity) };
    });
  }

  async recordCopied(
    id: string,
    revision: number,
    owner: DerivationExecutionOwner,
    evidence: unknown
  ) {
    const receipt = parsed(receiptSchema, evidence);
    return this.change(id, revision, "copying", owner, async (row, trx) => {
      const created = parsed(identitySchema, JSON.parse(row.created_identity ?? "null"));
      const intent = JSON.parse(row.intent) as { copyPlan: ImportPlan };
      const journalReceipt = parsed(
        receiptSchema,
        await readCompletedImportReceipt(trx, intent.copyPlan)
      );
      if (
        row.copy_receipt !== null ||
        created.deviceId !== receipt.deviceId ||
        created.inode !== receipt.inode ||
        journalReceipt.deviceId !== receipt.deviceId ||
        journalReceipt.inode !== receipt.inode ||
        journalReceipt.sizeBytes !== receipt.sizeBytes ||
        journalReceipt.sha256 !== receipt.sha256
      )
        throw new StagedDerivationConflict("Copied stage does not match exclusive creation");
      return { phase: "copied" as const, copy_receipt: json(receipt) };
    });
  }

  async beginMutation(id: string, revision: number, owner: DerivationExecutionOwner) {
    return this.change(id, revision, "copied", owner, async (row) => {
      parsed(receiptSchema, JSON.parse(row.copy_receipt ?? "null"));
      if (row.sealed_evidence !== null) throw new StagedDerivationConflict();
      return { phase: "mutating" as const };
    });
  }

  async retainForReview(
    id: string,
    revision: number,
    owner: DerivationExecutionOwner,
    reason: string
  ) {
    if (!reason.length || Buffer.byteLength(reason) > 64_000) throw new StagedDerivationConflict();
    return this.change(
      id,
      revision,
      ["copying", "copied", "mutating", "sealed", "placing", "metadata_pending"],
      owner,
      async () => ({ phase: "needs_review" as const, error: reason })
    );
  }

  async recordSealed(
    id: string,
    revision: number,
    owner: DerivationExecutionOwner,
    evidence: unknown
  ) {
    const sealed = parsed(sealedSchema, evidence);
    const encoded = json(sealed);
    return this.change(id, revision, "mutating", owner, async (row) => {
      const copied = parsed(receiptSchema, JSON.parse(row.copy_receipt ?? "null"));
      if (
        row.sealed_evidence !== null ||
        sealed.sourceSha256 !== copied.sha256 ||
        sealed.receipt.deviceId !== copied.deviceId ||
        sealed.receipt.inode !== copied.inode ||
        sealed.receipt.sizeBytes !== copied.sizeBytes
      )
        throw new StagedDerivationConflict(
          "Sealed artifact differs from the exclusively owned copy"
        );
      return { phase: "sealed" as const, sealed_evidence: encoded };
    });
  }

  async materializePlacement(
    transaction: Db,
    id: string,
    revision: number,
    owner: DerivationExecutionOwner,
    plan: ImportPlan
  ) {
    if (!transaction.isTransaction)
      throw new StagedDerivationConflict("Placement requires atomic materialization");
    return this.withWrite(transaction, id, () =>
      this.materializePlacementWithinWrite(transaction, id, revision, owner, plan)
    );
  }

  private async materializePlacementWithinWrite(
    transaction: Db,
    id: string,
    revision: number,
    owner: DerivationExecutionOwner,
    plan: ImportPlan
  ) {
    if (!transaction.isTransaction)
      throw new StagedDerivationConflict("Placement requires atomic materialization");
    parsed(ownerSchema, owner);
    await this.options.guardWrite(transaction, id);
    const row = await this.read(id, transaction);
    if (
      row.phase !== "sealed" ||
      row.revision !== revision ||
      row.execution_job_id !== owner.jobId ||
      row.execution_owner !== owner.owner ||
      row.execution_token !== owner.token ||
      row.execution_generation !== owner.generation ||
      row.placement_plan_id !== null
    )
      throw new StagedDerivationConflict();
    const sealed = parsed(sealedSchema, JSON.parse(row.sealed_evidence ?? "null"));
    const file = plan.files[0];
    if (
      plan.files.length !== 1 ||
      !file ||
      !plan.captureTargetIdentity ||
      plan.preserveSource ||
      plan.id === row.copy_plan_id ||
      plan.collisions.length ||
      plan.requiredBytes !== 0 ||
      file.strategy !== "move" ||
      (file.crossDevice || isCopiedMove(file)) ||
      file.role !== "media" ||
      file.sourceType !== "file" ||
      file.sourceLinkCount !== 1 ||
      file.sourcePath !== row.stage_path ||
      file.targetPath !== row.target_path ||
      file.sourceDevice !== sealed.receipt.deviceId ||
      file.targetDevice !== sealed.receipt.deviceId ||
      file.sourceInode !== sealed.receipt.inode ||
      file.sizeBytes !== sealed.receipt.sizeBytes ||
      file.sourceContentSha256 !== sealed.receipt.sha256
    )
      throw new StagedDerivationConflict("Placement may consume only its sealed owned stage");
    const encoded = json(plan);
    const stored = await transaction
      .selectFrom("import_plans")
      .select(["plan", "status"])
      .where("id", "=", plan.id)
      .where(cellBytes(transaction, "plan"), "<=", 64_000)
      .executeTakeFirst();
    if (!stored || stored.status !== "planned" || stored.plan !== encoded)
      throw new StagedDerivationConflict();
    const result = await transaction
      .updateTable("staged_derivations")
      .set({
        phase: "placing",
        placement_plan_id: plan.id,
        placement_plan: encoded,
        revision: revision + 1,
        updated_at: nowIso(),
      })
      .where("id", "=", id)
      .where("revision", "=", revision)
      .where("phase", "=", "sealed")
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n) throw new StagedDerivationConflict();
    return this.read(id, transaction);
  }

  async recordPlaced(id: string, revision: number, owner: DerivationExecutionOwner) {
    return this.change(id, revision, "placing", owner, async (row, trx) => {
      const receipt = await this.placedReceipt(trx, row);
      return { phase: "metadata_pending" as const, placement_receipt: json(receipt) };
    });
  }

  /** Fresh job guard owns recovery; no mutation or placement is replayed by this method. */
  async claimPlacedRecovery(id: string, revision: number, owner: DerivationExecutionOwner) {
    parsed(ownerSchema, owner);
    const before = await this.read(id);
    const previous =
      before.execution_token === null
        ? null
        : {
            jobId: before.execution_job_id!,
            owner: before.execution_owner!,
            token: before.execution_token,
            generation: before.execution_generation!,
          };
    return this.change(
      id,
      revision,
      ["placing", "metadata_pending", "needs_review"],
      previous,
      async (row, trx) => {
        const receipt = await this.placedReceipt(trx, row);
        return {
          phase: "metadata_pending" as const,
          placement_receipt: json(receipt),
          execution_job_id: owner.jobId,
          execution_owner: owner.owner,
          execution_token: owner.token,
          execution_generation: owner.generation,
          error: null,
        };
      }
    );
  }

  /** Domain metadata, distinct FileAsset lineage and claim release commit as one transaction. */
  async completeMetadata(
    id: string,
    revision: number,
    owner: DerivationExecutionOwner,
    commit: (
      transaction: Db,
      row: Awaited<ReturnType<StagedDerivationJournal["read"]>>
    ) => Promise<string>
  ) {
    return this.change(id, revision, "metadata_pending", owner, async (row, trx) => {
      const receipt = await this.placedReceipt(trx, row);
      if (row.placement_receipt !== json(receipt)) throw new StagedDerivationConflict();
      const assetId = parsed(z.string().uuid(), await commit(trx, row));
      const asset = await trx
        .selectFrom("file_assets")
        .select(["path", "size_bytes", "device_id", "inode", "link_count"])
        .where("id", "=", assetId)
        .where("path", "=", row.target_path)
        .where("size_bytes", "=", receipt.sizeBytes)
        .where("device_id", "=", receipt.deviceId)
        .where("inode", "=", receipt.inode)
        .where("link_count", "=", 1)
        .executeTakeFirst();
      if (!asset || assetId === row.source_file_asset_id)
        throw new StagedDerivationConflict(
          "Derived metadata must bind the exact distinct placed asset"
        );
      await this.options.guardWrite(trx, id);
      return {
        phase: "completed" as const,
        derived_file_asset_id: assetId,
        active_source_file_asset_id: null,
        execution_job_id: null,
        execution_owner: null,
        execution_token: null,
        execution_generation: null,
        completed_at: nowIso(),
        error: null,
      };
    });
  }

  private async placedReceipt(db: Db, row: Awaited<ReturnType<StagedDerivationJournal["read"]>>) {
    const plan = JSON.parse(row.placement_plan ?? "null") as ImportPlan;
    if (!plan || !row.placement_plan_id) throw new StagedDerivationConflict();
    return placedReceiptFromJournal(row, plan, await readBoundedImportJournal(db, plan.id, plan));
  }

  private async change(
    id: string,
    revision: number,
    from: StagedDerivationPhase | StagedDerivationPhase[],
    owner: DerivationExecutionOwner | null,
    edit: (
      row: Awaited<ReturnType<StagedDerivationJournal["read"]>>,
      transaction: Db
    ) => Promise<{
      phase?: StagedDerivationPhase;
      execution_job_id?: string | null;
      execution_owner?: string | null;
      execution_token?: string | null;
      execution_generation?: number | null;
      created_identity?: string;
      copy_receipt?: string;
      sealed_evidence?: string;
      placement_receipt?: string;
      derived_file_asset_id?: string;
      active_source_file_asset_id?: null;
      completed_at?: string;
      error?: string | null;
    }>
  ) {
    parsed(number, revision);
    if (revision === Number.MAX_SAFE_INTEGER) throw new StagedDerivationConflict();
    if (owner) parsed(ownerSchema, owner);
    return this.db.transaction().execute((trx) =>
      this.withWrite(trx, id, async () => {
        await this.options.guardWrite(trx, id);
        const row = await this.read(id, trx);
        const allowed = Array.isArray(from) ? from : [from];
        if (
          row.revision !== revision ||
          !allowed.includes(row.phase) ||
          (owner
            ? row.execution_job_id !== owner.jobId ||
              row.execution_owner !== owner.owner ||
              row.execution_token !== owner.token ||
              row.execution_generation !== owner.generation
            : row.execution_token !== null)
        )
          throw new StagedDerivationConflict();
        const patch = await edit(row, trx);
        const result = await trx
          .updateTable("staged_derivations")
          .set({ ...patch, revision: revision + 1, updated_at: nowIso() })
          .where("id", "=", id)
          .where("revision", "=", revision)
          .where("phase", "=", row.phase)
          .executeTakeFirst();
        if (result.numUpdatedRows !== 1n) throw new StagedDerivationConflict();
        return this.read(id, trx);
      })
    );
  }
}

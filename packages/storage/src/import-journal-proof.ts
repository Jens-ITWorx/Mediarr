import {
  isPostgresDb,
  sql,
  type Db,
  type FileOperationKind,
  type FileOperationState,
} from "@mediarr/database";
import { z } from "zod";
import { importOperationsForPlan, type TargetReceipt } from "./executor.js";
import { isCopiedMove, type ImportPlan } from "./plan.js";
import { parsePlacementIdentity } from "./placement-identity.js";

export class ImportJournalProofConflict extends Error {
  constructor(message = "Import journal is incomplete or exceeds its evidence limit") {
    super(message);
    this.name = "ImportJournalProofConflict";
  }
}

const evidenceBytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;

const completedTimestamp = z.string().max(40).datetime({ offset: true });

/** Shared bounded hydration for a single-file fulfillment, including every journal row. */
export async function readBoundedImportJournal(
  db: Db,
  planId: string,
  reviewedPlan?: ImportPlan,
  budget?: ReadinessBudget
) {
  return budget === undefined
    ? readImportJournal(db, planId, reviewedPlan, 64)
    : readBudgetedImportJournal(db, planId, reviewedPlan, 64, budget);
}

export interface ReadinessBudget {
  remainingBytes: number;
}
export type ImportJournalProof = Awaited<ReturnType<typeof readImportJournal>>;

export interface MultipartImportJournalOptions {
  targetCount: number;
  budget: ReadinessBudget;
}

const journalTextColumns = [
  "id",
  "status",
  "plan",
  "correlation_id",
  "created_at",
  "updated_at",
  "completed_at",
  "error",
];
const operationTextColumns = [
  "id",
  "plan_id",
  "kind",
  "source_path",
  "target_path",
  "expected",
  "state",
  "started_at",
  "finished_at",
  "error",
];
const textBytes = (db: Db, columns: readonly string[]) =>
  sql<number>`${sql.join(
    columns.map((column) => evidenceBytes(db, column)),
    sql` + `
  )}`;

/** Structural multipart evidence only. The caller must verify the exact plan and receipts. */
export async function readBoundedMultipartImportJournal(
  db: Db,
  planId: string,
  { targetCount, budget }: MultipartImportJournalOptions
) {
  if (!Number.isSafeInteger(targetCount) || targetCount < 1 || targetCount > 4099)
    throw new ImportJournalProofConflict();
  return readBudgetedImportJournal(db, planId, undefined, 6 * targetCount, budget, (proof) => {
    let plan: unknown;
    try {
      plan = JSON.parse(proof.journal.plan);
    } catch {
      throw new ImportJournalProofConflict();
    }
    if (
      !plan ||
      typeof plan !== "object" ||
      !("id" in plan) ||
      plan.id !== planId ||
      !("files" in plan) ||
      !Array.isArray(plan.files) ||
      plan.files.length !== targetCount
    )
      throw new ImportJournalProofConflict();
  });
}

async function readBudgetedImportJournal(
  db: Db,
  planId: string,
  reviewedPlan: ImportPlan | undefined,
  maxOperations: number,
  budget: ReadinessBudget,
  validateProof?: (proof: ImportJournalProof) => void
) {
  if (
    !budget ||
    !Number.isSafeInteger(budget.remainingBytes) ||
    budget.remainingBytes < 0 ||
    budget.remainingBytes > 1_048_576
  )
    throw new ImportJournalProofConflict();
  const remainingBytes = budget.remainingBytes;
  const journalEvidence = db
    .selectFrom("import_plans")
    .select(textBytes(db, journalTextColumns).as("bytes"))
    .where("id", "=", planId);
  const journal = await journalEvidence.select("op_count").executeTakeFirst();
  const operationEvidence = db
    .selectFrom("file_operations")
    .select(textBytes(db, operationTextColumns).as("bytes"))
    .where("plan_id", "=", planId)
    .orderBy("step_index")
    .limit(maxOperations + 1)
    .as("bounded_operations");
  const operationSummary = db.selectFrom(operationEvidence);
  const operations = await operationSummary
    .select([sql<number>`count(*)`.as("count"), sql<number>`coalesce(sum(bytes), 0)`.as("bytes")])
    .executeTakeFirstOrThrow();
  const count = Number(operations.count);
  const journalBytes = Number(journal?.bytes);
  const operationBytes = Number(operations.bytes);
  const bytes = journalBytes + operationBytes;
  if (
    !journal ||
    !Number.isSafeInteger(journal.op_count) ||
    journal.op_count === null ||
    journal.op_count < 1 ||
    journal.op_count > maxOperations ||
    count !== journal.op_count ||
    !Number.isSafeInteger(journalBytes) ||
    journalBytes < 0 ||
    !Number.isSafeInteger(operationBytes) ||
    operationBytes < 0 ||
    !Number.isSafeInteger(bytes) ||
    bytes > remainingBytes
  )
    throw new ImportJournalProofConflict();
  // Pin the preflight sizes across both hydration statements before returning any raw text.
  const admission = sql<boolean>`${journalEvidence} = ${journalBytes}
    and ${operationSummary.select(sql<number>`count(*)`.as("count"))} = ${count}
    and ${operationSummary.select(sql<number>`coalesce(sum(bytes), 0)`.as("bytes"))} = ${operationBytes}`;
  const proof = await readImportJournal(db, planId, reviewedPlan, maxOperations, admission);
  validateProof?.(proof);
  if (
    proof.steps.some((step, index) => step.step_index !== index) ||
    budget.remainingBytes !== remainingBytes
  )
    throw new ImportJournalProofConflict();
  budget.remainingBytes = remainingBytes - bytes;
  return proof;
}

async function readImportJournal(
  db: Db,
  planId: string,
  reviewedPlan: ImportPlan | undefined,
  maxOperations: number,
  admission?: ReturnType<typeof sql<boolean>>
) {
  let journalQuery = db
    .selectFrom("import_plans")
    .selectAll()
    .where("id", "=", planId)
    .where("op_count", ">=", 1)
    .where("op_count", "<=", maxOperations)
    .where(evidenceBytes(db, "plan"), "<=", 8_000_000)
    .where(evidenceBytes(db, "error"), "<=", 64_000)
    .where("status", "in", [
      "planned",
      "executing",
      "completed",
      "failed",
      "needs_review",
      "invalidated",
    ])
    .where(evidenceBytes(db, "id"), "<=", 256)
    .where(evidenceBytes(db, "correlation_id"), "<=", 256)
    .where(evidenceBytes(db, "created_at"), "<=", 40)
    .where(evidenceBytes(db, "updated_at"), "<=", 40)
    .where(evidenceBytes(db, "completed_at"), "<=", 40);
  if (admission) journalQuery = journalQuery.where(admission);
  if (reviewedPlan)
    journalQuery = journalQuery
      .where("plan", "=", JSON.stringify(reviewedPlan))
      .where("op_count", "=", importOperationsForPlan(reviewedPlan).length);
  const journal = await journalQuery.executeTakeFirst();
  if (
    !journal ||
    journal.op_count === null ||
    journal.op_count < 1 ||
    journal.op_count > maxOperations
  )
    throw new ImportJournalProofConflict();
  const withinLimit = sql<boolean>`${evidenceBytes(db, "expected")} <= 64000
    and ${evidenceBytes(db, "error")} <= 64000
    and ${evidenceBytes(db, "source_path")} <= 32768
    and ${evidenceBytes(db, "target_path")} <= 32768
    and ${evidenceBytes(db, "id")} <= 36
    and ${evidenceBytes(db, "plan_id")} <= 256
    and ${evidenceBytes(db, "started_at")} <= 40
    and ${evidenceBytes(db, "finished_at")} <= 40
    and kind in ('mkdir', 'hardlink', 'reflink', 'copy', 'place', 'verify', 'unlink', 'recycle')
    and state in ('pending', 'in_progress', 'done', 'failed', 'needs_review')
    and step_index >= 0 and step_index <= ${maxOperations - 1}
    and attempt >= 0 and attempt <= cast(${Number.MAX_SAFE_INTEGER} as bigint)`;
  const bounded = (column: string) =>
    sql<string | null>`case when ${withinLimit} then ${sql.ref(column)} else null end`;
  let operationsQuery = db
    .selectFrom("file_operations")
    .select([
      bounded("id").as("id"),
      bounded("plan_id").as("plan_id"),
      sql<number>`case when ${withinLimit} then step_index else -1 end`.as("step_index"),
      sql<FileOperationKind | null>`case when ${withinLimit} then kind else null end`.as("kind"),
      sql<FileOperationState | null>`case when ${withinLimit} then state else null end`.as("state"),
      sql<number>`case when ${withinLimit} then attempt else -1 end`.as("attempt"),
      bounded("started_at").as("started_at"),
      bounded("finished_at").as("finished_at"),
      sql<number>`case when ${withinLimit} then 1 else 0 end`.as("evidence_valid"),
      bounded("expected").as("expected"),
      bounded("error").as("error"),
      bounded("source_path").as("source_path"),
      bounded("target_path").as("target_path"),
    ])
    .where("plan_id", "=", planId)
    .orderBy("step_index")
    .limit(reviewedPlan ? journal.op_count + 1 : maxOperations + 1);
  if (admission) operationsQuery = operationsQuery.where(admission);
  const rows = await operationsQuery.execute();
  if (
    journal.op_count !== rows.length ||
    rows.some(
      (step) =>
        step.evidence_valid !== 1 ||
        step.expected === null ||
        step.id === null ||
        step.plan_id === null ||
        step.kind === null ||
        step.state === null
    )
  )
    throw new ImportJournalProofConflict();
  const steps = rows.map(({ evidence_valid: _withinLimit, ...step }) => ({
    ...step,
    id: step.id!,
    plan_id: step.plan_id!,
    kind: step.kind!,
    state: step.state!,
    expected: step.expected!,
  }));
  return { journal, steps };
}

/** Exact materialization plus one receipt; status alone never authorizes metadata recovery. */
export async function readCompletedImportReceipt(db: Db, plan: ImportPlan): Promise<TargetReceipt> {
  return completedImportReceiptFromJournal(plan, await readBoundedImportJournal(db, plan.id, plan));
}

/** Structural journal validation only; no current-file verification or filesystem effect authority. */
export function completedImportReceiptFromJournal(plan: ImportPlan, proof: ImportJournalProof): TargetReceipt {
  if (plan.files.length !== 1)
    throw new ImportJournalProofConflict("Completed import no longer binds its reviewed plan");
  return completedImportReceiptsFromJournal(plan, proof).get(plan.files[0]!.targetPath)!;
}

/** Exact original multipart materialization; every final target needs its own content receipt. */
export function completedImportReceiptsFromJournal(
  plan: ImportPlan,
  { journal, steps }: ImportJournalProof
): Map<string, TargetReceipt> {
  if (
    journal.id !== plan.id ||
    !Number.isSafeInteger(journal.op_count) ||
    journal.op_count === null ||
    journal.op_count < 1 ||
    journal.op_count > 6 * plan.files.length ||
    journal.op_count !== steps.length ||
    journal.status !== "completed" ||
    !completedTimestamp.safeParse(journal.completed_at).success ||
    journal.plan !== JSON.stringify(plan) ||
    plan.files.length < 1 || plan.files.length > 4099 ||
    !plan.captureTargetIdentity ||
    plan.files.some(file => !file.sourceContentSha256)
  )
    throw new ImportJournalProofConflict("Completed import no longer binds its reviewed plan");
  if (plan.files.some(file => file.crossDevice !== (file.sourceDevice !== file.targetDevice) ||
      (file.moveMode !== undefined && (file.moveMode !== "copy-verify-retire" || file.strategy !== "move"))))
    throw new ImportJournalProofConflict("Completed import receipt has inconsistent physical-device or move-mode evidence");
  const expected = importOperationsForPlan(plan);
  if (expected.length !== steps.length) throw new ImportJournalProofConflict();
  const receipts = new Map<string, TargetReceipt>();
  const fileForStep = plan.files.flatMap(file => importOperationsForPlan({ ...plan, files: [file] }).map(() => file));
  for (const [index, step] of steps.entries()) {
    const original = expected[index]!;
    const file = fileForStep[index]!;
    if (
      step.plan_id !== plan.id ||
      step.state !== "done" ||
      !Number.isSafeInteger(step.attempt) ||
      step.attempt < 1 ||
      !completedTimestamp.safeParse(step.started_at).success ||
      !completedTimestamp.safeParse(step.finished_at).success ||
      step.step_index !== original.step_index ||
      step.kind !== original.kind ||
      step.source_path !== original.source_path ||
      step.target_path !== original.target_path
    )
      throw new ImportJournalProofConflict("Completed import operations differ from review");
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(step.expected) as Record<string, unknown>;
    } catch {
      throw new ImportJournalProofConflict();
    }
    if (!data || Array.isArray(data) || typeof data !== "object")
      throw new ImportJournalProofConflict();
    const { targetReceipt, placementIdentity, ...source } = data;
    const placement = placementIdentity === undefined ? null : parsePlacementIdentity(placementIdentity);
    if (placementIdentity !== undefined && (!placement || !["hardlink", "reflink", "place"].includes(step.kind) ||
        step.target_path !== file.targetPath || placement.sizeBytes !== file.sizeBytes || placement.deviceId !== file.targetDevice))
      throw new ImportJournalProofConflict("Completed import has an invalid placement metadata receipt");
    const expectedSource = JSON.parse(original.expected) as Record<string, unknown>;
    if (
      Object.keys(source).length !== Object.keys(expectedSource).length ||
      Object.keys(expectedSource).some((key) => source[key] !== expectedSource[key])
    )
      throw new ImportJournalProofConflict("Completed import source evidence differs from review");
    if (targetReceipt !== undefined) {
      const value = targetReceipt as Partial<TargetReceipt> & { linkCount?: number };

      const retainsSourceIdentity =
        file.strategy === "hardlink" || (file.strategy === "move" && !isCopiedMove(file));
      const matchesSourceIdentity =
        value?.deviceId === file.sourceDevice && value?.inode === file.sourceInode;
      if (
        receipts.has(file.targetPath) ||
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value)
          .filter((key) => key !== "linkCount")
          .sort()
          .join(",") !== "deviceId,inode,sha256,sizeBytes,type" ||
        (value.linkCount !== undefined &&
          (!Number.isSafeInteger(value.linkCount) || value.linkCount < 1)) ||
        !["hardlink", "reflink", "place"].includes(step.kind) ||
        step.target_path !== file.targetPath ||
        value.type !== "file" ||
        typeof value.deviceId !== "string" ||
        !/^\d{1,64}$/.test(value.deviceId) ||
        typeof value.inode !== "string" ||
        !/^\d{1,64}$/.test(value.inode) ||
        value.sizeBytes !== file.sizeBytes ||
        value.sha256 !== file.sourceContentSha256 ||
        value.deviceId !== file.targetDevice ||
        matchesSourceIdentity !== retainsSourceIdentity
      )
        throw new ImportJournalProofConflict("Completed import has an invalid target receipt");
      const receipt = value as TargetReceipt;
      receipts.set(file.targetPath, receipt);
      if (placement && (placement.deviceId !== receipt.deviceId || placement.inode !== receipt.inode || placement.sizeBytes !== receipt.sizeBytes))
        throw new ImportJournalProofConflict("Placement metadata differs from the exact content receipt");
    }
  }
  if (receipts.size !== plan.files.length)
    throw new ImportJournalProofConflict("Completed import lacks an exact target receipt");
  return receipts;
}

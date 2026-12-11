import path from "node:path";
import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import {
  importOperationsForPlan,
  isCopiedMove,
  isWithin,
  completedImportReceiptFromJournal,
  readBoundedImportJournal,
  readBoundedMultipartImportJournal,
  type ImportPlan,
  type TargetReceipt,
} from "@mediarr/storage";
import { boundedCell, cellBytes, generationDigest } from "./generation-authority.js";
import {
  hasRecordedGeneratedRetirement,
  type GeneratedAudiobookPayload,
} from "./generated-fulfillment.js";

export interface RetiredImportEvidence {
  planId: string;
  representationId: string;
  payload: Record<string, unknown>;
}
export interface CompletedGeneratedEvidence {
  planId: string;
  representationId: string;
  payload: GeneratedAudiobookPayload;
}
export interface ReadinessBudget {
  remainingBytes: number;
}
const conflict = () => new Error("Retired original import evidence is unavailable");
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).sort().join(",") === [...keys].sort().join(",");
const text = (v: unknown, max: number): v is string =>
  typeof v === "string" &&
  !!v &&
  Buffer.byteLength(v) <= max &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(v);
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const timestamp = (v: unknown) =>
  typeof v === "string" &&
  v.length <= 40 &&
  Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString() === v;
const finite = (v: unknown) =>
  v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);

function originalPaths(payload: Record<string, unknown>, editionId: string): string[] {
  const keys = [
    "version",
    "binding",
    "libraryRoot",
    "targets",
    "parts",
    "chapters",
    "kind",
    "container",
    "quality",
    "isDefault",
    "totalDurationSeconds",
  ];
  if (Object.hasOwn(payload, "bindingVersion")) keys.push("bindingVersion");
  if (
    !exact(payload, keys) ||
    payload.version !== 1 ||
    (Object.hasOwn(payload, "bindingVersion") && payload.bindingVersion !== 2) ||
    !text(payload.binding, 262144) ||
    !text(payload.libraryRoot, 8192) ||
    !path.isAbsolute(payload.libraryRoot) ||
    !Array.isArray(payload.parts) ||
    !payload.parts.length ||
    payload.parts.length > 4096 ||
    !Array.isArray(payload.targets) ||
    !payload.targets.length ||
    payload.targets.length > 4099 ||
    !Array.isArray(payload.chapters) ||
    payload.chapters.length > 4096 ||
    !["multi-file", "single-file"].includes(payload.kind as string) ||
    !text(payload.container, 1000) ||
    !(payload.quality === null || text(payload.quality, 1000)) ||
    typeof payload.isDefault !== "boolean" ||
    !finite(payload.totalDurationSeconds)
  )
    throw conflict();
  const binding: unknown = JSON.parse(payload.binding);
  if (!object(binding) || !object(binding.edition) || binding.edition.identity_id !== editionId)
    throw conflict();
  const positions = new Set<string>();
  const paths = payload.parts.map((part: unknown) => {
    if (
      !object(part) ||
      !exact(part, ["target", "disc", "part", "title", "durationSeconds"]) ||
      !text(part.target, 8192) ||
      !path.isAbsolute(part.target) ||
      !isWithin(payload.libraryRoot as string, part.target) ||
      !Number.isSafeInteger(part.disc) ||
      (part.disc as number) < 1 ||
      !Number.isSafeInteger(part.part) ||
      (part.part as number) < 1 ||
      !(part.title === null || text(part.title, 8192)) ||
      !finite(part.durationSeconds)
    )
      throw conflict();
    const position = `${part.disc}:${part.part}`;
    if (positions.has(position)) throw conflict();
    positions.add(position);
    return path.resolve(part.target);
  });
  if (
    new Set(paths).size !== paths.length ||
    (payload.kind === "single-file" && paths.length !== 1)
  )
    throw conflict();
  const targets = payload.targets.map((target: unknown) => {
    if (
      !object(target) ||
      !exact(target, [
        "rootPath",
        "rootRealPath",
        "rootDeviceId",
        "rootInode",
        "relativePath",
        "targetPath",
      ]) ||
      ![target.rootPath, target.rootRealPath, target.relativePath, target.targetPath].every((v) =>
        text(v, 8192)
      ) ||
      ![target.rootDeviceId, target.rootInode].every(
        (v) => typeof v === "string" && /^\d{1,64}$/.test(v)
      ) ||
      !path.isAbsolute(target.rootPath as string) ||
      !path.isAbsolute(target.rootRealPath as string) ||
      !path.isAbsolute(target.targetPath as string) ||
      !isWithin(target.rootPath as string, payload.libraryRoot as string) ||
      !isWithin(payload.libraryRoot as string, target.targetPath as string) ||
      (target.relativePath as string)
        .split("/")
        .some((v) => !v || v === "." || v === ".." || v.includes("\\")) ||
      path.resolve(target.rootRealPath as string, ...(target.relativePath as string).split("/")) !==
        path.resolve(target.targetPath as string)
    )
      throw conflict();
    return path.resolve(target.targetPath as string);
  });
  if (new Set(targets).size !== targets.length || paths.some((p) => !targets.includes(p)))
    throw conflict();
  return paths;
}

/** Charge raw SQL evidence BEFORE shared bounded hydration or JSON parsing. */
async function journal(db: Db, planId: string, budget: ReadinessBudget, targetCount?: number) {
  let proof: Awaited<ReturnType<typeof readBoundedImportJournal>>;
  if (targetCount !== undefined) {
    proof = await readBoundedMultipartImportJournal(db, planId, { targetCount, budget });
  } else {
    proof = await readBoundedImportJournal(db, planId, undefined, budget);
  }
  const plan: unknown = JSON.parse(proof.journal.plan);
  if (
    !object(plan) ||
    plan.id !== planId ||
    plan.captureTargetIdentity !== true ||
    !Array.isArray(plan.files) ||
    !plan.files.length ||
    (targetCount === undefined ? plan.files.length > 64 : plan.files.length !== targetCount) ||
    proof.journal.status !== "completed" ||
    !timestamp(proof.journal.completed_at)
  )
    throw conflict();
  for (const f of plan.files) {
    if (
      !object(f) ||
      !text(f.sourcePath, 8192) ||
      !path.isAbsolute(f.sourcePath) ||
      !text(f.targetPath, 8192) ||
      !path.isAbsolute(f.targetPath) ||
      !Number.isSafeInteger(f.sizeBytes) ||
      (f.sizeBytes as number) < 0 ||
      ![f.sourceDevice, f.sourceInode, f.targetDevice].every(
        (v) => typeof v === "string" && /^\d{1,64}$/.test(v)
      ) ||
      f.sourceType !== "file" ||
      !hash(f.sourceContentSha256) ||
      !text(f.sourceQuickHash, 128) ||
      !["copy", "move", "hardlink", "reflink"].includes(f.strategy as string) ||
      typeof f.crossDevice !== "boolean" ||
      f.crossDevice !== (f.sourceDevice !== f.targetDevice) ||
      (f.moveMode !== undefined && (f.moveMode !== "copy-verify-retire" || f.strategy !== "move"))
    )
      throw conflict();
  }
  return { ...proof, plan: plan as unknown as ImportPlan };
}

async function originalReceipts(db: Db, original: RetiredImportEvidence, budget: ReadinessBudget) {
  const proof = await journal(
    db,
    original.planId,
    budget,
    (original.payload.targets as unknown[]).length
  );
  const expected = importOperationsForPlan(proof.plan);
  if (expected.length !== proof.steps.length) throw conflict();
  const receipts = new Map<string, TargetReceipt>();
  const plannedFiles = new Map(
    proof.plan.files.map((file) => [path.resolve(file.targetPath), file])
  );
  if (plannedFiles.size !== proof.plan.files.length) throw conflict();
  for (const [index, step] of proof.steps.entries()) {
    const planned = expected[index]!;
    if (
      step.state !== "done" ||
      !Number.isSafeInteger(step.attempt) ||
      step.attempt < 1 ||
      !timestamp(step.started_at) ||
      !timestamp(step.finished_at) ||
      step.plan_id !== original.planId ||
      step.step_index !== index ||
      step.kind !== planned.kind ||
      step.source_path !== planned.source_path ||
      step.target_path !== planned.target_path
    )
      throw conflict();
    const data: unknown = JSON.parse(step.expected);
    if (!object(data)) throw conflict();
    const { targetReceipt, ...source } = data;
    const reviewed = JSON.parse(planned.expected) as Record<string, unknown>;
    if (
      !exact(source, Object.keys(reviewed)) ||
      Object.keys(reviewed).some((k) => source[k] !== reviewed[k])
    )
      throw conflict();
    if (targetReceipt === undefined) continue;
    const file = step.target_path ? plannedFiles.get(path.resolve(step.target_path)) : undefined;
    if (
      !file ||
      !object(targetReceipt) ||
      !exact(targetReceipt, [
        "deviceId",
        "inode",
        "sizeBytes",
        "type",
        "sha256",
        ...(Object.hasOwn(targetReceipt, "linkCount") ? ["linkCount"] : []),
      ]) ||
      !["hardlink", "reflink", "place"].includes(step.kind) ||
      targetReceipt.type !== "file" ||
      targetReceipt.sizeBytes !== file.sizeBytes ||
      targetReceipt.sha256 !== file.sourceContentSha256 ||
      ![targetReceipt.deviceId, targetReceipt.inode].every(
        (v) => typeof v === "string" && /^\d{1,64}$/.test(v)
      ) ||
      targetReceipt.deviceId !== file.targetDevice ||
      (Object.hasOwn(targetReceipt, "linkCount") &&
        (!Number.isSafeInteger(targetReceipt.linkCount) ||
          (targetReceipt.linkCount as number) < 1)) ||
      (targetReceipt.deviceId === file.sourceDevice && targetReceipt.inode === file.sourceInode) !==
        (file.strategy === "hardlink" || (file.strategy === "move" && !isCopiedMove(file))) ||
      receipts.has(path.resolve(file.targetPath))
    )
      throw conflict();
    receipts.set(path.resolve(file.targetPath), targetReceipt as unknown as TargetReceipt);
  }
  const targets = (original.payload.targets as { targetPath: string }[]).map((t) =>
    path.resolve(t.targetPath)
  );
  if (
    receipts.size !== proof.plan.files.length ||
    receipts.size !== targets.length ||
    targets.some((t) => !receipts.has(t))
  )
    throw conflict();
  return {
    receipts,
    revision: generationDigest({ journal: proof.journal, steps: proof.steps }),
  };
}

/** Validate an original import using its complete bounded journal, without probing storage. */
export async function readOriginalAudiobookImportEvidence(
  db: Db,
  editionId: string,
  original: RetiredImportEvidence,
  budget: ReadinessBudget
): Promise<{ receipts: Map<string, TargetReceipt>; revision: string }> {
  originalPaths(original.payload, editionId);
  return originalReceipts(db, original, budget);
}

/** Validate a generated import and its retained representation against one bounded journal. */
export async function readGeneratedAudiobookImportEvidence(
  db: Db,
  editionId: string,
  candidate: CompletedGeneratedEvidence,
  budget: ReadinessBudget
): Promise<{ receipt: TargetReceipt; revision: string }> {
  const payload = candidate.payload;
  const binding: unknown = JSON.parse(payload.binding);
  if (!object(binding) || !object(binding.edition) || binding.edition.identity_id !== editionId)
    throw conflict();
  const proof = await journal(db, candidate.planId, budget);
  if (
    generationDigest(proof.plan) !== payload.generation.planDigest ||
    proof.plan.files.length !== 1 ||
    proof.plan.files[0]!.targetPath !== payload.parts[0]!.target ||
    proof.plan.files[0]!.sourceContentSha256 !== payload.generation.provenance.outputChecksum
  )
    throw conflict();
  const receipt = completedImportReceiptFromJournal(proof.plan, proof);
  const rep = await db
    .selectFrom("audiobook_representations")
    .select("id")
    .where("id", "=", candidate.representationId)
    .where("edition_identity_id", "=", editionId)
    .where("source", "=", "generated")
    .where("kind", "=", "single-file")
    .where("status", "=", "filled")
    .where("part_count", "=", 1)
    .where("provenance", "=", JSON.stringify(payload.generation.provenance))
    .where("container", "=", payload.container)
    .where("quality", payload.quality === null ? "is" : "=", payload.quality)
    .where(
      "total_duration_seconds",
      payload.totalDurationSeconds === null ? "is" : "=",
      payload.totalDurationSeconds
    )
    .executeTakeFirst();
  const parts = await db
    .selectFrom("audiobook_parts as p")
    .leftJoin("file_assets as a", "a.id", "p.file_asset_id")
    .select([
      boundedCell(db, "a.path", 8192).as("path"),
      boundedCell(db, "a.device_id", 64).as("device"),
      boundedCell(db, "a.inode", 64).as("inode"),
      "a.size_bytes",
      "p.part_number",
      "p.disc_number",
      "p.status",
    ])
    .where("p.representation_id", "=", candidate.representationId)
    .limit(2)
    .execute();
  const part = parts[0];
  if (
    !rep ||
    parts.length !== 1 ||
    !part ||
    part.path !== payload.parts[0]!.target ||
    part.device !== receipt.deviceId ||
    part.inode !== receipt.inode ||
    part.size_bytes !== receipt.sizeBytes ||
    part.part_number !== 1 ||
    part.disc_number !== 1 ||
    part.status !== "present"
  )
    throw conflict();
  return {
    receipt,
    revision: generationDigest({ journal: proof.journal, steps: proof.steps }),
  };
}

export async function assertRetiredOriginalImports(
  db: Db,
  editionId: string,
  originals: RetiredImportEvidence[],
  generated: CompletedGeneratedEvidence[],
  budget: ReadinessBudget
): Promise<void> {
  for (const original of originals) {
    const paths = originalPaths(original.payload, editionId);
    const candidates = generated.filter(
      (g) => g.payload.generation.sourceRepresentationId === original.representationId
    );
    if (candidates.length !== 1) throw conflict();
    const candidate = candidates[0]!,
      payload = candidate.payload;
    if (
      payload.generation.sourcePolicy !== "recycle" ||
      path.resolve(payload.libraryRoot) !== path.resolve(original.payload.libraryRoot as string) ||
      payload.generation.sources.length !== paths.length ||
      payload.generation.sources.some((s) => !paths.includes(path.resolve(s.path)))
    )
      throw conflict();
    const originalProof = await readOriginalAudiobookImportEvidence(
      db,
      editionId,
      original,
      budget
    );
    for (const source of payload.generation.sources) {
      const receipt = originalProof.receipts.get(path.resolve(source.path)),
        expected = source.reviewed.expectedSource;
      if (
        !receipt ||
        receipt.deviceId !== expected.deviceId ||
        receipt.inode !== expected.inode ||
        receipt.sizeBytes !== expected.sizeBytes ||
        receipt.sha256 !== source.reviewed.sha256 ||
        expected.linkCount !== 1
      )
        throw conflict();
    }
    await readGeneratedAudiobookImportEvidence(db, editionId, candidate, budget);
    const ids = payload.generation.sources.map((s) => s.reviewed.intentId!);
    const evidenceSize = async (table: "recycle_intents" | "recycle_items", columns: string[]) =>
      db
        .selectFrom(table)
        .select(
          sql<number>`coalesce(sum(${sql.join(
            columns.map((c) => cellBytes(db, c)),
            sql` + `
          )}), 0)`.as("bytes")
        )
        .where("id", "in", ids)
        .executeTakeFirstOrThrow();
    const size =
      Number(
        (
          await evidenceSize("recycle_intents", [
            "original_path",
            "recycle_path",
            "expected",
            "sha256",
            "state",
            "reason",
          ])
        ).bytes
      ) +
      Number(
        (
          await evidenceSize("recycle_items", [
            "original_path",
            "recycle_path",
            "reason",
            "restored_at",
            "purged_at",
          ])
        ).bytes
      );
    if (!Number.isSafeInteger(size) || size > budget.remainingBytes) throw conflict();
    budget.remainingBytes -= size;
    if (!(await hasRecordedGeneratedRetirement(db, payload, editionId))) throw conflict();
  }
}

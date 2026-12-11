import { isDeepStrictEqual } from "node:util";
import { isCopiedMove, importOperationsForPlan, type ImportPlan } from "@mediarr/storage";
import type { MusicFulfillmentPayload } from "./fulfillment.js";
import { MusicFulfillmentConflict, type readMusicImportJournal } from "./journal.js";

type Journal = Awaited<ReturnType<typeof readMusicImportJournal>>;
type RecordValue = Record<string, unknown>;

function requireProof(condition: unknown): asserts condition {
  if (!condition)
    throw new MusicFulfillmentConflict(
      "Music import plan is not an unchanged, wholly unstarted journal"
    );
}

function record(value: unknown): asserts value is RecordValue {
  requireProof(value !== null && typeof value === "object" && !Array.isArray(value));
}

function shape(value: RecordValue, required: string[], optional: string[] = []): void {
  requireProof(
    required.every((key) => Object.hasOwn(value, key)) &&
      Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}

const boundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  Buffer.byteLength(value, "utf8") <= max &&
  !value.includes("\0");
const bytes = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identity = (value: unknown): value is string =>
  typeof value === "string" && /^(0|[1-9][0-9]{0,127})$/.test(value);

function parsePlan(raw: string, planId: string, payload: MusicFulfillmentPayload): ImportPlan {
  requireProof(boundedText(raw, 8_000_000));
  const plan: unknown = JSON.parse(raw);
  record(plan);
  shape(plan, [
    "id",
    "correlationId",
    "captureTargetIdentity",
    "files",
    "collisions",
    "requiredBytes",
    "targetVolumeRoot",
    "volumeReservations",
    "minFreeBytes",
    "preserveSource",
    "permissions",
    "warnings",
  ]);
  requireProof(
    plan.id === planId &&
      boundedText(plan.id, 256) &&
      boundedText(plan.correlationId, 256) &&
      plan.captureTargetIdentity === true &&
      Array.isArray(plan.files) &&
      plan.files.length === 1 &&
      Array.isArray(plan.collisions) &&
      plan.collisions.length === 0 &&
      bytes(plan.requiredBytes) &&
      bytes(plan.minFreeBytes) &&
      typeof plan.preserveSource === "boolean" &&
      boundedText(plan.targetVolumeRoot, 32768)
  );
  const file: unknown = plan.files[0];
  record(file);
  shape(
    file,
    [
      "sourcePath",
      "targetPath",
      "sizeBytes",
      "sourceQuickHash",
      "sourceDevice",
      "sourceInode",
      "sourceType",
      "sourceContentSha256",
      "targetDevice",
      "strategy",
      "crossDevice",
      "role",
    ],
    ["sourceLinkCount", "moveMode"]
  );
  requireProof(
    boundedText(file.sourcePath, 32768) &&
      boundedText(file.targetPath, 32768) &&
      file.sourcePath === payload.source &&
      file.targetPath === payload.fulfillment.file &&
      file.sourcePath !== file.targetPath &&
      file.role === "media" &&
      file.sourceType === "file" &&
      bytes(file.sizeBytes) &&
      digest(file.sourceQuickHash) &&
      digest(file.sourceContentSha256) &&
      identity(file.sourceDevice) &&
      identity(file.sourceInode) &&
      identity(file.targetDevice) &&
      typeof file.crossDevice === "boolean" &&
      file.crossDevice === (file.sourceDevice !== file.targetDevice) &&
      ["hardlink", "reflink", "copy", "move"].includes(file.strategy as string)
  );
  if (Object.hasOwn(file, "sourceLinkCount"))
    requireProof(bytes(file.sourceLinkCount) && file.sourceLinkCount > 0);
  requireProof(!(["hardlink", "reflink"].includes(file.strategy as string) && file.crossDevice));
  requireProof(!(file.strategy === "move" && plan.preserveSource));
  requireProof(file.moveMode === undefined || (file.moveMode === "copy-verify-retire" && file.strategy === "move"));
  const copiedMove = isCopiedMove({ strategy: file.strategy === "move" ? "move" : "copy", crossDevice: file.crossDevice,
    moveMode: file.moveMode === "copy-verify-retire" ? "copy-verify-retire" : undefined });
  const requiredBytes =
    file.strategy === "copy" || copiedMove ? file.sizeBytes : 0;
  requireProof(plan.requiredBytes === requiredBytes);
  requireProof(
    Array.isArray(plan.volumeReservations) &&
      plan.volumeReservations.length ===
        (file.strategy === "copy" || copiedMove ? 1 : 0)
  );
  for (const volume of plan.volumeReservations) {
    record(volume);
    shape(volume, ["deviceId", "volumeRoot", "bytes"]);
    requireProof(
      volume.deviceId === file.targetDevice &&
        volume.volumeRoot === plan.targetVolumeRoot &&
        volume.bytes === requiredBytes
    );
  }
  record(plan.permissions);
  shape(plan.permissions, ["mode"]);
  requireProof(
    plan.permissions.mode === null ||
      (typeof plan.permissions.mode === "string" && /^[0-7]{1,4}$/.test(plan.permissions.mode))
  );
  requireProof(
    Array.isArray(plan.warnings) &&
      plan.warnings.length <= 64 &&
      plan.warnings.every((warning) => boundedText(warning, 32768))
  );
  return plan as unknown as ImportPlan;
}

/** Pure proof of the ORIGINAL journal. Current source bytes, containment and authority are caller-owned. */
export function assertUntouchedMusicImportPlan(
  planId: string,
  payload: MusicFulfillmentPayload,
  evidence: Journal
): void {
  try {
    const { journal, steps } = evidence;
    requireProof(
      journal.id === planId &&
        ["planned", "failed", "needs_review"].includes(journal.status) &&
        journal.completed_at === null &&
        Number.isSafeInteger(journal.op_count) &&
        journal.op_count !== null &&
        journal.op_count > 0 &&
        journal.op_count <= 64 &&
        Array.isArray(steps) &&
        steps.length === journal.op_count
    );
    requireProof(journal.error === null || boundedText(journal.error, 64_000));
    const plan = parsePlan(journal.plan, planId, payload);
    requireProof(journal.correlation_id === plan.correlationId);
    const expected = importOperationsForPlan(plan);
    requireProof(expected.length === steps.length);
    const ids = new Set<string>();
    for (const [index, step] of steps.entries()) {
      requireProof(
        boundedText(step.id, 256) && !ids.has(step.id) && boundedText(step.expected, 64_000)
      );
      ids.add(step.id);
      const { id: _id, expected: rawExpected, ...actual } = step;
      const { expected: wantedExpected, ...wanted } = expected[index]!;
      requireProof(isDeepStrictEqual(actual, wanted));
      // Key order is immaterial; missing, extra, nested or receipt fields are not.
      requireProof(isDeepStrictEqual(JSON.parse(rawExpected), JSON.parse(wantedExpected)));
    }
  } catch (error) {
    if (error instanceof MusicFulfillmentConflict) throw error;
    throw new MusicFulfillmentConflict("Music import plan evidence is malformed; review required");
  }
}

import { createHash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { z } from "zod";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { Db } from "@mediarr/database";
import { lstatSourceIdentity, sameSourceObject } from "./fsops.js";
import {
  assertFlacTitlePreserved,
  assertFlacTagsPreserved,
  flacReviewedTagEntries,
  flacEditedTagFields,
  planFlacTitleEdit,
  planFlacTagEdit,
  readFlacPreservationHandle,
  type FlacPreservationEvidence,
  type FlacRetagTags,
} from "./flac-preservation.js";
import { readCompletedImportReceipt } from "./import-journal-proof.js";
import {
  StagedDerivationConflict,
  type StagedDerivationJournal,
  type DerivationExecutionOwner,
  type DerivationReceipt,
} from "./staged-derivations.js";
import type { ImportPlan } from "./plan.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const objectId = z.string().regex(/^\d{1,64}$/);
export const flacTitleCopyReviewSchema = z
  .object({
    version: z.literal(1),
    title: z.string().min(1).max(1000),
    source: z
      .object({
        sha256: hash,
        mtimeNs: z.string().regex(/^\d{1,32}$/),
        ctimeNs: z.string().regex(/^\d{1,32}$/),
        identity: z
          .object({
            deviceId: objectId,
            inode: objectId,
            type: z.literal("file"),
            sizeBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
            linkCount: z.literal(1),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
export type FlacTitleCopyReview = z.infer<typeof flacTitleCopyReviewSchema>;
export const flacTagCopyReviewSchema = z
  .object({
    version: z.literal(2),
    tags: z
      .object({
        // Bounded corrections carry all four; a profile retag may omit unmanaged core tags.
        title: z.string().min(1).max(1000).optional(),
        album: z.string().min(1).max(1000).optional(),
        discNumber: z.number().int().min(1).max(1000).optional(),
        trackNumber: z.number().int().min(1).max(10000).optional(),
        // Profile-managed extras (TODO 277): present only when a reviewed retag writes them.
        artist: z.string().min(1).max(1000).optional(),
        albumArtist: z.string().min(1).max(1000).optional(),
        date: z.string().min(1).max(1000).optional(),
        musicBrainzReleaseId: z.string().length(36).optional(),
        musicBrainzRecordingId: z.string().length(36).optional(),
      })
      .strict()
      .refine((tags) => {
        try {
          flacReviewedTagEntries(tags);
          return true;
        } catch {
          return false;
        }
      }),
    source: flacTitleCopyReviewSchema.shape.source,
  })
  .strict();
export const flacCopyReviewSchema = z.union([flacTitleCopyReviewSchema, flacTagCopyReviewSchema]);
export type FlacCopyReview = z.infer<typeof flacCopyReviewSchema>;
export function flacCopyTagEntries(
  review: FlacCopyReview,
  source?: FlacPreservationEvidence
): string[] {
  return review.version === 2
    ? flacReviewedTagEntries(review.tags, source)
    : [`TITLE=${review.title}`];
}
const copyReceiptSchema = flacTitleCopyReviewSchema.shape.source.shape.identity
  .extend({ sha256: hash })
  .strict();
export interface FlacToolOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  maxOutputBytes: number;
}
/** The promise must settle only after child close, including cancellation and timeout. */
export type FlacToolRunner = (
  tool: "flac" | "metaflac",
  args: string[],
  options: FlacToolOptions
) => Promise<{ code: number | null; stdout: string; stderr: string }>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function conflict(message: string): never {
  throw new StagedDerivationConflict(message);
}

export function flacTitleCopyReview(
  source: FlacPreservationEvidence,
  title: string
): FlacTitleCopyReview {
  planFlacTitleEdit(source, title);
  return flacTitleCopyReviewSchema.parse({
    version: 1,
    title,
    source: {
      sha256: source.sha256,
      mtimeNs: source.mtimeNs,
      ctimeNs: source.ctimeNs,
      identity: source.identity,
    },
  });
}
export function flacTagCopyReview(source: FlacPreservationEvidence, tags: FlacRetagTags) {
  planFlacTagEdit(source, tags);
  return flacTagCopyReviewSchema.parse({
    version: 2,
    tags,
    source: {
      sha256: source.sha256,
      mtimeNs: source.mtimeNs,
      ctimeNs: source.ctimeNs,
      identity: source.identity,
    },
  });
}

/** Read-only postcondition shared by native acceptance and the staged mutation chokepoint. */
export function verifyFlacTitleCopy(
  source: FlacPreservationEvidence,
  derived: FlacPreservationEvidence,
  title: string,
  ownedCopy: DerivationReceipt
): void {
  assertFlacTitlePreserved(source, derived, title);
  verifyOwnedCopy(source, derived, ownedCopy);
}
export function verifyFlacTagCopy(
  source: FlacPreservationEvidence,
  derived: FlacPreservationEvidence,
  tags: FlacRetagTags,
  ownedCopy: DerivationReceipt
): void {
  assertFlacTagsPreserved(source, derived, tags);
  verifyOwnedCopy(source, derived, ownedCopy);
}
function verifyOwnedCopy(
  source: FlacPreservationEvidence,
  derived: FlacPreservationEvidence,
  ownedCopy: DerivationReceipt
): void {
  if (
    !copyReceiptSchema.safeParse(ownedCopy).success ||
    source.identity.linkCount !== 1 ||
    derived.identity.linkCount !== 1 ||
    ownedCopy.sha256 !== source.sha256 ||
    !sameSourceObject(derived.identity, ownedCopy) ||
    (source.identity.deviceId === derived.identity.deviceId &&
      source.identity.inode === derived.identity.inode) ||
    derived.identity.sizeBytes !== source.identity.sizeBytes ||
    derived.audio.offset !== source.audio.offset
  )
    conflict("Native title correction did not preserve the exclusively owned in-place copy");
}

/** Pinned native writer, owned descriptor only. Never edits a supplied mutable pathname. */
export async function editOwnedFlacTitle(input: {
  db: Db;
  journal: StagedDerivationJournal;
  id: string;
  revision: number;
  owner: DerivationExecutionOwner;
  stage: FileHandle;
  runner: FlacToolRunner;
  authorizeWrite: () => Promise<EffectCapability | null>;
  signal?: AbortSignal;
}) {
  input.signal?.throwIfAborted();
  if (process.platform !== "linux") conflict("Descriptor-owned FLAC correction requires Linux");
  const row = await input.journal.read(input.id);
  if (
    !["flac_title", "flac_tags"].includes(row.kind) ||
    row.phase !== "copied" ||
    row.revision !== input.revision ||
    row.execution_job_id !== input.owner.jobId ||
    row.execution_owner !== input.owner.owner ||
    row.execution_token !== input.owner.token ||
    row.execution_generation !== input.owner.generation
  )
    conflict("FLAC correction no longer owns its reviewed copy");
  const intent = JSON.parse(row.intent) as {
    version: unknown;
    review: unknown;
    copyPlan: ImportPlan;
  };
  const review = flacCopyReviewSchema.parse(intent.review),
    plan = intent.copyPlan;
  if (row.kind !== (review.version === 2 ? "flac_tags" : "flac_title"))
    conflict("FLAC correction review mode changed");
  const verify = (
    source: FlacPreservationEvidence,
    derived: FlacPreservationEvidence,
    owned: DerivationReceipt
  ) =>
    review.version === 2
      ? verifyFlacTagCopy(source, derived, review.tags, owned)
      : verifyFlacTitleCopy(source, derived, review.title, owned);
  const file = plan.files[0];
  if (
    intent.version !== 1 ||
    !file ||
    plan.id !== row.copy_plan_id ||
    plan.files.length !== 1 ||
    file.strategy !== "copy" ||
    file.sourceType !== "file" ||
    file.targetPath !== row.stage_path ||
    file.sourceContentSha256 !== review.source.sha256 ||
    !plan.preserveSource ||
    !plan.captureTargetIdentity ||
    file.sourceDevice !== review.source.identity.deviceId ||
    file.sourceInode !== review.source.identity.inode ||
    file.sizeBytes !== review.source.identity.sizeBytes ||
    file.sourcePath === file.targetPath
  )
    conflict("FLAC correction has inconsistent original/copy bindings");
  const placement = await readCompletedImportReceipt(input.db, plan);
  const recorded = copyReceiptSchema.safeParse(placement);
  if (!recorded.success) conflict("FLAC copy receipt does not prove exclusive ownership");
  const ownedCopy = recorded.data;
  const persisted = copyReceiptSchema.safeParse(JSON.parse(row.copy_receipt ?? "null"));
  if (
    !persisted.success ||
    persisted.data.deviceId !== placement.deviceId ||
    persisted.data.inode !== placement.inode ||
    persisted.data.sizeBytes !== placement.sizeBytes ||
    persisted.data.sha256 !== placement.sha256
  )
    conflict("FLAC copy receipt changed before mutation");
  const original = await open(file.sourcePath, "r");
  let mutationRevision: number | null = null;
  try {
    const source = await readFlacPreservationHandle(original, {
      expected: review.source.identity,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (
      source.sha256 !== review.source.sha256 ||
      source.mtimeNs !== review.source.mtimeNs ||
      source.ctimeNs !== review.source.ctimeNs ||
      !sameSourceObject(source.identity, await lstatSourceIdentity(file.sourcePath))
    )
      conflict("Original FLAC changed after review");
    if (review.version === 2) planFlacTagEdit(source, review.tags);
    else planFlacTitleEdit(source, review.title);
    const entries = flacCopyTagEntries(review, source);
    const copied = await readFlacPreservationHandle(input.stage, {
      expected: ownedCopy,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (
      copied.sha256 !== source.sha256 ||
      copied.identity.linkCount !== 1 ||
      (copied.identity.deviceId === source.identity.deviceId &&
        copied.identity.inode === source.identity.inode) ||
      !sameSourceObject(copied.identity, await lstatSourceIdentity(row.stage_path))
    )
      conflict("FLAC stage differs from the unmodified exclusive copy");
    const options: FlacToolOptions = {
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs: 120_000,
      maxOutputBytes: 64 * 1024,
    };
    for (const tool of ["flac", "metaflac"] as const) {
      const version = await input.runner(tool, ["--version"], options);
      input.signal?.throwIfAborted();
      if (version.code !== 0 || version.stdout.trim() !== `${tool} 1.4.2`)
        conflict("FLAC correction requires the pinned Xiph1.4.2 tools");
    }
    const sourceFd = `/proc/${process.pid}/fd/${original.fd}`;
    const stageFd = `/proc/${process.pid}/fd/${input.stage.fd}`;
    if ((await input.runner("flac", ["--test", "--silent", sourceFd], options)).code !== 0)
      conflict("Original FLAC failed native codec validation");
    input.signal?.throwIfAborted();
    const authorize = async () => {
      const grant = await input.authorizeWrite();
      input.signal?.throwIfAborted();
      if (!grant) conflict("FLAC correction filesystem write denied");
      assertCapability(grant, "FILESYSTEM_WRITE");
    };
    await authorize();
    const mutating = await input.journal.beginMutation(input.id, row.revision, input.owner);
    mutationRevision = mutating.revision;
    await authorize();
    if (
      (
        await input.runner(
          "metaflac",
          [
            "--no-utf8-convert",
            ...flacEditedTagFields(entries).map((name) => `--remove-tag=${name}`),
            ...entries.map((entry) => `--set-tag=${entry}`),
            stageFd,
          ],
          options
        )
      ).code !== 0
    )
      conflict("Native FLAC title correction failed");
    input.signal?.throwIfAborted();
    const derived = await readFlacPreservationHandle(input.stage, {
      expected: ownedCopy,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    verify(source, derived, ownedCopy);
    if ((await input.runner("flac", ["--test", "--silent", stageFd], options)).code !== 0)
      conflict("Derived FLAC failed native codec validation");
    const afterDecode = await readFlacPreservationHandle(input.stage, {
      expected: ownedCopy,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (JSON.stringify(afterDecode) !== JSON.stringify(derived))
      conflict("Derived FLAC changed during native codec validation");
    const unchanged = await readFlacPreservationHandle(original, {
      expected: source.identity,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (
      JSON.stringify(unchanged) !== JSON.stringify(source) ||
      !sameSourceObject(source.identity, await lstatSourceIdentity(file.sourcePath)) ||
      !sameSourceObject(derived.identity, await lstatSourceIdentity(row.stage_path))
    )
      conflict("FLAC original or owned stage changed during native correction");
    await input.stage.sync();
    input.signal?.throwIfAborted();
    const afterSync = await readFlacPreservationHandle(input.stage, {
      expected: ownedCopy,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    verify(source, afterSync, ownedCopy);
    const finalOriginal = await original.stat({ bigint: true });
    const finalStage = await input.stage.stat({ bigint: true });
    if (
      JSON.stringify(afterSync) !== JSON.stringify(derived) ||
      String(finalOriginal.mtimeNs) !== source.mtimeNs ||
      String(finalOriginal.ctimeNs) !== source.ctimeNs ||
      String(finalStage.mtimeNs) !== afterSync.mtimeNs ||
      String(finalStage.ctimeNs) !== afterSync.ctimeNs ||
      !sameSourceObject(source.identity, await lstatSourceIdentity(file.sourcePath)) ||
      !sameSourceObject(afterSync.identity, await lstatSourceIdentity(row.stage_path))
    )
      conflict("FLAC original or owned stage changed before sealing");
    const receipt = copyReceiptSchema.parse({ ...afterSync.identity, sha256: afterSync.sha256 });
    const sealed = await input.journal.recordSealed(input.id, mutationRevision, input.owner, {
      version: 1,
      receipt,
      sourceSha256: source.sha256,
      proof: {
        kind: review.version === 2 ? "flac_tags_v2" : "flac_title_v1",
        tool: "metaflac",
        toolVersion: "1.4.2",
        audio: afterSync.audio,
        metadataDigest: digest(afterSync.metadata),
        commentsDigest: digest(afterSync.comments),
        ...(review.version === 2
          ? { tagsDigest: digest(review.tags) }
          : { titleDigest: digest(review.title) }),
      },
    });
    mutationRevision = null;
    return { derivation: sealed, receipt };
  } catch (error) {
    if (mutationRevision !== null)
      await input.journal
        .retainForReview(
          input.id,
          mutationRevision,
          input.owner,
          "FLAC mutation did not seal; preserve the owned artifact for review"
        )
        .catch(() => undefined);
    throw error;
  } finally {
    await original.close();
  }
}

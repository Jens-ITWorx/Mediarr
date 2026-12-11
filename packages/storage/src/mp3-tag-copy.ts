import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  flacTitleCopyReviewSchema,
  flacCopyReviewSchema,
  type FlacToolOptions,
} from "./flac-title-copy.js";
import { flacReviewedTagEntries } from "./flac-preservation.js";
import {
  readMp3PreservationHandle,
  planMp3TagEdit,
  assertMp3TagsPreserved,
  type Mp3PreservationEvidence,
} from "./mp3-preservation.js";
import { sameSourceObject, lstatSourceIdentity } from "./fsops.js";
import { readCompletedImportReceipt } from "./import-journal-proof.js";
import {
  StagedDerivationConflict,
  type StagedDerivationJournal,
  type DerivationExecutionOwner,
} from "./staged-derivations.js";
import type { ImportPlan } from "./plan.js";

export const legacyMp3TagCopyReviewSchema = z
  .object({
    version: z.literal(3),
    codec: z.literal("mp3"),
    // The pinned MP3 writer always sets exactly these four frames.
    tags: z
      .object({
        title: z.string().min(1).max(1000),
        album: z.string().min(1).max(1000),
        discNumber: z.number().int().min(1).max(1000),
        trackNumber: z.number().int().min(1).max(10000),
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
export const mp3AlbumArtistCopyReviewSchema = legacyMp3TagCopyReviewSchema.extend({
  version:z.literal(4),
  tags:legacyMp3TagCopyReviewSchema.shape.tags.safeExtend({albumArtist:z.string().min(1).max(1000).regex(/^[^\u0000-\u001f\u007f-\u009f]+$/)}).strict(),
}).strict();
export const mp3TagCopyReviewSchema = z.discriminatedUnion("version",[legacyMp3TagCopyReviewSchema,mp3AlbumArtistCopyReviewSchema]);
export const musicCopyReviewSchema = z.union([flacCopyReviewSchema, mp3TagCopyReviewSchema]);
export function musicCopyKind(mode?: "tags" | "mp3-tags") {
  return mode === "mp3-tags" ? "mp3_tags" : mode === "tags" ? "flac_tags" : "flac_title";
}
export function musicCopyVersion(mode?: "tags" | "mp3-tags") {
  return mode === "mp3-tags" ? 3 : mode === "tags" ? 2 : 1;
}
/** A legacy review grants exactly its strict v3 tags; v4 explicitly adds only TPE2. */
export function musicCopyVersionMatches(version:number,mode?:"tags"|"mp3-tags") {
  return mode === "mp3-tags" ? version === 3 || version === 4 : version === musicCopyVersion(mode);
}
export type Mp3TagCopyReview = z.infer<typeof mp3TagCopyReviewSchema>;
export async function mp3TagCopyReview(
  source: Mp3PreservationEvidence,
  tags: Mp3TagCopyReview["tags"]
) {
  await planMp3TagEdit(source, tags);
  return mp3TagCopyReviewSchema.parse({
    version: "albumArtist" in tags ? 4 : 3,
    codec: "mp3",
    tags,
    source: {
      sha256: source.sha256,
      mtimeNs: source.mtimeNs,
      ctimeNs: source.ctimeNs,
      identity: source.identity,
    },
  });
}
export type Mp3ToolRunner = (
  args: string[],
  options: FlacToolOptions
) => Promise<{ code: number | null; stdout: string; stderr: string }>;
function conflict(reason: string): never {
  throw new StagedDerivationConflict(reason);
}
const receiptSchema = flacTitleCopyReviewSchema.shape.source.shape.identity
  .extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** In-memory pinned writer, exclusive descriptor only; no library pathname writes. */
export async function editOwnedMp3Tags(input: {
  db: Db;
  journal: StagedDerivationJournal;
  id: string;
  revision: number;
  owner: DerivationExecutionOwner;
  stage: FileHandle;
  runner: Mp3ToolRunner;
  authorizeWrite: () => Promise<EffectCapability | null>;
  signal?: AbortSignal;
}) {
  input.signal?.throwIfAborted();
  if (process.platform !== "linux") conflict("Descriptor-owned MP3 correction requires Linux");
  const row = await input.journal.read(input.id);
  if (
    row.kind !== "mp3_tags" ||
    row.phase !== "copied" ||
    row.revision !== input.revision ||
    row.execution_job_id !== input.owner.jobId ||
    row.execution_owner !== input.owner.owner ||
    row.execution_token !== input.owner.token ||
    row.execution_generation !== input.owner.generation
  )
    conflict("MP3 correction no longer owns its reviewed copy");
  const intent = JSON.parse(row.intent) as {
    version: unknown;
    review: unknown;
    copyPlan: ImportPlan;
  };
  const review = mp3TagCopyReviewSchema.parse(intent.review),
    plan = intent.copyPlan,
    file = plan.files[0];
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
    conflict("MP3 correction original/copy bindings changed");
  const owned = receiptSchema.parse(await readCompletedImportReceipt(input.db, plan));
  if (
    JSON.stringify(receiptSchema.parse(JSON.parse(row.copy_receipt ?? "null"))) !==
    JSON.stringify(owned)
  )
    conflict("MP3 copy receipt changed");
  const original = await open(file.sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let mutationRevision: number | null = null;
  const options: FlacToolOptions = {
    ...(input.signal ? { signal: input.signal } : {}),
    timeoutMs: 120_000,
    maxOutputBytes: 64 * 1024,
  };
  const decode = async (handle: FileHandle) => {
    const result = await input.runner(
      [
        "-v",
        "error",
        "-nostdin",
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        "mp3",
        "-i",
        `/proc/${process.pid}/fd/${handle.fd}`,
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-f",
        "null",
        "-",
      ],
      options
    );
    input.signal?.throwIfAborted();
    if (result.code !== 0) conflict("MP3 failed native codec validation");
  };
  const authorize = async () => {
    const grant = await input.authorizeWrite();
    input.signal?.throwIfAborted();
    if (!grant) conflict("MP3 filesystem write denied");
    assertCapability(grant, "FILESYSTEM_WRITE");
  };
  try {
    const source = await readMp3PreservationHandle(original, {
      expected: review.source.identity,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (
      source.sha256 !== review.source.sha256 ||
      source.mtimeNs !== review.source.mtimeNs ||
      source.ctimeNs !== review.source.ctimeNs ||
      !sameSourceObject(source.identity, await lstatSourceIdentity(file.sourcePath))
    )
      conflict("Original MP3 changed after review");
    const edit = await planMp3TagEdit(source, review.tags);
    const copied = await readMp3PreservationHandle(input.stage, {
      expected: owned,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (
      copied.sha256 !== source.sha256 ||
      owned.sha256 !== source.sha256 ||
      copied.identity.linkCount !== 1 ||
      (copied.identity.deviceId === source.identity.deviceId &&
        copied.identity.inode === source.identity.inode) ||
      !sameSourceObject(copied.identity, await lstatSourceIdentity(row.stage_path))
    )
      conflict("MP3 stage is not the exclusive unchanged copy");
    await decode(original);
    await authorize();
    mutationRevision = (await input.journal.beginMutation(input.id, row.revision, input.owner))
      .revision;
    for (let offset = 0; offset < edit.tagBytes.length;) {
      await authorize();
      const write = await input.stage.write(
        edit.tagBytes,
        offset,
        edit.tagBytes.length - offset,
        offset
      );
      if (!write.bytesWritten) conflict("Owned MP3 tag write did not progress");
      offset += write.bytesWritten;
    }
    await input.stage.sync();
    const derived = await readMp3PreservationHandle(input.stage, {
      expected: owned,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    assertMp3TagsPreserved(source, derived, review.tags);
    await decode(input.stage);
    const finalCopy = await readMp3PreservationHandle(input.stage, {
      expected: owned,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const finalOriginal = await readMp3PreservationHandle(original, {
      expected: source.identity,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (
      JSON.stringify(finalCopy) !== JSON.stringify(derived) ||
      JSON.stringify(finalOriginal) !== JSON.stringify(source) ||
      !sameSourceObject(source.identity, await lstatSourceIdentity(file.sourcePath)) ||
      !sameSourceObject(derived.identity, await lstatSourceIdentity(row.stage_path))
    )
      conflict("MP3 original or owned copy changed before sealing");
    const finalOriginalStat = await original.stat({ bigint: true });
    const finalStageStat = await input.stage.stat({ bigint: true });
    if (
      String(finalOriginalStat.mtimeNs) !== source.mtimeNs ||
      String(finalOriginalStat.ctimeNs) !== source.ctimeNs ||
      String(finalStageStat.mtimeNs) !== finalCopy.mtimeNs ||
      String(finalStageStat.ctimeNs) !== finalCopy.ctimeNs
    )
      conflict("MP3 content changed after final verification");
    const receipt = receiptSchema.parse({ ...derived.identity, sha256: derived.sha256 });
    const sealed = await input.journal.recordSealed(input.id, mutationRevision, input.owner, {
      version: 1,
      receipt,
      sourceSha256: source.sha256,
      proof: {
        kind: review.version === 4 ? "mp3_tags_v4" : "mp3_tags_v3",
        tool: "jamp3",
        toolVersion: "0.6.1",
        payload: derived.payload,
        metadataDigest: digest(derived.retainedFrames),
        tagsDigest: digest(review.tags),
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
          "MP3 mutation did not seal; preserve the owned artifact for review"
        )
        .catch(() => undefined);
    throw error;
  } finally {
    await original.close();
  }
}

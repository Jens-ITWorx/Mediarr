import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  musicTitleCopyAckSchema,
  musicTitleCopyPreviewSchema,
} from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { JobEngine } from "@mediarr/jobs";
import { assertCapability } from "@mediarr/effects";
import {
  musicCopyReviewSchema,
  musicCopyKind,
  musicCopyVersionMatches,
  StagedDerivationJournal,
  readCompletedImportReceipt,
  type ImportPlan,
  musicTargetContainmentSchema,
  ImportJournalProofConflict,
  stagedDerivationRetirementSchema,
} from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import {
  createMusicRenditionStageOwnership,
  assertStoppedMusicRenditionExecution,
} from "./musicRenditionStageOwnership.js";
import {
  musicTitleCopyJobSchema,
  musicTitleCopyBindingsSchema,
  musicTitleCopyRecoveryJobSchema,
  musicTitleCopyReceiptSchema,
  proposedMusicTagCopyName as proposedName,
} from "./musicTitleCopyContracts.js";
export {
  musicTitleCopyJobSchema,
  musicTitleCopyBindingsSchema,
  musicTitleCopyRecoveryJobSchema,
  musicTitleCopyReceiptSchema,
} from "./musicTitleCopyContracts.js";
import {
  admitMusicTrackFileWrite,
  authorizeMusicTrackFileMutation,
  musicAudioInspectionSourceSchema,
  readMusicTrackFileEvidence,
} from "./musicTrackFiles.js";
import { musicRetagCurrent, readMusicRetagPlan } from "./musicRetagPlan.js";

export type CopyRuntime = Pick<
  Runtime,
  "authorizeDatabaseMutation" | "authorizeFilesystemMutation" | "workbench" | "events"
>;
export type MusicTitleCopyTarget = {
  albumId: string;
  editionId: string;
  trackId: string;
  fileId: string;
  actorUserId: string;
  representationId?: string;
  mode?: "tags" | "mp3-tags" | undefined;
};
const conflict = (reason = "Title-copy evidence changed; refresh and review again") =>
  new AppError(ErrorCode.CONFLICT, reason, 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function readMusicTitleCopyBindings(intent: string) {
  try {
    return musicTitleCopyBindingsSchema.parse(JSON.parse(intent).bindings);
  } catch {
    throw conflict("Persisted title-copy review is invalid; recovery requires review");
  }
}
export async function readMusicTitleCopyCandidate(
  db: Db,
  runtime: CopyRuntime,
  target: MusicTitleCopyTarget,
  ignoredDerivationId?: string,
  /**
   * sealed: re-review an admitted operation (execution, recovery) against its sealed review tags
   * and token, never against the live tagging profile or provider metadata (TODO 277).
   */
  options: { sealed?: boolean } = {}
) {
  const scope = {
    albumId: target.albumId,
    editionId: target.editionId,
    trackId: target.trackId,
    fileId: target.fileId,
    ...(target.representationId ? { representationId: target.representationId } : {}),
  };
  const data = await readMusicTrackFileEvidence(db, runtime, scope, ignoredDerivationId);
  let reason = data.reason;
  try {
    await authorizeMusicTrackFileMutation(
      db,
      runtime,
      target.actorUserId,
      false,
      "music.title-copy"
    );
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    reason = error.message;
  }
  if (process.platform !== "linux") reason ??= "Descriptor-owned title correction requires Linux";
  if (!data.root?.writable) reason ??= "Music library root is read-only";
  const inspection = data.file.inspection;
  const review = musicCopyReviewSchema.safeParse(
    target.mode === "mp3-tags"
      ? data.file.info?.musicMp3TagCopyReview
      : target.mode === "tags"
        ? data.file.info?.musicFlacTagCopyReview
        : data.file.info?.musicFlacTitleCopyReview
  );
  if (review.success && !musicCopyVersionMatches(review.data.version, target.mode))
    reason ??= "FLAC correction inspection mode changed";
  if (target.mode && !review.success && data.file.evidenceStatus === "recorded")
    reason ??= "Tag layout, padding or numbering totals require review";
  // Tag modes follow the tagging profile (TODO 277); the default profile proposes the catalog
  // title/album/disc/track exactly as the bounded correction always did.
  const sealedTags =
    options.sealed && target.mode && review.success && review.data.version !== 1
      ? review.data.tags
      : null;
  const retag = target.mode && !sealedTags
    ? await readMusicRetagPlan(
        db,
        scope,
        inspection
          ? musicRetagCurrent(inspection.tags, data.file.info?.musicRetagObserved)
          : {},
        target.mode === "mp3-tags" ? "mp3" : "flac"
      )
    : null;
  const proposedTags: {
    title?: string | undefined;
    album?: string | undefined;
    discNumber?: number | undefined;
    trackNumber?: number | undefined;
    albumArtist?: string | undefined;
  } = sealedTags ??
    retag?.writerTags ?? {
    title: data.catalog.title,
    album: data.catalog.album,
    discNumber: data.catalog.discNumber,
    trackNumber: data.catalog.trackNumber,
  };
  const currentTags = {
    title: inspection?.tags.title ?? null,
    album: inspection?.tags.album ?? null,
    discNumber: inspection?.tags.discNumber ?? null,
    trackNumber: inspection?.tags.trackNumber ?? null,
    ...(proposedTags.albumArtist !== undefined ? {albumArtist:inspection?.tags.albumArtist ?? null} : {}),
  };
  const containment = musicTargetContainmentSchema.safeParse(
    target.mode === "mp3-tags"
      ? data.file.info?.musicMp3TagCopyContainment
      : target.mode === "tags"
        ? data.file.info?.musicFlacTagCopyContainment
        : data.file.info?.musicFlacTitleCopyContainment
  );
  if (
    !containment.success ||
    containment.data.targetPath !== path.resolve(data.file.path) ||
    containment.data.rootPath !== path.resolve(data.root?.path ?? "")
  )
    reason ??= "A current FLAC library-containment inspection is required";
  const observed = musicAudioInspectionSourceSchema.safeParse(
    data.file.info?.musicAudioInspectionSource
  );
  if (
    data.file.evidenceStatus !== "recorded" ||
    !inspection ||
    !observed.success ||
    !review.success
  )
    reason ??= "A current FLAC correction inspection is required";
  if (
    inspection?.technical.codec !== (target.mode === "mp3-tags" ? "mp3" : "flac") ||
    inspection?.technical.container !== (target.mode === "mp3-tags" ? "mp3" : "flac") ||
    path.extname(data.file.path).toLowerCase() !== (target.mode === "mp3-tags" ? ".mp3" : ".flac")
  )
    reason ??= "Correction requires the reviewed native FLAC or MP3 format";
  if (
    review.success &&
    observed.success &&
    ((review.data.version !== 1
      ? JSON.stringify(review.data.tags) !== JSON.stringify(proposedTags)
      : review.data.title !== data.catalog.title) ||
      review.data.source.sha256 !== observed.data.sha256 ||
      review.data.source.mtimeNs !== observed.data.mtimeNs ||
      review.data.source.ctimeNs !== observed.data.ctimeNs ||
      review.data.source.identity.deviceId !== observed.data.deviceId ||
      review.data.source.identity.inode !== observed.data.inode ||
      review.data.source.identity.sizeBytes !== observed.data.sizeBytes ||
      review.data.source.identity.linkCount !== observed.data.linkCount)
  )
    reason ??= "FLAC correction inspection is stale";
  if (retag?.reason && retag.reason !== "The file already matches the tagging profile")
    reason ??= retag.reason;
  const observedNow = inspection
    ? musicRetagCurrent(inspection.tags, data.file.info?.musicRetagObserved)
    : {};
  const sealedCurrent =
    !!sealedTags &&
    Object.entries(sealedTags).every(
      ([key, value]) => observedNow[key as keyof typeof observedNow] === String(value)
    );
  if (
    target.mode !== undefined
      ? sealedTags
        ? sealedCurrent
        : retag?.writes.length === 0
      : inspection?.tags.title === data.catalog.title
  )
    reason ??=
      target.mode !== undefined
        ? "The recorded tags already match the tagging profile"
        : "The recorded title already matches the catalog";
  const retired = await db
    .selectFrom("staged_derivations")
    .select([
      sql<
        string | null
      >`case when ${isPostgresDb(db) ? sql`octet_length(id)` : sql`length(cast(id as blob))`} <= 128 then id else null end`.as(
        "id"
      ),
      sql<
        string | null
      >`case when ${isPostgresDb(db) ? sql`octet_length(retirement_evidence)` : sql`length(cast(retirement_evidence as blob))`} <= 64000 then retirement_evidence else null end`.as(
        "proof"
      ),
    ])
    .where("kind", "in", ["flac_title", "flac_tags", "mp3_tags"])
    .where("resource_ref", "=", `album:${target.albumId}`)
    .where("source_file_asset_id", "=", target.fileId)
    .where("phase", "=", "cancelled")
    .where("retirement_evidence", "is not", null)
    .orderBy("updated_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  let previousDerivationId: string | undefined;
  if (retired) {
    try {
      if (!retired.id || !/^flac-title-[a-f0-9]{64}$/.test(retired.id) || !retired.proof)
        throw conflict();
      stagedDerivationRetirementSchema
        .extend({ retiredAt: z.string().datetime(), previousOwner: z.unknown() })
        .parse(JSON.parse(retired.proof));
      previousDerivationId = retired.id;
    } catch {
      reason ??= "Previous interrupted-copy retirement requires review";
    }
  }
  const token = digest({
    version: target.representationId ? 2 : 1,
    scope,
    ...(target.mode ? { mode: target.mode } : {}),
    actorUserId: target.actorUserId,
    revision: data.revision,
    review: review.success ? review.data : null,
    containment: containment.success ? containment.data : null,
    ...(previousDerivationId ? { previousDerivationId } : {}),
  });
  const derivationId = `flac-title-${token}`;
  const existing = await db
    .selectFrom("staged_derivations")
    .select("phase")
    .where("id", "=", derivationId)
    .executeTakeFirst();
  if (existing?.phase === "completed") reason ??= "The reviewed corrected copy already exists";
  const fileName = path.basename(data.file.path.replaceAll("\\", "/"));
  const proposedFileName = review.success ? proposedName(fileName, token) : null;
  const dto = musicTitleCopyPreviewSchema.parse({
    albumId: scope.albumId,
    editionId: scope.editionId,
    trackId: scope.trackId,
    fileId: scope.fileId,
    ...(target.mode
      ? {
          mode: target.mode,
          tags: {
            current: currentTags,
            proposed: {
              // A partial retag leaves unmanaged core tags as recorded.
              title: proposedTags.title ?? currentTags.title ?? data.catalog.title,
              album: proposedTags.album ?? currentTags.album ?? data.catalog.album,
              discNumber:
                proposedTags.discNumber ?? currentTags.discNumber ?? data.catalog.discNumber,
              trackNumber:
                proposedTags.trackNumber ?? currentTags.trackNumber ?? data.catalog.trackNumber,
              ...(proposedTags.albumArtist !== undefined ? {albumArtist:proposedTags.albumArtist} : {}),
            },
          },
        }
      : {}),
    expectedRevision: data.revision,
    status: reason ? "held" : "ready",
    reason,
    token: reason ? null : token,
    derivationId: reason ? null : derivationId,
    originalFileName: fileName,
    proposedFileName,
    currentTitle: inspection?.tags.title ?? null,
    proposedTitle: proposedTags.title ?? currentTags.title ?? data.catalog.title,
    originalRetained: true,
    sizeBytes: data.file.row.sizeBytes,
    additionalBytes: review.success ? review.data.source.identity.sizeBytes : null,
    audio:
      inspection &&
      inspection.technical.sampleRate &&
      inspection.technical.channels &&
      (inspection.technical.bitsPerSample || target.mode === "mp3-tags")
        ? {
            sampleRate: inspection.technical.sampleRate,
            channels: inspection.technical.channels,
            bitsPerSample: inspection.technical.bitsPerSample,
          }
        : null,
  });
  return {
    data,
    dto,
    retag,
    token,
    derivationId,
    review: review.success ? review.data : null,
    containment: containment.success ? containment.data : null,
    targetPath: proposedFileName ? path.join(path.dirname(data.file.path), proposedFileName) : null,
  };
}

export async function getMusicTitleCopyPreview(
  db: Db,
  runtime: CopyRuntime,
  input: MusicTitleCopyTarget & { expectedRevision: string }
) {
  const read = async (trx: Db) => {
    const current = await readMusicTitleCopyCandidate(trx, runtime, input);
    if (current.data.revision !== input.expectedRevision) throw conflict();
    return current.dto;
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

export async function queueMusicTitleCopy(
  db: Db,
  runtime: CopyRuntime,
  input: MusicTitleCopyTarget & { expectedRevision: string; token: string; correlationId: string },
  hooks?: {
    /** Runs inside the admitting transaction after the final re-review (album retag receipt). */
    beforeCommit?: (
      trx: Db,
      queued: { jobId: string; derivationId: string; disposition: "queued" | "reused" },
      reviewed: Awaited<ReturnType<typeof readMusicTitleCopyCandidate>>
    ) => Promise<void>;
  }
) {
  return admitMusicTrackFileWrite(
    db,
    input,
    async (trx) => {
      await authorizeMusicTrackFileMutation(
        trx,
        runtime,
        input.actorUserId,
        true,
        "music.title-copy"
      );
      const current = await readMusicTitleCopyCandidate(
        trx,
        runtime,
        input,
        `flac-title-${input.token}`
      );
      if (
        current.dto.status !== "ready" ||
        current.data.revision !== input.expectedRevision ||
        current.token !== input.token
      )
        throw conflict(current.dto.reason ?? undefined);
      const grant = await runtime.authorizeFilesystemMutation(trx, "music.title-copy");
      if (!grant)
        throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.title_copy_filesystem_write_denied_475e5ca05c"), 503);
      assertCapability(grant, "FILESYSTEM_WRITE", "music.title-copy");
      const payload = musicTitleCopyJobSchema.parse({
        ...(input.representationId
          ? { version: 2, kind: "music-rendition", representationId: input.representationId }
          : { version: 1 }),
        ...(input.mode ? { mode: input.mode } : {}),
        albumId: input.albumId,
        editionId: input.editionId,
        trackId: input.trackId,
        fileId: input.fileId,
        actorUserId: input.actorUserId,
        expectedRevision: input.expectedRevision,
        token: input.token,
      });
      const queued = await new JobEngine(trx).enqueueWithOutcome("music.title-copy", payload, {
        resourceRef: `album:${input.albumId}`,
        correlationId: input.correlationId,
        idempotencyKey: `music-title-copy:${current.derivationId}`,
        maxAttempts: 1,
        timeoutMs: 15 * 60_000,
        workload: "import",
      });
      const job = await trx
        .selectFrom("jobs")
        .select("id")
        .where("id", "=", queued.id)
        .where("type", "=", "music.title-copy")
        .where("resource_ref", "=", `album:${input.albumId}`)
        .where("payload", "=", JSON.stringify(payload))
        .where("status", "in", ["queued", "running"])
        .where("cancel_requested", "=", 0)
        .executeTakeFirst();
      if (!job) throw conflict("The prior title-copy request is no longer active");
      await authorizeMusicTrackFileMutation(
        trx,
        runtime,
        input.actorUserId,
        true,
        "music.title-copy"
      );
      const final = await readMusicTitleCopyCandidate(trx, runtime, input, current.derivationId);
      if (final.dto.status !== "ready" || final.token !== current.token) throw conflict();
      await hooks?.beforeCommit?.(
        trx,
        { jobId: queued.id, derivationId: current.derivationId, disposition: queued.disposition },
        final
      );
      return musicTitleCopyAckSchema.parse({
        albumId: input.albumId,
        editionId: input.editionId,
        trackId: input.trackId,
        fileId: input.fileId,
        derivationId: current.derivationId,
        ...(input.mode ? { mode: input.mode } : {}),
        jobId: queued.id,
        status: "queued",
        disposition: queued.disposition,
      });
    },
    input.representationId ? undefined : { derivationId: `flac-title-${input.token}` }
  );
}

export async function queueMusicTitleCopyRecovery(
  db: Db,
  runtime: CopyRuntime,
  input: MusicTitleCopyTarget & { derivationId: string; correlationId: string }
) {
  let ownedStage: ReturnType<typeof createMusicRenditionStageOwnership> | undefined;
  if (input.representationId) {
    const row = await new StagedDerivationJournal(db, {
      guardWrite: async () => {
        throw conflict();
      },
    }).read(input.derivationId);
    const bound = readMusicTitleCopyBindings(row.intent).request;
    if (
      bound.version !== 2 ||
      bound.representationId !== input.representationId ||
      bound.albumId !== input.albumId ||
      bound.editionId !== input.editionId ||
      bound.trackId !== input.trackId ||
      bound.fileId !== input.fileId ||
      bound.actorUserId !== input.actorUserId
    )
      throw conflict("Recovery does not match its original rendition scope");
    ownedStage = createMusicRenditionStageOwnership({
      request: bound,
      owner: () => undefined,
      recovery: true,
      quiescent: "recovery",
      actorUserId: input.actorUserId,
      assertCurrent: async (trx) => {
        await authorizeMusicTrackFileMutation(
          trx,
          runtime,
          input.actorUserId,
          true,
          "music.title-copy"
        );
      },
    });
  }
  return admitMusicTrackFileWrite(
    db,
    input,
    async (trx) => {
      await authorizeMusicTrackFileMutation(
        trx,
        runtime,
        input.actorUserId,
        true,
        "music.title-copy"
      );
      const journal = new StagedDerivationJournal(trx, {
        guardWrite: async () => {
          throw conflict();
        },
      });
      const row = await journal.read(input.derivationId, trx);
      if (
        !["flac_title", "flac_tags", "mp3_tags"].includes(row.kind) ||
        row.source_file_asset_id !== input.fileId ||
        row.resource_ref !== `album:${input.albumId}` ||
        !["placing", "metadata_pending", "needs_review"].includes(row.phase)
      )
        throw conflict();
      const bound = readMusicTitleCopyBindings(row.intent).request;
      if (
        bound.version === 2
          ? bound.representationId !== input.representationId
          : input.representationId !== undefined
      )
        throw conflict("Recovery does not match its original rendition scope");
      if (row.kind !== musicCopyKind(bound.mode)) throw conflict();
      for (const key of ["albumId", "editionId", "trackId", "fileId", "actorUserId"] as const)
        if (bound[key] !== input[key])
          throw conflict("Recovery does not match its original reviewed scope");
      const current = await readMusicTitleCopyCandidate(trx, runtime, bound, input.derivationId, {
        sealed: true,
      });
      if (
        current.dto.status !== "ready" ||
        current.token !== bound.token ||
        current.derivationId !== row.id ||
        current.data.revision !== bound.expectedRevision ||
        row.target_path !== current.targetPath ||
        !row.sealed_evidence ||
        !row.placement_plan
      )
        throw conflict("Only a current, sealed and fully placed copy can be recovered");
      try {
        const placed = musicTitleCopyReceiptSchema.parse(
          await readCompletedImportReceipt(trx, JSON.parse(row.placement_plan) as ImportPlan)
        );
        const sealed = musicTitleCopyReceiptSchema.parse(JSON.parse(row.sealed_evidence).receipt);
        if (JSON.stringify(placed) !== JSON.stringify(sealed)) throw conflict();
      } catch (error) {
        if (
          error instanceof SyntaxError ||
          error instanceof z.ZodError ||
          error instanceof ImportJournalProofConflict
        )
          throw conflict("Placed-copy proof is invalid; recovery requires review");
        throw error;
      }
      const prior = row.execution_job_id
        ? await trx
            .selectFrom("jobs")
            .select("status")
            .where("id", "=", row.execution_job_id)
            .executeTakeFirst()
        : null;
      if (prior && ["queued", "running"].includes(prior.status))
        throw conflict("The copy job is still active");
      if (bound.version === 2) await assertStoppedMusicRenditionExecution(trx, row, bound);
      const payload = musicTitleCopyRecoveryJobSchema.parse({
        ...bound,
        derivationId: row.id,
        revision: row.revision,
      });
      const result = await new JobEngine(trx).enqueueWithOutcome(
        "music.title-copy-recover",
        payload,
        {
          resourceRef: row.resource_ref,
          correlationId: input.correlationId,
          idempotencyKey: `music-title-copy-recover:${row.id}:${row.revision}`,
          maxAttempts: 1,
          timeoutMs: 15 * 60_000,
          workload: "import",
        }
      );
      const exact = await trx
        .selectFrom("jobs")
        .select("id")
        .where("id", "=", result.id)
        .where("type", "=", "music.title-copy-recover")
        .where("resource_ref", "=", row.resource_ref)
        .where("payload", "=", JSON.stringify(payload))
        .where("status", "in", ["queued", "running"])
        .where("cancel_requested", "=", 0)
        .executeTakeFirst();
      if (!exact) throw conflict("The prior recovery request is no longer active");
      await authorizeMusicTrackFileMutation(
        trx,
        runtime,
        input.actorUserId,
        true,
        "music.title-copy"
      );
      const final = await readMusicTitleCopyCandidate(trx, runtime, bound, input.derivationId, {
        sealed: true,
      });
      if (final.dto.status !== "ready" || final.token !== current.token) throw conflict();
      return musicTitleCopyAckSchema.parse({
        albumId: input.albumId,
        editionId: input.editionId,
        trackId: input.trackId,
        fileId: input.fileId,
        derivationId: row.id,
        jobId: result.id,
        ...(bound.mode ? { mode: bound.mode } : {}),
        status: "queued",
        disposition: result.disposition,
      });
    },
    ownedStage ? { ownedStage } : { derivationId: input.derivationId }
  );
}

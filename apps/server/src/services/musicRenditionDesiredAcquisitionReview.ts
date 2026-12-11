import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { successDescriptor } from "@mediarr/contracts/success-messages";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  musicRenditionAcquisitionTargetSchema,
  musicRenditionDesiredAcquisitionConfirmSchema,
  musicRenditionDesiredAcquisitionQueuedSchema,
  musicRenditionDesiredAcquisitionReviewSchema,
  musicRenditionQualityViewSchema,
  type MusicRenditionDesiredAcquisitionReview,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, type Db } from "@mediarr/database";
import { AcquisitionExclusionRepository } from "@mediarr/domain";
import {
  MusicRenditionDesiredAssignmentError,
  captureMusicDesiredRenditionBinding,
  captureMusicRenditionBinding,
  readMusicRenditionDesiredAssignment,
  readMusicRenditionTrackState,
  type MusicQualityEvidence,
} from "@mediarr/soulseek";
import {
  enqueueMusicRenditionDesiredAcquisition,
  type MusicRenditionDesiredAcquisitionRuntime,
} from "./musicRenditionDesiredAcquisition.js";

type Target = z.infer<typeof musicRenditionAcquisitionTargetSchema>;
const type = "music.rendition.desired.acquire";
const maxDesiredTransfers = 500;
// Restarting the server invalidates outstanding reviews; no review state is written to the database.
const reviewKey = randomBytes(32);
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.desired_music_acquisition_review_changed_bdf1664d22"),
    409
  );
const token = (review: Omit<MusicRenditionDesiredAcquisitionReview, "reviewToken">) =>
  createHmac("sha256", reviewKey).update(JSON.stringify(review)).digest("hex");
const runtimeDenied = "Music acquisition is disabled in the current runtime mode";

function qualityView(quality: MusicQualityEvidence) {
  return musicRenditionQualityViewSchema.parse({
    requireComplete: {
      value: quality.policy.requireComplete,
      source: quality.provenance.requireComplete.scopeType,
    },
    minFormatTier: {
      value: quality.policy.minFormatTier,
      source: quality.provenance.minFormatTier.scopeType,
    },
    ...(quality.policy.renditionTarget && quality.provenance.renditionTarget
      ? {
          renditionTarget: {
            value: quality.policy.renditionTarget,
            source: quality.provenance.renditionTarget.scopeType,
          },
        }
      : {}),
  });
}

/** Mirrors job admission without throwing so the review can explain a held state. */
async function accessReason(
  db: Db,
  runtime: MusicRenditionDesiredAcquisitionRuntime,
  actorUserId: string
) {
  const user = await db
    .selectFrom("users")
    .select(["role", "disabled_at"])
    .where("id", "=", actorUserId)
    .executeTakeFirst();
  if (!user || user.role !== "admin" || user.disabled_at !== null)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
  if (!(await runtime.authorizeDatabaseMutation(db, type))) return runtimeDenied;
  if (!(await runtime.authorizeAcquisition(db))) return runtimeDenied;
  return null;
}

async function read(
  db: Db,
  runtime: MusicRenditionDesiredAcquisitionRuntime,
  target: Target,
  actorUserId: string,
  trackId: string | undefined
): Promise<MusicRenditionDesiredAcquisitionReview> {
  const snapshot = await readMusicRenditionDesiredAssignment(db, target);
  const prepared = await captureMusicRenditionBinding(db, target);
  const { counts, unmappedTracks } = await readMusicRenditionTrackState(db, prepared);
  const unmapped = new Set(unmappedTracks.map((track) => track.id));
  // The default is the first unmapped track in edition order, independent of storage order.
  const next = [...unmappedTracks].sort(
    (a, b) =>
      a.discNumber - b.discNumber || a.trackNumber - b.trackNumber || a.id.localeCompare(b.id)
  )[0];
  const selected =
    trackId === undefined ? next : prepared.tracks.find((candidate) => candidate.id === trackId);
  if (trackId !== undefined && !selected)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_track_not_found_in_2c8dce5210"), 404);

  let reason: string | null = null;
  let reasonMessage: ApiMessageDescriptor | undefined;
  let desired: Awaited<ReturnType<typeof captureMusicDesiredRenditionBinding>> | null = null;
  if (snapshot.source !== "desired")
    { reason = "Save desired Music settings before acquiring a desired track"; reasonMessage = successDescriptor("successMessage.desired.musicSaveFirst"); }
  else if (!selected) { reason = "Every track in this slot is already mapped"; reasonMessage = successDescriptor("successMessage.desired.musicAllMapped"); }
  else if (!unmapped.has(selected.id))
    { reason = "This track is already mapped; deliberate replacement requires review"; reasonMessage = successDescriptor("successMessage.desired.musicTrackMapped"); }
  else {
    try {
      desired = await captureMusicDesiredRenditionBinding(db, {
        target,
        preparedBinding: prepared,
        track: selected,
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      { reason = "Desired Music settings conflict with the current slot; review the settings"; reasonMessage = successDescriptor("successMessage.desired.musicSlotConflict"); }
    }
  }

  const active = await db
    .selectFrom("jobs")
    .select("id")
    .where("type", "=", type)
    .where("resource_ref", "=", `music-rendition-desired:${target.representationId}`)
    .where("status", "in", ["queued", "running"])
    .orderBy("id")
    .limit(2)
    .execute();
  if (active.length > 1) throw conflict();
  if (!reason && active[0]) { reason = "A desired acquisition for this slot is already queued"; reasonMessage = successDescriptor("successMessage.desired.musicQueued"); }

  if (!reason) {
    // Execution re-proves every earlier receipt; the review only refuses states it cannot admit.
    const history = await db
      .selectFrom("soulseek_transfers")
      .select("state")
      .where("resource_ref", "=", `music-rendition-desired:${target.representationId}`)
      .limit(maxDesiredTransfers + 1)
      .execute();
    if (
      history.length > maxDesiredTransfers ||
      history.some((row) => !["completed", "needs_review", "imported"].includes(row.state))
    )
      { reason = "An earlier desired transfer for this slot is unfinished or failed; review it first"; reasonMessage = successDescriptor("successMessage.desired.musicTransferUnsettled"); }
  }
  if (!reason && desired) {
    const excluded = await new AcquisitionExclusionRepository(db).find({
      resourceRef: `album:${target.albumIdentityId}`,
      representationSlot: desired.profileSlotKey,
      domain: "music",
    });
    if (excluded) { reason = "Acquisition is excluded for this Music representation"; reasonMessage = successDescriptor("successMessage.desired.musicExcluded"); }
  }
  const denied = await accessReason(db, runtime, actorUserId);
  if (reason === null && denied !== null) reasonMessage = successDescriptor("successMessage.desired.musicAcquisitionDenied");
  reason ??= denied;

  const review = {
    version: 1 as const,
    actorUserId,
    target,
    track: selected
      ? {
          id: selected.id,
          discNumber: selected.discNumber,
          trackNumber: selected.trackNumber,
          title: selected.title,
        }
      : null,
    preparedRevision: prepared.revision,
    desiredRevision: desired?.revision ?? null,
    root: desired
      ? { id: desired.root.id, label: desired.root.label }
      : { id: prepared.root.id, label: prepared.root.label },
    audioGoal: desired?.audioGoal ?? prepared.audioGoal,
    quality: qualityView(desired?.quality ?? prepared.quality),
    tracks: { total: counts.total, unmapped: counts.unmapped },
    activeJobId: active[0]?.id ?? null,
    access: { canAcquire: reason === null && desired !== null, reason },
  };
  return musicRenditionDesiredAcquisitionReviewSchema.parse({
    ...review,
    reviewToken: token(review),
    access: { ...review.access, reasonMessage },
  });
}

export async function reviewMusicRenditionDesiredAcquisition(
  db: Db,
  runtime: MusicRenditionDesiredAcquisitionRuntime,
  rawTarget: unknown,
  actorUserId: string,
  trackId?: string
) {
  const target = musicRenditionAcquisitionTargetSchema.safeParse(rawTarget);
  if (
    !target.success ||
    !z.string().uuid().safeParse(actorUserId).success ||
    (trackId !== undefined && !z.string().uuid().safeParse(trackId).success)
  )
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.invalid_desired_music_acquisition_target_6a0afe75ca"),
      400
    );
  try {
    if (db.isTransaction) {
      if (!(await hasConsistentReadIsolation(db))) throw conflict();
      return await read(db, runtime, target.data, actorUserId, trackId);
    }
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute((trx) => read(trx, runtime, target.data, actorUserId, trackId));
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof MusicRenditionDesiredAssignmentError)
      throw error.statusCode === 404
        ? new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_rendition_not_found_8685870854"), 404)
        : conflict();
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (["40001", "40P01", "55P03", "SQLITE_BUSY"].includes(code)) throw conflict();
    throw error;
  }
}

/** Confirms exactly one reviewed track; durable admission re-proves every fence under its write. */
export async function confirmMusicRenditionDesiredAcquisition(
  db: Db,
  runtime: MusicRenditionDesiredAcquisitionRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawChange: unknown,
  correlationId: string
) {
  if (db.isTransaction) throw conflict();
  const target = musicRenditionAcquisitionTargetSchema.safeParse(rawTarget);
  const change = musicRenditionDesiredAcquisitionConfirmSchema.safeParse(rawChange);
  if (!target.success || !change.success || target.data.editionId !== change.data.editionId)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.invalid_desired_music_acquisition_confirmation_3814124f95"),
      400
    );
  const current = await reviewMusicRenditionDesiredAcquisition(
    db,
    runtime,
    target.data,
    actorUserId,
    change.data.trackId
  );
  if (
    current.track?.id !== change.data.trackId ||
    current.preparedRevision !== change.data.expectedPreparedRevision ||
    current.desiredRevision !== change.data.expectedDesiredRevision ||
    !timingSafeEqual(
      Buffer.from(current.reviewToken, "hex"),
      Buffer.from(change.data.reviewToken, "hex")
    )
  )
    throw conflict();
  if (!current.access.canAcquire)
    throw current.access.reason === runtimeDenied
      ? new AppError(ErrorCode.EFFECT_DENIED, runtimeDenied, 503)
      : new AppError(
          ErrorCode.CONFLICT,
          current.access.reason ?? "Desired Music acquisition is unavailable",
          409
        );
  const queued = await enqueueMusicRenditionDesiredAcquisition(
    db,
    runtime,
    {
      version: 2,
      actorUserId,
      target: current.target,
      trackId: change.data.trackId,
      expectedPreparedRevision: change.data.expectedPreparedRevision,
      expectedDesiredRevision: change.data.expectedDesiredRevision,
    },
    correlationId
  );
  return musicRenditionDesiredAcquisitionQueuedSchema.parse({
    version: 1,
    target: current.target,
    trackId: change.data.trackId,
    jobId: queued.id,
    disposition: queued.disposition === "queued" ? "queued" : "already_queued",
  });
}

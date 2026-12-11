import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  musicRenditionAcquisitionConfirmSchema,
  musicRenditionAcquisitionQueuedSchema,
  musicRenditionAcquisitionReviewSchema,
  musicRenditionAcquisitionTargetSchema,
  musicRenditionQualityViewSchema,
  type MusicRenditionAcquisitionReview,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, type Db } from "@mediarr/database";
import { captureMusicRenditionBinding, readMusicRenditionTrackState } from "@mediarr/soulseek";
import {
  assertMusicRenditionAcquisitionAccess,
  MusicRenditionDesiredReviewRequiredError,
  enqueueMusicRenditionAcquisition,
  type MusicRenditionAcquisitionRuntime,
} from "./musicRenditionAcquisition.js";

type Target = z.infer<typeof musicRenditionAcquisitionTargetSchema>;
// Restarting the server invalidates outstanding reviews; no review state is written to the database.
const reviewKey = randomBytes(32);
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.music_acquisition_review_changed_reload_b4f02abdf9"),
    409
  );
const token = (review: Omit<MusicRenditionAcquisitionReview, "reviewToken">) =>
  createHmac("sha256", reviewKey).update(JSON.stringify(review)).digest("hex");

async function read(
  db: Db,
  runtime: MusicRenditionAcquisitionRuntime,
  target: Target,
  actorUserId: string
): Promise<MusicRenditionAcquisitionReview> {
  const binding = await captureMusicRenditionBinding(db, target);
  const { counts } = await readMusicRenditionTrackState(db, binding);
  let access: MusicRenditionAcquisitionReview["access"] = { canAcquire: true, reason: null };
  try {
    await assertMusicRenditionAcquisitionAccess(db, runtime, {
      version: 1,
      actorUserId,
      target,
      expectedBindingRevision: binding.revision,
    });
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    if (error instanceof MusicRenditionDesiredReviewRequiredError)
      access = { canAcquire: false, reason: error.message };
    else if (error.code === ErrorCode.EFFECT_DENIED)
      access = {
        canAcquire: false,
        reason: "Music acquisition is disabled in the current runtime mode",
      };
    else if (error.code === ErrorCode.CONFLICT)
      access = {
        canAcquire: false,
        reason: "Acquisition is excluded for this Music representation",
      };
    else throw error;
  }
  if (access.canAcquire && counts.unmapped === 0)
    access = {
      canAcquire: false,
      reason: "This representation has no unmapped tracks; registered missing files require review",
    };
  const quality = binding.quality;
  const review = {
    version: 1 as const,
    actorUserId,
    target,
    bindingRevision: binding.revision,
    slotKey: binding.slotKey,
    root: { id: binding.root.id, label: binding.root.label },
    audioGoal: binding.audioGoal,
    quality: musicRenditionQualityViewSchema.parse({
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
    }),
    tracks: counts,
    access,
  };
  return musicRenditionAcquisitionReviewSchema.parse({ ...review, reviewToken: token(review) });
}

export async function reviewMusicRenditionAcquisition(
  db: Db,
  runtime: MusicRenditionAcquisitionRuntime,
  rawTarget: unknown,
  actorUserId: string
) {
  const target = musicRenditionAcquisitionTargetSchema.safeParse(rawTarget);
  if (!target.success || !z.string().uuid().safeParse(actorUserId).success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_acquisition_target_32bf6786d3"), 400);
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db))) throw conflict();
    return read(db, runtime, target.data, actorUserId);
  }
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => read(trx, runtime, target.data, actorUserId));
}

export async function confirmMusicRenditionAcquisition(
  db: Db,
  runtime: MusicRenditionAcquisitionRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawChange: unknown,
  correlationId: string
) {
  if (db.isTransaction) throw conflict();
  const target = musicRenditionAcquisitionTargetSchema.safeParse(rawTarget);
  const change = musicRenditionAcquisitionConfirmSchema.safeParse(rawChange);
  if (!target.success || !change.success || target.data.editionId !== change.data.editionId)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_acquisition_confirmation_f7c839945f"), 400);
  const current = await reviewMusicRenditionAcquisition(db, runtime, target.data, actorUserId);
  if (
    current.bindingRevision !== change.data.expectedBindingRevision ||
    !timingSafeEqual(
      Buffer.from(current.reviewToken, "hex"),
      Buffer.from(change.data.reviewToken, "hex")
    )
  )
    throw conflict();
  if (!current.access.canAcquire)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      current.access.reason ?? "Music acquisition is unavailable",
      503
    );
  const queued = await enqueueMusicRenditionAcquisition(
    db,
    runtime,
    {
      version: 1,
      actorUserId,
      target: current.target,
      expectedBindingRevision: current.bindingRevision,
    },
    correlationId,
    async (transaction) => {
      const admitted = await read(transaction, runtime, current.target, actorUserId);
      if (
        admitted.bindingRevision !== change.data.expectedBindingRevision ||
        !timingSafeEqual(
          Buffer.from(admitted.reviewToken, "hex"),
          Buffer.from(change.data.reviewToken, "hex")
        )
      )
        throw conflict();
    }
  );
  return musicRenditionAcquisitionQueuedSchema.parse({
    version: 1,
    target: current.target,
    jobId: queued.id,
    disposition: queued.disposition === "queued" ? "queued" : "already_queued",
  });
}

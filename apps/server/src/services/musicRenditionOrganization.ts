import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { lstat } from "node:fs/promises";
import {
  AppError,
  ErrorCode,
  musicRenditionOrganizationTargetSchema,
  musicRenditionOrganizationReviewSchema,
  musicRenditionOrganizationConfirmSchema,
  musicRenditionOrganizationAckSchema,
  musicRenditionOrganizationHistorySchema,
  musicRenditionOrganizationOperationSchema,
  musicRenditionOrganizationCancelAckSchema,
  musicRenditionOrganizationCancelSchema,
  type MusicRenditionOrganizationTarget,
  type MusicRenditionOrganizationReview,
} from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { withMusicRepresentationFileWrite } from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import {
  isWithin,
  MusicRenameProofConflict,
  readMusicReceiptChain,
  sourceContentSnapshot,
  verifyTargetContainment,
} from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import { RenameOperationsService } from "./renameOperations.js";
import type { RenameEvidence } from "./renameEvidence.js";
import { RenditionAlreadyOrganized } from "./renameEvidence.js";
import {
  parseMusicRenameEvidence,
  renditionRenameTarget,
  readMusicRenameJournal,
} from "./musicRenameEvidence.js";

async function operation(db: Db, target: MusicRenditionOrganizationTarget, planId: string) {
  const row = await db
    .selectFrom("rename_operations")
    .select(["status", "actor_id", "updated_at", text("payload", 128000).as("payload")])
    .where("plan_id", "=", planId)
    .where("file_asset_id", "=", target.fileAssetId)
    .where("resource_ref", "=", `album:${target.albumIdentityId}`)
    .executeTakeFirst();
  if (!row?.payload) throw conflict();
  const evidence = parseMusicRenameEvidence(row.payload);
  if (
    evidence.plan.id !== planId ||
    JSON.stringify(renditionRenameTarget(evidence)) !== JSON.stringify(target)
  )
    throw conflict();
  return { row, evidence };
}
async function completedTarget(db: Db, evidence: RenameEvidence) {
  const steps = await readMusicRenameJournal(db, evidence, true);
  const entry = evidence.files[0]!;
  const receipts = steps.filter(
    (step) => step.target_path === entry.targetPath && step.targetReceipt
  );
  if (receipts.length !== 1) throw conflict();
  const receipt = receipts[0]!.targetReceipt!;
  if (
    receipt.sha256 !== entry.sha256 ||
    receipt.sizeBytes !== entry.sizeBytes ||
    receipt.deviceId !== entry.deviceId ||
    receipt.inode !== entry.inode ||
    !(await verifyTargetContainment(entry.targetContainment))
  )
    throw conflict();
  const snapshot = await sourceContentSnapshot(entry.targetPath, {
    deviceId: receipt.deviceId,
    inode: receipt.inode,
    type: "file",
    sizeBytes: receipt.sizeBytes,
  });
  if (snapshot.sha256 !== receipt.sha256 || snapshot.identity.linkCount !== 1) throw conflict();
  return steps;
}
async function intactCancellationSource(evidence: RenameEvidence) {
  for (const file of evidence.files) {
    const source = await sourceContentSnapshot(file.sourcePath);
    if (
      source.identity.deviceId !== file.deviceId ||
      source.identity.inode !== file.inode ||
      source.sha256 !== file.sha256
    )
      return false;
    const destination = await lstat(file.targetPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (destination) return false;
  }
  return true;
}

// Outstanding operator reviews expire on process restart; no review rows are persisted.
const reviewKey = randomBytes(32);
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.rendition_organization_changed_review_the_9d49cc4d49"), 409);
const scope = (target: MusicRenditionOrganizationTarget) => ({
  albumId: target.albumIdentityId,
  editionId: target.editionId,
  representationId: target.representationId,
  trackId: target.trackId,
  fileAssetId: target.fileAssetId,
});
const text = (column: string, max: number) =>
  sql<
    string | null
  >`case when length(${sql.ref(column)}) <= ${max} then ${sql.ref(column)} else null end`;
async function lookup(db: Db, target: MusicRenditionOrganizationTarget) {
  const row = await db
    .selectFrom("music_representation_files as m")
    .innerJoin("music_representations as r", "r.id", "m.representation_id")
    .innerJoin("tracks as t", "t.id", "m.track_id")
    .innerJoin("album_editions as e", "e.id", "m.edition_id")
    .innerJoin("root_folders as root", "root.id", "r.root_folder_id")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select([
      "root.id as rootId",
      "root.domain",
      text("root.label", 64).as("rootLabel"),
      text("root.path", 8192).as("rootPath"),
      text("f.path", 8192).as("filePath"),
      text("r.slot_key", 32).as("slotKey"),
    ])
    .where("m.representation_id", "=", target.representationId)
    .where("m.edition_id", "=", target.editionId)
    .where("r.edition_id", "=", target.editionId)
    .where("t.album_edition_id", "=", target.editionId)
    .where("e.album_group_identity_id", "=", target.albumIdentityId)
    .where("m.track_id", "=", target.trackId)
    .where("m.file_asset_id", "=", target.fileAssetId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.rendition_track_was_not_found_770135381e"), 404);
  if (
    row.domain !== "music" ||
    !row.rootPath ||
    !row.filePath ||
    !row.rootLabel ||
    !row.slotKey ||
    !isWithin(path.resolve(row.rootPath), path.resolve(row.filePath))
  )
    throw conflict();
  return row;
}
function relative(root: string, file: string) {
  const value = path.relative(path.resolve(root), path.resolve(file)).split(path.sep).join("/");
  if (!value || value === ".." || value.startsWith("../") || path.isAbsolute(value))
    throw conflict();
  return value;
}
type Reviewed = { view: MusicRenditionOrganizationReview; evidence: RenameEvidence | null };
async function assertActor(db: Db, actorId: string) {
  let query = db.selectFrom("users").select(["role", "disabled_at"]).where("id", "=", actorId);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare();
  const actor = await query.executeTakeFirst();
  if (actor?.role !== "admin" || actor.disabled_at !== null)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_review_is_required_c9186aa8cc"), 403);
}
async function read(
  db: Db,
  runtime: Runtime,
  target: MusicRenditionOrganizationTarget,
  actorId: string
): Promise<Reviewed> {
  await assertActor(db, actorId);
  const row = await lookup(db, target);
  const basic = {
    version: 1 as const,
    actorUserId: actorId,
    target,
    slotKey: row.slotKey!,
    root: { id: row.rootId, label: row.rootLabel! },
    currentRelativePath: relative(row.rootPath!, row.filePath!),
  };
  let evidence: RenameEvidence;
  try {
    const chain = await readMusicReceiptChain(db, target.fileAssetId, {
      scope: {
        version: 2,
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        representationId: target.representationId,
        trackId: target.trackId,
      },
    });
    if (!chain) throw conflict();
    evidence = await new RenameOperationsService(db, {
      ...runtime,
      effectBroker: runtime.effectBrokerForDatabase(db),
    }).evidence.reviewRendition(target);
  } catch (error) {
    if (error instanceof RenditionAlreadyOrganized) {
      await assertActor(db, actorId);
      if (JSON.stringify(await lookup(db, target)) !== JSON.stringify(row)) throw conflict();
      return {
        evidence: null,
        view: musicRenditionOrganizationReviewSchema.parse({
          ...basic,
          status: "unchanged",
          proposedRelativePath: basic.currentRelativePath,
          reviewToken: null,
          access: { canOrganize: false, reason: "This track is already organized." },
        }),
      };
    }
    if (
      !(error instanceof MusicRenameProofConflict) &&
      !(error instanceof AppError && error.statusCode === 409)
    )
      throw error;
    return {
      evidence: null,
      view: musicRenditionOrganizationReviewSchema.parse({
        ...basic,
        status: "needs_review",
        proposedRelativePath: null,
        reviewToken: null,
        access: {
          canOrganize: false,
          reason: "Current import, naming and exclusive ownership evidence is required.",
        },
      }),
    };
  }
  const grant = await runtime
    .effectBrokerForDatabase(db)
    .authorize("FILESYSTEM_DESTRUCTIVE", "library.rename");
  await assertActor(db, actorId);
  if (JSON.stringify(await lookup(db, target)) !== JSON.stringify(row)) throw conflict();
  const canOrganize = grant.granted && process.platform === "linux";
  const preview = {
    ...basic,
    status: "ready" as const,
    proposedRelativePath: relative(row.rootPath!, evidence.files[0]!.targetPath),
    access: {
      canOrganize,
      reason: canOrganize ? null : "Current runtime mode does not permit folder organization.",
    },
  };
  const reviewToken = createHmac("sha256", reviewKey)
    .update(JSON.stringify([preview, evidence.token]))
    .digest("hex");
  return {
    evidence,
    view: musicRenditionOrganizationReviewSchema.parse({ ...preview, reviewToken }),
  };
}
export async function reviewMusicRenditionOrganization(
  db: Db,
  runtime: Runtime,
  rawTarget: unknown,
  actorId: string
) {
  if (db.isTransaction) throw conflict();
  return (await read(db, runtime, musicRenditionOrganizationTargetSchema.parse(rawTarget), actorId))
    .view;
}
export async function confirmMusicRenditionOrganization(
  db: Db,
  runtime: Runtime,
  rawTarget: unknown,
  actorId: string,
  rawChange: unknown
) {
  if (db.isTransaction) throw conflict();
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const change = musicRenditionOrganizationConfirmSchema.parse(rawChange);
  if (change.editionId !== target.editionId || change.fileAssetId !== target.fileAssetId)
    throw conflict();
  const reviewed = await read(db, runtime, target, actorId);
  if (
    !reviewed.evidence ||
    !reviewed.view.reviewToken ||
    !reviewed.view.access.canOrganize ||
    !timingSafeEqual(
      Buffer.from(reviewed.view.reviewToken, "hex"),
      Buffer.from(change.reviewToken, "hex")
    )
  )
    throw conflict();
  const evidence = structuredClone(reviewed.evidence);
  const register = async (trx: Db) =>
    withMusicRepresentationFileWrite(trx, scope(target), async (admitted) => {
      await assertActor(admitted, actorId);
      const current = await lookup(admitted, target);
      if (
        current.rootId !== reviewed.view.root.id ||
        current.rootLabel !== reviewed.view.root.label ||
        current.slotKey !== reviewed.view.slotKey ||
        relative(current.rootPath!, current.filePath!) !== reviewed.view.currentRelativePath
      )
        throw conflict();
      const service = new RenameOperationsService(admitted, {
        ...runtime,
        effectBroker: runtime.effectBrokerForDatabase(admitted),
      });
      const planId = await service.prepareRendition(target, evidence.token, actorId, evidence);
      const operation = await admitted
        .selectFrom("rename_operations")
        .select(["actor_id", "status"])
        .where("plan_id", "=", planId)
        .executeTakeFirst();
      if (
        !operation ||
        operation.actor_id !== actorId ||
        !["planned", "executing"].includes(operation.status)
      )
        throw conflict();
      if (
        await admitted
          .selectFrom("jobs")
          .select("id")
          .where("type", "=", "library.rename")
          .where("idempotency_key", "=", planId)
          .where("status", "not in", ["queued", "running"])
          .executeTakeFirst()
      )
        throw conflict();
      const job = await new JobEngine(admitted).enqueueInTransaction(
        admitted,
        "library.rename",
        { planId },
        {
          correlationId: planId,
          resourceRef: `album:${target.albumIdentityId}`,
          idempotencyKey: planId,
          maxAttempts: 1,
        }
      );
      const exact = await admitted
        .selectFrom("jobs")
        .select("id")
        .where("id", "=", job.id)
        .where("type", "=", "library.rename")
        .where("payload", "=", JSON.stringify({ planId }))
        .where("resource_ref", "=", `album:${target.albumIdentityId}`)
        .where("correlation_id", "=", planId)
        .where("status", "in", ["queued", "running"])
        .where("cancel_requested", "=", 0)
        .executeTakeFirst();
      if (!exact) throw conflict();
      await service.prepareRendition(target, evidence.token, actorId, evidence);
      await assertActor(admitted, actorId);
      return musicRenditionOrganizationAckSchema.parse({
        version: 1,
        target,
        planId,
        jobId: job.id,
      });
    });
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction).execute(
    register
  );
}

export async function musicRenditionOrganizationHistory(
  db: Db,
  runtime: Runtime,
  rawTarget: unknown,
  actorId: string
) {
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  await assertActor(db, actorId);
  await lookup(db, target);
  const result = await new RenameOperationsService(db, runtime).listRendition(target);
  const grant = await runtime.authorizeDatabaseMutation(db, "library.rename");
  const operations = [];
  for (const row of result.operations) {
    let canRecover = false;
    let canCancel = false;
    if (grant && ["metadata_pending", "needs_review", "executing"].includes(row.status)) {
      try {
        const stored = await operation(db, target, row.planId);
        await completedTarget(db, stored.evidence);
        canRecover = true;
      } catch {
        canRecover = false;
      }
    }
    if (grant && ["planned", "needs_review"].includes(row.status)) {
      try {
        const stored = await operation(db, target, row.planId);
        canCancel = await intactCancellationSource(stored.evidence);
      } catch {
        canCancel = false;
      }
    }
    const file = row.files[0]!;
    operations.push({
      planId: row.planId,
      status: row.status,
      currentRelativePath: relative(row.rootPath, file.sourcePath),
      proposedRelativePath: relative(row.rootPath, file.targetPath),
      canRecover,
      canCancel,
      error: row.error,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }
  await assertActor(db, actorId);
  return musicRenditionOrganizationHistorySchema.parse({ version: 1, target, operations });
}

export async function cancelMusicRenditionOrganization(
  db: Db,
  runtime: Runtime,
  rawTarget: unknown,
  actorId: string,
  rawChange: unknown
) {
  if (db.isTransaction) throw conflict();
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const change = musicRenditionOrganizationCancelSchema.parse(rawChange);
  if (change.expectedActorUserId !== actorId)
    throw new AppError(
      ErrorCode.FORBIDDEN,
      applicationMessage("apiMessage.cancellation_actor_changed_review_the_33ef04999f"),
      403
    );
  if (change.editionId !== target.editionId || change.fileAssetId !== target.fileAssetId)
    throw conflict();
  await assertActor(db, actorId);
  await lookup(db, target);
  await operation(db, target, change.planId);
  const result = await new RenameOperationsService(db, runtime).cancel(
    change.planId,
    actorId,
    target
  );
  return musicRenditionOrganizationCancelAckSchema.parse({
    version: 1,
    target,
    planId: result.planId,
    status: result.status,
  });
}

export async function recoverMusicRenditionOrganization(
  db: Db,
  runtime: Runtime,
  rawTarget: unknown,
  actorId: string,
  rawChange: unknown
) {
  if (db.isTransaction) throw conflict();
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const change = musicRenditionOrganizationOperationSchema.parse(rawChange);
  if (change.editionId !== target.editionId || change.fileAssetId !== target.fileAssetId)
    throw conflict();
  await assertActor(db, actorId);
  await lookup(db, target);
  const seed = await operation(db, target, change.planId);
  if (!["metadata_pending", "needs_review", "executing"].includes(seed.row.status))
    throw conflict();
  const journal = await completedTarget(db, seed.evidence);
  return db.transaction().execute((trx) =>
    withMusicRepresentationFileWrite(trx, scope(target), async (admitted) => {
      await assertActor(admitted, actorId);
      await lookup(admitted, target);
      const current = await operation(admitted, target, change.planId);
      if (
        JSON.stringify(current) !== JSON.stringify(seed) ||
        JSON.stringify(await readMusicRenameJournal(admitted, current.evidence, true)) !==
          JSON.stringify(journal)
      )
        throw conflict();
      if (!(await runtime.authorizeDatabaseMutation(admitted, "library.rename")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.organization_metadata_recovery_is_disabled_9b35593a04"),
          503
        );
      const payload = { planId: change.planId, actorUserId: actorId };
      const resourceRef = `album:${target.albumIdentityId}`;
      const previous = await admitted
        .selectFrom("jobs")
        .select(["id", "status", "cancel_requested"])
        .where("type", "=", "library.rename-recover")
        .where("resource_ref", "=", resourceRef)
        .where("payload", "=", JSON.stringify(payload))
        .orderBy("queued_at", "desc")
        .limit(1)
        .executeTakeFirst();
      let jobId: string;
      if (previous && ["queued", "running"].includes(previous.status)) {
        if (previous.cancel_requested !== 0) throw conflict();
        jobId = previous.id;
      } else {
        const job = await new JobEngine(admitted).enqueueInTransaction(
          admitted,
          "library.rename-recover",
          payload,
          {
            correlationId: change.planId,
            resourceRef,
            idempotencyKey: `rendition-recover:${change.planId}:${actorId}:${current.row.updated_at}:${previous?.id ?? "first"}`,
            maxAttempts: 1,
          }
        );
        jobId = job.id;
      }
      await assertActor(admitted, actorId);
      if (!(await runtime.authorizeDatabaseMutation(admitted, "library.rename")))
        throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.organization_metadata_recovery_changed_112ac7231d"), 503);
      return musicRenditionOrganizationAckSchema.parse({
        version: 1,
        target,
        planId: change.planId,
        jobId,
      });
    })
  );
}

import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  AppError,
  ErrorCode,
  musicRenditionOrganizationTargetSchema,
  musicRenditionTagCopyApplySchema,
  musicRenditionTagCopyReviewQuerySchema,
  musicRenditionTagCopyReviewSchema,
  musicRenditionTagCopyAckSchema,
  musicTitleCopyAckSchema,
  musicRenditionTagCopyOperationQuerySchema,
  musicRenditionTagCopyRecoverySchema,
  musicRenditionTagCopyRetirementApplySchema,
  musicRenditionTagCopyRetirementReviewSchema,
  musicRenditionTagCopyHistorySchema,
} from "@mediarr/contracts";
import path from "node:path";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { StagedDerivationJournal } from "@mediarr/storage";
import { getMusicRenditionAudioReview, readMusicTrackFileEvidence } from "./musicTrackFiles.js";
import {
  getMusicTitleCopyPreview,
  queueMusicTitleCopy,
  queueMusicTitleCopyRecovery,
  readMusicTitleCopyBindings,
  readMusicTitleCopyCandidate,
  type CopyRuntime,
} from "./musicTitleCopy.js";
import { withMusicRenditionStageReview } from "./musicRenditionStageOwnership.js";
import {
  readMusicTitleCopyRetirementCandidate,
  queueMusicTitleCopyRetirement,
} from "./musicTitleCopyRetirement.js";

async function admin(db: Db, actorUserId: string) {
  if (
    !(await db
      .selectFrom("users")
      .select("id")
      .where("id", "=", actorUserId)
      .where("role", "=", "admin")
      .where("disabled_at", "is", null)
      .executeTakeFirst())
  )
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
}
const reader = (db: Db) =>
  new StagedDerivationJournal(db, {
    guardWrite: async () => {
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.read_only_copy_review_cdeb1562ea"), 409);
    },
  });
async function operation(db: Db, rawTarget: unknown, rawSelection: unknown, actorUserId: string) {
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const selected = musicRenditionTagCopyOperationQuerySchema.parse(rawSelection);
  if (target.editionId !== selected.editionId || target.fileAssetId !== selected.fileAssetId)
    throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.tag_copy_selection_changed_fc97f2605b"), 409);
  const row = await reader(db).read(selected.derivationId);
  const bindings = readMusicTitleCopyBindings(row.intent);
  const request = bindings.request;
  if (
    bindings.version !== 2 ||
    request.version !== 2 ||
    request.albumId !== target.albumIdentityId ||
    request.editionId !== target.editionId ||
    request.representationId !== target.representationId ||
    request.trackId !== target.trackId ||
    request.fileId !== target.fileAssetId ||
    row.id !== `flac-title-${request.token}` ||
    row.source_file_asset_id !== target.fileAssetId ||
    row.resource_ref !== `album:${target.albumIdentityId}`
  )
    throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.tag_copy_operation_scope_changed_3a20e893d4"), 409);
  return {
    target,
    row,
    request,
    input: {
      albumId: request.albumId,
      editionId: request.editionId,
      representationId: request.representationId,
      trackId: request.trackId,
      fileId: request.fileId,
      mode: request.mode,
      actorUserId,
    },
  };
}

export async function getMusicRenditionTagCopyRetirementReview(
  db: Db,
  runtime: CopyRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawSelection: unknown
) {
  const read = async (trx: Db) => {
    await admin(trx, actorUserId);
    const selected = await operation(trx, rawTarget, rawSelection, actorUserId);
    const preview = await withMusicRenditionStageReview(
      trx,
      {
        request: selected.request,
        purpose: "retirement",
        actorUserId,
        assertCurrent: (tx) => admin(tx, actorUserId),
      },
      async (tx) => {
        const evidence = await readMusicTrackFileEvidence(
          tx,
          runtime,
          selected.input,
          selected.row.id
        );
        return (
          await readMusicTitleCopyRetirementCandidate(tx, runtime, {
            ...selected.input,
            derivationId: selected.row.id,
            expectedRevision: evidence.revision,
          })
        ).dto;
      }
    );
    return musicRenditionTagCopyRetirementReviewSchema.parse({
      version: 1,
      actorUserId,
      target: selected.target,
      mode: selected.request.mode,
      preview,
    });
  };
  if (db.isTransaction) return read(db);
  const tx = db.transaction();
  return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(read);
}

export async function queueMusicRenditionTagCopyRecovery(
  db: Db,
  runtime: CopyRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawChange: unknown,
  correlationId: string
) {
  const change = musicRenditionTagCopyRecoverySchema.parse(rawChange);
  if (change.expectedActorUserId !== actorUserId)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.tag_copy_actor_changed_4a1d717811"), 403);
  const selected = await operation(
    db,
    rawTarget,
    {
      editionId: change.editionId,
      fileAssetId: change.fileAssetId,
      derivationId: change.derivationId,
    },
    actorUserId
  );
  const ack = musicTitleCopyAckSchema.parse(
    await queueMusicTitleCopyRecovery(db, runtime, {
      ...selected.input,
      derivationId: change.derivationId,
      correlationId,
    })
  );
  return musicRenditionTagCopyAckSchema.parse({
    version: 1,
    target: selected.target,
    mode: selected.request.mode,
    derivationId: ack.derivationId,
    jobId: ack.jobId,
    disposition: ack.disposition,
  });
}

export async function queueMusicRenditionTagCopyRetirement(
  db: Db,
  runtime: CopyRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawChange: unknown,
  correlationId: string
) {
  const change = musicRenditionTagCopyRetirementApplySchema.parse(rawChange);
  if (change.expectedActorUserId !== actorUserId)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.tag_copy_actor_changed_4a1d717811"), 403);
  const selected = await operation(
    db,
    rawTarget,
    {
      editionId: change.editionId,
      fileAssetId: change.fileAssetId,
      derivationId: change.derivationId,
    },
    actorUserId
  );
  const ack = musicTitleCopyAckSchema.parse(
    await queueMusicTitleCopyRetirement(db, runtime, {
      ...selected.input,
      derivationId: change.derivationId,
      expectedRevision: change.expectedRevision,
      revision: change.revision,
      token: change.token,
      correlationId,
    })
  );
  return musicRenditionTagCopyAckSchema.parse({
    version: 1,
    target: selected.target,
    mode: selected.request.mode,
    derivationId: ack.derivationId,
    jobId: ack.jobId,
    disposition: ack.disposition,
  });
}

export async function getMusicRenditionTagCopyHistory(
  db: Db,
  runtime: CopyRuntime,
  rawTarget: unknown,
  actorUserId: string
) {
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const read = async (trx: Db) => {
    await getMusicRenditionAudioReview(trx, runtime, target, actorUserId);
    const ids = await trx
      .selectFrom("staged_derivations")
      .select("id")
      .where("source_file_asset_id", "=", target.fileAssetId)
      .where("resource_ref", "=", `album:${target.albumIdentityId}`)
      .where("kind", "in", ["flac_tags", "mp3_tags"])
      .orderBy(sql`active_source_file_asset_id is null`, "asc")
      .orderBy("updated_at", "desc")
      .orderBy("id")
      .limit(20)
      .execute();
    const operations = [];
    for (const { id } of ids) {
      const selected = await operation(
        trx,
        target,
        { editionId: target.editionId, fileAssetId: target.fileAssetId, derivationId: id },
        actorUserId
      );
      const row = selected.row;
      let canRecover = false,
        canRetire = false;
      if (
        ["planned", "copying", "copied", "mutating", "sealed", "needs_review"].includes(
          row.phase
        ) &&
        !row.derived_file_asset_id &&
        !row.placement_plan
      ) {
        try {
          const view = await getMusicRenditionTagCopyRetirementReview(
            trx,
            runtime,
            target,
            actorUserId,
            { editionId: target.editionId, fileAssetId: target.fileAssetId, derivationId: id }
          );
          canRetire = view.preview.status === "ready";
        } catch {
          /* A history row is not retirement authority. */
        }
      }
      if (
        process.platform === "linux" &&
        selected.request.actorUserId === actorUserId &&
        ["placing", "metadata_pending", "needs_review"].includes(row.phase) &&
        row.sealed_evidence &&
        row.placement_plan &&
        !row.derived_file_asset_id
      ) {
        try {
          canRecover = await withMusicRenditionStageReview(
            trx,
            {
              request: selected.request,
              purpose: "recovery",
              actorUserId,
              assertCurrent: (tx) => admin(tx, actorUserId),
            },
            async (tx) => {
              const candidate = await readMusicTitleCopyCandidate(
                tx,
                runtime,
                selected.request,
                id,
                { sealed: true }
              );
              return (
                candidate.dto.status === "ready" &&
                candidate.data.revision === selected.request.expectedRevision
              );
            }
          );
        } catch {
          /* The guarded worker must still verify sealed placement receipts. */
        }
      }
      const derived = row.derived_file_asset_id
        ? await trx
            .selectFrom("file_assets")
            .select("path")
            .where("id", "=", row.derived_file_asset_id)
            .where(
              isPostgresDb(trx) ? sql`octet_length(path)` : sql`length(cast(path as blob))`,
              "<=",
              8192
            )
            .executeTakeFirst()
        : null;
      operations.push({
        derivationId: id,
        mode: selected.request.mode,
        status: row.phase,
        revision: row.revision,
        originalRetained: true,
        derivedFileId: row.derived_file_asset_id,
        derivedFileName: derived ? path.basename(derived.path.replaceAll("\\", "/")) : null,
        canRecover,
        canRetire,
      });
    }
    await admin(trx, actorUserId);
    return musicRenditionTagCopyHistorySchema.parse({
      version: 1,
      actorUserId,
      target,
      operations,
    });
  };
  if (db.isTransaction) return read(db);
  const tx = db.transaction();
  return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(read);
}

function selection(rawTarget: unknown, rawSelection: unknown, actorUserId: string) {
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const selected = musicRenditionTagCopyReviewQuerySchema.parse(rawSelection);
  if (target.editionId !== selected.editionId || target.fileAssetId !== selected.fileAssetId)
    throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.tag_copy_selection_changed_fc97f2605b"), 409);
  return {
    target,
    input: {
      albumId: target.albumIdentityId,
      editionId: target.editionId,
      trackId: target.trackId,
      fileId: target.fileAssetId,
      representationId: target.representationId,
      actorUserId,
      mode: selected.mode,
      expectedRevision: selected.expectedRevision,
    },
  };
}
export async function getMusicRenditionTagCopyReview(
  db: Db,
  runtime: CopyRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawSelection: unknown
) {
  const { target, input } = selection(rawTarget, rawSelection, actorUserId);
  const read = async (trx: Db) => {
    await getMusicRenditionAudioReview(trx, runtime, target, actorUserId);
    const preview = await getMusicTitleCopyPreview(trx, runtime, input);
    return musicRenditionTagCopyReviewSchema.parse({ version: 1, actorUserId, target, preview });
  };
  if (db.isTransaction) return read(db);
  const tx = db.transaction();
  return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(read);
}
export async function queueMusicRenditionTagCopy(
  db: Db,
  runtime: CopyRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawChange: unknown,
  correlationId: string
) {
  const change = musicRenditionTagCopyApplySchema.parse(rawChange);
  if (change.expectedActorUserId !== actorUserId)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.tag_copy_actor_changed_review_19b71941de"), 403);
  const { target, input } = selection(
    rawTarget,
    {
      editionId: change.editionId,
      fileAssetId: change.fileAssetId,
      expectedRevision: change.expectedRevision,
      mode: change.mode,
    },
    actorUserId
  );
  const ack = musicTitleCopyAckSchema.parse(
    await queueMusicTitleCopy(db, runtime, {
      ...input,
      token: change.token,
      correlationId,
    })
  );
  return musicRenditionTagCopyAckSchema.parse({
    version: 1,
    target,
    derivationId: ack.derivationId,
    mode: change.mode,
    jobId: ack.jobId,
    disposition: ack.disposition,
  });
}

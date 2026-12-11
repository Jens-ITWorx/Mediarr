import { applicationMessage } from "@mediarr/contracts/api-messages";
import { successMessage } from "@mediarr/contracts/success-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { randomUUID } from "node:crypto";
import {
  beginVideoRootOverride,
  settleVideoRootOverride,
  withRepresentationWrite,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import { RenameOperationsService } from "./renameOperations.js";
import { RenamePreviewService } from "./renamePreview.js";
import type { Runtime } from "./runtime.js";
import {
  outstandingRenamePlan,
  rootMoveConflict,
  rootMoveDomain,
  resolveRootMoveTarget,
  type RootOverrideAction,
  rootMoveRowSelected,
} from "./rootMove.js";

type RootMoveRuntime = ConstructorParameters<typeof RenameOperationsService>[1] &
  Pick<Runtime, "effectBrokerForDatabase">;

export interface RootMoveBatchRequest {
  resourceRef: string;
  targetRootFolderId: string;
  files: { fileAssetId: string; token: string }[];
  actorUserId: string;
  override?: RootOverrideAction;
}

/** Recheck current transaction-bound authority immediately before writing root policy. */
async function authorizeRootPolicyWrite(db: Db, runtime: RootMoveRuntime): Promise<void> {
  const broker = runtime.effectBrokerForDatabase(db);
  for (const effect of ["FILESYSTEM_DESTRUCTIVE", "DB_MUTATE"] as const) {
    const grant = await broker.authorize(effect, effect === "FILESYSTEM_DESTRUCTIVE" ? "library.rename" : "library.root_override.apply");
    if (!grant.granted) {
      throw new AppError(ErrorCode.EFFECT_DENIED, {
        message: grant.reason,
        ...(grant.reasonMessage ? { displayMessage: grant.reasonMessage } : {}),
      }, 503, { mode: grant.mode, planOnly: grant.planOnly });
    }
  }
}

/**
 * G8: all-or-nothing admission of an item's root move. Every file whose profile slot names the
 * target root must be ready and submitted; all plans and their jobs are admitted in ONE
 * transaction, so an item is never left half-admitted. Physical execution stays in the per-file
 * durable `library.rename` jobs and the File Operation Journal.
 */
export async function queueRootMoveBatch(
  db: Db,
  runtime: RootMoveRuntime,
  input: RootMoveBatchRequest
) {
  if (!rootMoveDomain(input.resourceRef))
    rootMoveConflict(applicationMessage("apiMessage.root_moves_apply_only_to_f710333fbf"));
  // Authority refusals (Observe, mode) end the request before any review or admission.
  await runtime.effectBroker.require("FILESYSTEM_DESTRUCTIVE", "library.rename");
  if (new Set(input.files.map((file) => file.fileAssetId)).size !== input.files.length)
    rootMoveConflict(applicationMessage("apiMessage.each_file_may_be_moved_5ebe5986b1"));
  if (await outstandingRenamePlan(db, input.resourceRef))
    rootMoveConflict(applicationMessage("apiMessage.a_rename_or_root_folder_c7de1bcbe1"));
  const preview = await new RenamePreviewService(db, runtime as Runtime).rootMovePreview(
    input.resourceRef,
    input.targetRootFolderId,
    input.override
  );
  if (!preview)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.media_item_was_not_found_d6bbf9e982"),
      404
    );
  if (preview.truncated)
    rootMoveConflict(applicationMessage("apiMessage.the_item_has_too_many_b54353e24c"));
  const required = preview.rows.filter(
    (row) => rootMoveRowSelected(row) && row.status !== "unchanged"
  );
  const blocked = required.filter((row) => row.status !== "ready" || row.companionsTruncated);
  if (blocked.length)
    rootMoveConflict(
      successMessage(
        blocked.length === 1
          ? "successMessage.rootMove.reviewOne"
          : "successMessage.rootMove.reviewMany",
        {
          apiValue0: `${blocked.length}`,
        }
      )
    );
  if (
    !required.length &&
    !(
      input.override &&
      preview.rows.filter(rootMoveRowSelected).every((row) => row.status === "unchanged")
    )
  )
    rootMoveConflict(applicationMessage("apiMessage.no_file_of_this_item_abf9e87b77"));
  const submitted = new Set(input.files.map((file) => file.fileAssetId));
  if (submitted.size !== required.length || required.some((row) => !submitted.has(row.fileAssetId)))
    rootMoveConflict(applicationMessage("apiMessage.nothing_was_moved_the_move_d359a407e0"));
  const sorted = [...input.files].sort((a, b) => a.fileAssetId.localeCompare(b.fileAssetId));
  return withRepresentationWrite(db, async (trx) => {
    if (await outstandingRenamePlan(trx, input.resourceRef))
      rootMoveConflict(applicationMessage("apiMessage.another_rename_for_this_item_a744f714a7"));
    const service = new RenameOperationsService(trx, {
      ...runtime,
      effectBroker: runtime.effectBrokerForDatabase(trx),
    });
    const jobs = new JobEngine(trx);
    const queued: { fileAssetId: string; planId: string; jobId: string }[] = [];
    if (input.override && !preview.override) rootMoveConflict("VIDEO_ROOT_OVERRIDE_REVIEW_MISSING");
    if (input.override && !required.length) {
      const domain = rootMoveDomain(input.resourceRef)!;
      const owner = { domain, id: input.resourceRef.slice(domain.length + 1) };
      const target = await resolveRootMoveTarget(
        trx,
        runtime.workbench.roots(),
        domain,
        input.targetRootFolderId
      );
      if (target.path !== preview.targetRoot.path) rootMoveConflict("VIDEO_ROOT_TARGET_CHANGED");
      const current = await new RenamePreviewService(trx, runtime as Runtime).rootMovePreview(
        input.resourceRef,
        input.targetRootFolderId,
        input.override
      );
      if (
        !current ||
        JSON.stringify(current.override) !== JSON.stringify(preview.override) ||
        current.rows.filter(rootMoveRowSelected).some((row) => row.status !== "unchanged")
      )
        rootMoveConflict("VIDEO_ROOT_FILE_SET_CHANGED");
      await authorizeRootPolicyWrite(trx, runtime);
      await beginVideoRootOverride(trx, owner, {
        ...input.override,
        pendingMoveToken: preview.override!.pendingMoveToken,
      });
      const profile = await new RepresentationProfileRepository(trx).get(
        preview.override!.profileId
      );
      if (profile?.updatedAt !== preview.override!.profileRevision)
        rootMoveConflict("VIDEO_ROOT_CONFIGURATION_CHANGED");
      const rootId =
        input.override.rootFolderId ??
        profile.slots.find((slot) => slot.key === input.override!.slotKey)!.rootFolderId;
      for (const row of preview.override!.representations.filter(
        (row) => row.slot_key === input.override!.slotKey
      )) {
        const table = domain === "movie" ? "movie_representations" : "episode_representations";
        const changed = await trx
          .updateTable(table)
          .set({ root_folder_id: rootId })
          .where("id", "=", row.id)
          .where("root_folder_id", row.root_folder_id === null ? "is" : "=", row.root_folder_id)
          .executeTakeFirst();
        if (Number(changed.numUpdatedRows) !== 1)
          rootMoveConflict("VIDEO_ROOT_REPRESENTATIONS_CHANGED");
      }
      await settleVideoRootOverride(
        trx,
        owner,
        input.override.slotKey,
        preview.override!.pendingMoveToken
      );
      await rootPolicyEvent(
        trx,
        "library.root_override_changed",
        input,
        preview.override!.pendingMoveToken,
        input.override.expectedRevision + 2
      );
      return { queued };
    }
    for (const file of sorted) {
      const planId = await service.prepare(
        input.resourceRef,
        file.fileAssetId,
        file.token,
        input.actorUserId,
        false,
        undefined,
        input.targetRootFolderId,
        input.override
      );
      const job = await jobs.enqueueInTransaction(
        trx,
        "library.rename",
        { planId },
        {
          correlationId: planId,
          resourceRef: input.resourceRef,
          idempotencyKey: planId,
          maxAttempts: 1,
        }
      );
      queued.push({ fileAssetId: file.fileAssetId, planId, jobId: job.id });
    }
    if (input.override) {
      const domain = rootMoveDomain(input.resourceRef)!;
      await authorizeRootPolicyWrite(trx, runtime);
      await beginVideoRootOverride(
        trx,
        { domain, id: input.resourceRef.slice(domain.length + 1) },
        { ...input.override, pendingMoveToken: preview.override!.pendingMoveToken }
      );
      await rootPolicyEvent(
        trx,
        "library.root_override_pending",
        input,
        preview.override!.pendingMoveToken,
        input.override.expectedRevision + 1
      );
    }
    return { queued };
  });
}

async function rootPolicyEvent(
  db: Db,
  type: string,
  input: RootMoveBatchRequest,
  token: string,
  revision: number
): Promise<void> {
  await db
    .insertInto("events")
    .values({
      id: randomUUID(),
      type,
      occurred_at: nowIso(),
      correlation_id: token,
      resource_ref: input.resourceRef,
      job_id: null,
      payload: JSON.stringify({
        actorUserId: input.actorUserId,
        slotKey: input.override!.slotKey,
        rootFolderId: input.override!.rootFolderId,
        revision,
      }),
    })
    .execute();
}

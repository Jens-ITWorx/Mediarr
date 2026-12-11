import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import {
  AppError,
  ErrorCode,
  musicRenameBatchSelectionSchema,
  musicRenameBatchApplySchema,
  musicRenameBatchReviewSchema,
  musicRenameBatchAckSchema,
  type MusicRenameBatchApply,
} from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { JobEngine } from "@mediarr/jobs";
import { RenameOperationsService } from "./renameOperations.js";
import type { Runtime } from "./runtime.js";
import { RenamePreviewService, type MusicOrganizationReviewContext } from "./renamePreview.js";

type BatchRuntime = ConstructorParameters<typeof RenameOperationsService>[1] &
  Pick<Runtime, "effectBrokerForDatabase">;
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.the_selected_music_renames_changed_d756434d69"),
    409
  );
const sorted = <T extends { fileAssetId: string }>(items: T[]) =>
  [...items].sort((a, b) => a.fileAssetId.localeCompare(b.fileAssetId));
const digest = (
  resourceRef: string,
  items: MusicRenameBatchApply["items"],
  mode?: "organize",
  organizationRevision?: string
) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        resourceRef,
        items: sorted(items),
        ...(mode ? { mode } : {}),
        ...(organizationRevision ? { organizationRevision } : {}),
      })
    )
    .digest("hex");
async function withOrganizationBatch<T>(
  db: Db,
  runtime: BatchRuntime,
  input: {
    resourceRef: string;
    mode?: "organize" | undefined;
    organizationRevision?: string | undefined;
  },
  ids: string[],
  run: (connection: Db, context?: MusicOrganizationReviewContext) => Promise<T>
) {
  if (input.mode !== "organize") {
    if (input.organizationRevision !== undefined)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.organization_revision_requires_organization_mode_c9d7fec89f"),
        400
      );
    return run(db);
  }
  return new RenamePreviewService(db, runtime as Runtime).withOrganizationSelection(
    input.resourceRef,
    ids,
    async (context) => {
      if (
        (input.organizationRevision && input.organizationRevision !== context.scope.revision) ||
        (context.scope.ids.length > 250 && !input.organizationRevision)
      )
        throw conflict();
      return run(context.db, context);
    }
  );
}

export async function reviewMusicRenameBatch(db: Db, runtime: BatchRuntime, selection: unknown) {
  const input = musicRenameBatchSelectionSchema.parse(selection);
  return withOrganizationBatch(
    db,
    runtime,
    input,
    input.fileAssetIds,
    async (connection, context) => {
      const service = new RenameOperationsService(connection, runtime);
      const rows = [];
      for (const fileAssetId of [...input.fileAssetIds].sort()) {
        const review = await service.evidence.review(
          input.resourceRef,
          fileAssetId,
          input.mode === "organize",
          context
        );
        if (review.row.status !== "ready" || !review.row.proposedPath || review.files.length !== 1)
          throw conflict();
        const file = review.files[0]!;
        rows.push({
          fileAssetId,
          token: review.token,
          currentPath: file.sourcePath,
          proposedPath: file.targetPath,
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
        });
      }
      return musicRenameBatchReviewSchema.parse({
        resourceRef: input.resourceRef,
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.organizationRevision ? { organizationRevision: input.organizationRevision } : {}),
        token: digest(
          input.resourceRef,
          rows.map(({ fileAssetId, token }) => ({ fileAssetId, token })),
          input.mode,
          input.organizationRevision
        ),
        rows,
      });
    }
  );
}

/** Batch admission is atomic; physical execution remains in the existing per-file durable jobs. */
export async function queueMusicRenameBatch(
  db: Db,
  runtime: BatchRuntime,
  request: MusicRenameBatchApply & { actorUserId: string }
) {
  const { actorUserId, ...body } = request;
  const input = musicRenameBatchApplySchema.parse(body);
  if (input.organizationRevision !== undefined && input.mode !== "organize")
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.organization_revision_requires_organization_mode_c9d7fec89f"),
      400
    );
  if (
    digest(input.resourceRef, input.items, input.mode, input.organizationRevision) !== input.token
  )
    throw conflict();
  const work = async (connection: Db) =>
    withOrganizationBatch(
      connection,
      runtime,
      input,
      input.items.map((item) => item.fileAssetId),
      async (trx, context) => {
        const service = new RenameOperationsService(trx, {
          ...runtime,
          effectBroker: runtime.effectBrokerForDatabase(trx),
        });
        const jobs = new JobEngine(trx);
        const operations = [];
        for (const item of sorted(input.items)) {
          const planId = await service.prepare(
            input.resourceRef,
            item.fileAssetId,
            item.token,
            actorUserId,
            input.mode === "organize",
            context
          );
          const operation = await trx
            .selectFrom("rename_operations")
            .select(["status", "actor_id"])
            .where("plan_id", "=", planId)
            .executeTakeFirstOrThrow();
          if (
            !["planned", "executing"].includes(operation.status) ||
            operation.actor_id !== actorUserId
          )
            throw conflict();
          const terminal = await trx
            .selectFrom("jobs")
            .select("id")
            .where("type", "=", "library.rename")
            .where("idempotency_key", "=", planId)
            .where("status", "not in", ["queued", "running"])
            .executeTakeFirst();
          if (terminal) throw conflict();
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
          const exact = await trx
            .selectFrom("jobs")
            .select("id")
            .where("id", "=", job.id)
            .where("type", "=", "library.rename")
            .where("resource_ref", "=", input.resourceRef)
            .where("payload", "=", JSON.stringify({ planId }))
            .where("correlation_id", "=", planId)
            .where("status", "in", ["queued", "running"])
            .where("cancel_requested", "=", 0)
            .executeTakeFirst();
          if (!exact) throw conflict();
          operations.push({ fileAssetId: item.fileAssetId, planId, jobId: job.id });
        }
        // Recheck current actor/mode after all registrations; existing plans are never re-materialized.
        for (const item of sorted(input.items))
          await service.prepare(
            input.resourceRef,
            item.fileAssetId,
            item.token,
            actorUserId,
            input.mode === "organize",
            context
          );
        return musicRenameBatchAckSchema.parse({
          resourceRef: input.resourceRef,
          ...(input.mode ? { mode: input.mode } : {}),
          ...(input.organizationRevision
            ? { organizationRevision: input.organizationRevision }
            : {}),
          token: input.token,
          status: "queued",
          operations,
        });
      }
    );
  return db.isTransaction ? work(db) : db.transaction().execute(work);
}

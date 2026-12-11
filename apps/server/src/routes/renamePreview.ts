import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  querySchema,
  requestSchema_05cd5a9eb8,
  requestSchema_1034bc99f5,
  requestSchema_11576f04af,
  getLibraryIntegrityNamingDriftQuerySchema,
} from "@mediarr/contracts/requests/renamePreview";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  assertFileVisible,
  assertRefVisible,
  isAdultRef,
  privacyScope,
  scopeList,
} from "../services/adultScope.js";
import { findNamingDrift } from "../services/namingDrift.js";
import { RenamePreviewService } from "../services/renamePreview.js";
import type { Runtime } from "../services/runtime.js";
import { registerMusicRenameBatchRoutes } from "./musicRenameBatch.js";
import { registerRootMoveRoutes } from "./rootMove.js";

export function registerRenamePreviewRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  registerMusicRenameBatchRoutes(app, db, runtime);
  registerRootMoveRoutes(app, db, runtime);
  const reviewQuery = querySchema.extend({ fileAssetId: requestSchema_05cd5a9eb8 });
  const applyBody = reviewQuery.extend({ token: requestSchema_11576f04af }).strict();
  const operationBody = requestSchema_1034bc99f5;
  /**
   * The plan's resource ref within the caller's privacy scope. A hidden adult plan answers exactly
   * like an unknown plan (same status and body), and visibility is decided from the stored ref
   * before any evidence validation, so a corrupt hidden plan cannot answer differently either.
   */
  const visiblePlanResource = async (
    req: Parameters<typeof privacyScope>[0],
    planId: string
  ): Promise<string> => {
    const row = await db
      .selectFrom("rename_operations")
      .select("resource_ref")
      .where("plan_id", "=", planId)
      .executeTakeFirst();
    if (!row || (isAdultRef(row.resource_ref) && !(await privacyScope(req, db)).adult))
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.rename_operation_was_not_found_5e6fef8c91"),
        404
      );
    return runtime.renameOperations.resource(planId);
  };
  /** Read-only, paged naming drift across Movies and Series (files the saved templates would rename). */
  app.get(
    "/library/integrity/naming-drift",
    {
      schema: {
        querystring: getLibraryIntegrityNamingDriftQuerySchema,
        tags: ["library"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const page = await findNamingDrift(
        db,
        runtime,
        (req.query as { cursor?: string }).cursor ?? null
      );
      // adult refs never appear in the shared drift sample outside the adult privacy scope
      return { ...page, sample: await scopeList(req, db, page.sample) };
    }
  );

  app.get(
    "/library/rename-review",
    { schema: { querystring: reviewQuery, tags: ["library"] } },
    async (req) => {
      const input = req.query as z.infer<typeof reviewQuery>;
      await assertRefVisible(req, db, input.resourceRef);
      await assertFileVisible(req, db, input.fileAssetId);
      const review = await runtime.renameOperations.evidence.review(
        input.resourceRef,
        input.fileAssetId
      );
      return {
        resourceRef: review.resourceRef,
        fileAssetId: review.fileAsset.id,
        token: review.token,
        row: review.row,
        files: review.files.map(({ sourcePath, targetPath, sha256, sizeBytes }) => ({
          sourcePath,
          targetPath,
          sha256,
          sizeBytes,
        })),
      };
    }
  );
  app.get(
    "/library/rename-operations",
    { schema: { querystring: querySchema, tags: ["library"] } },
    async (req) => {
      const { resourceRef } = req.query as z.infer<typeof querySchema>;
      await assertRefVisible(req, db, resourceRef);
      const listed = await runtime.renameOperations.list(resourceRef);
      return { ...listed, operations: await scopeList(req, db, listed.operations) };
    }
  );
  app.post(
    "/library/rename-apply",
    { schema: { body: applyBody, tags: ["library"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const input = req.body as z.infer<typeof applyBody>;
      await assertRefVisible(req, db, input.resourceRef);
      await assertFileVisible(req, db, input.fileAssetId);
      const planId = await runtime.renameOperations.prepare(
        input.resourceRef,
        input.fileAssetId,
        input.token,
        actor.id
      );
      const jobId = await runtime.engine.enqueue(
        "library.rename",
        { planId },
        {
          correlationId: planId,
          resourceRef: input.resourceRef,
          idempotencyKey: planId,
          maxAttempts: 1,
        }
      );
      reply.code(202);
      return { planId, jobId };
    }
  );
  app.post(
    "/library/rename-recover",
    { schema: { body: operationBody, tags: ["library"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const { planId } = req.body as z.infer<typeof operationBody>;
      const resourceRef = await visiblePlanResource(req, planId);
      const jobId = await runtime.engine.enqueue(
        "library.rename-recover",
        { planId, ...((resourceRef.startsWith("album:") || resourceRef.startsWith("periodical-issue:")) ? { actorUserId: actor.id } : {}) },
        { correlationId: planId, resourceRef, maxAttempts: 1 }
      );
      reply.code(202);
      return { planId, jobId };
    }
  );
  app.post(
    "/library/rename-cancel",
    { schema: { body: operationBody, tags: ["library"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const { planId } = req.body as z.infer<typeof operationBody>;
      await visiblePlanResource(req, planId);
      return runtime.renameOperations.cancel(planId, actor.id);
    }
  );
  app.post(
    "/library/rename-resume",
    { schema: { body: operationBody, tags: ["library"] } },
    async (req, reply) => {
      requireAdmin(req);
      const { planId } = req.body as z.infer<typeof operationBody>;
      const resourceRef = await visiblePlanResource(req, planId);
      if (resourceRef.startsWith("album:"))
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.interrupted_music_renames_require_journal_fb483de665"),
          409
        );
      const jobId = await runtime.engine.enqueue(
        "library.rename-resume",
        { planId },
        { correlationId: planId, resourceRef, maxAttempts: 1 }
      );
      reply.code(202);
      return { planId, jobId };
    }
  );
  app.get(
    "/library/rename-preview",
    { schema: { querystring: querySchema, tags: ["library"] } },
    async (req) => {
      const { resourceRef } = req.query as z.infer<typeof querySchema>;
      await assertRefVisible(req, db, resourceRef);
      const preview = await new RenamePreviewService(db, runtime).preview(resourceRef);
      if (!preview)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.media_item_was_not_found_2f7d03b6d4"),
          404
        );
      return preview;
    }
  );
}

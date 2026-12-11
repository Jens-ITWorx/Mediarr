import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_05cd5a9eb8,
  requestSchema_6c057f7adb,
  requestSchema_b6c5165b02,
  rootMovePolicyQuerySchema,
  rootOverrideActionSchema,
} from "@mediarr/contracts/requests/rootMove";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { assertFileVisible, assertRefVisible } from "../services/adultScope.js";
import { RenamePreviewService } from "../services/renamePreview.js";
import { queueRootMoveBatch } from "../services/rootMoveBatch.js";
import type { Runtime } from "../services/runtime.js";
import { readRootMovePolicy } from "../services/rootMovePolicy.js";
import { rootMoveRowSelected } from "../services/rootMove.js";
import { registerColdArchiveRoutes } from "./coldArchive.js";
import { currentAdminPrepareEmptyMovieRoot } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { prepareEmptyMovieRoot, reviewEmptyMovieRoot } from "../services/emptyMovieRoot.js";

/**
 * G8 item-level root-folder move: realign a Movie or Series with the root folder its representation
 * profile names. Preview and review are read-only. Apply atomically admits one reviewed rename
 * plan per file (File Operation Journal, same filesystem only) carrying root-move evidence;
 * execution, resume, recovery and cancellation use the rename job handlers and the
 * `/library/rename-*` operation routes.
 */

export function registerRootMoveRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  registerColdArchiveRoutes(app, db, runtime);
  const previewQuery = requestSchema_6c057f7adb;
  const reviewQuery = previewQuery.extend({ fileAssetId: requestSchema_05cd5a9eb8 }).strict();
  const applyBody = requestSchema_b6c5165b02;
  const prepareBody = previewQuery.pick({ resourceRef: true, targetRootFolderId: true }).extend({
    override: rootOverrideActionSchema,
    destinationReview: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict();

  app.get(
    "/library/empty-movie-root",
    { schema: { querystring: previewQuery, tags: ["library"] } },
    async req => {
      await currentAdminReadScope(req, db);
      const { override, ...input } = req.query as z.infer<typeof previewQuery>;
      await assertRefVisible(req, db, input.resourceRef);
      if (!override) throw new AppError(ErrorCode.VALIDATION_FAILED, "Select a movie destination.", 400);
      return reviewEmptyMovieRoot(db, runtime, { ...input, override });
    }
  );
  app.post(
    "/library/empty-movie-root",
    { schema: { body: prepareBody, tags: ["library"] } },
    async req => {
      const actor = requireAdmin(req);
      const { destinationReview, ...input } = req.body as z.infer<typeof prepareBody>;
      await assertRefVisible(req, db, input.resourceRef);
      return prepareEmptyMovieRoot(db, runtime, input, destinationReview, actor.id,
        currentAdminPrepareEmptyMovieRoot(req, runtime, input.resourceRef));
    }
  );

  app.get(
    "/library/root-move-policy",
    { schema: { querystring: rootMovePolicyQuerySchema, tags: ["library"] } },
    async (req) => {
      const input = req.query as z.infer<typeof rootMovePolicyQuerySchema>;
      await assertRefVisible(req, db, input.resourceRef);
      return readRootMovePolicy(db, runtime, input.resourceRef);
    }
  );

  app.get(
    "/library/root-move-preview",
    { schema: { querystring: previewQuery, tags: ["library"] } },
    async (req) => {
      const input = req.query as z.infer<typeof previewQuery>;
      await assertRefVisible(req, db, input.resourceRef);
      const preview = await new RenamePreviewService(db, runtime).rootMovePreview(
        input.resourceRef,
        input.targetRootFolderId,
        input.override
      );
      if (!preview)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.media_item_was_not_found_1d3df33f4d"),
          404
        );
      const { override: privateEvidence, ...presentation } = preview;
      return {
        ...presentation,
        ...(input.override ? { override: input.override } : {}),
        policyOnly: Boolean(
          privateEvidence &&
          preview.rows.filter(rootMoveRowSelected).every((row) => row.status === "unchanged")
        ),
      };
    }
  );

  app.get(
    "/library/root-move-review",
    { schema: { querystring: reviewQuery, tags: ["library"] } },
    async (req) => {
      const input = req.query as z.infer<typeof reviewQuery>;
      await assertRefVisible(req, db, input.resourceRef);
      await assertFileVisible(req, db, input.fileAssetId);
      const review = await runtime.renameOperations.evidence.reviewRootMove(
        input.resourceRef,
        input.fileAssetId,
        input.targetRootFolderId,
        input.override
      );
      return {
        resourceRef: review.resourceRef,
        fileAssetId: review.fileAsset.id,
        targetRootFolderId: input.targetRootFolderId,
        ...(input.override ? { override: input.override } : {}),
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

  app.post(
    "/library/root-move-apply",
    { schema: { body: applyBody, tags: ["library"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const input = req.body as z.infer<typeof applyBody>;
      await assertRefVisible(req, db, input.resourceRef);
      for (const file of input.files) await assertFileVisible(req, db, file.fileAssetId);
      // All-or-nothing: every plan and job of the item is admitted in one transaction, or none.
      const { override, ...request } = input;
      const result = await queueRootMoveBatch(db, runtime, {
        ...request,
        actorUserId: actor.id,
        ...(override ? { override } : {}),
      });
      reply.code(202);
      return result;
    }
  );
}

import {
  AppError,
  ErrorCode,
  musicOrganizationPageQuerySchema,
  musicRenameBatchApplySchema,
  musicRenameBatchSelectionSchema,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { queueMusicRenameBatch, reviewMusicRenameBatch } from "../services/musicRenameBatch.js";
import { RenamePreviewService } from "../services/renamePreview.js";
import type { Runtime } from "../services/runtime.js";

export function registerMusicRenameBatchRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  app.get(
    "/library/music-organize-preview",
    {
      schema: {
        querystring: musicOrganizationPageQuerySchema,
        tags: ["library"],
      },
    },
    async (req) => {
      return new RenamePreviewService(db, runtime).organizationPage(req.query);
    }
  );
  const query = musicRenameBatchSelectionSchema.extend({
    fileAssetIds: z
      .string()
      .min(1)
      .max(925)
      .transform((value) => value.split(","))
      .pipe(musicRenameBatchSelectionSchema.shape.fileAssetIds),
  });
  app.get(
    "/library/music-rename-batch-review",
    { schema: { querystring: query, tags: ["library"] } },
    (req) => reviewMusicRenameBatch(db, runtime, req.query)
  );
  app.post(
    "/library/music-rename-batch-apply",
    { schema: { body: musicRenameBatchApplySchema, tags: ["library"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      try {
        const result = await queueMusicRenameBatch(db, runtime, {
          ...musicRenameBatchApplySchema.parse(req.body),
          actorUserId: actor.id,
        });
        reply.code(202);
        return result;
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error ? String(error.code) : "";
        if (
          [
            "SQLITE_BUSY",
            "SQLITE_BUSY_SNAPSHOT",
            "SQLITE_LOCKED",
            "40001",
            "40P01",
            "55P03",
          ].includes(code)
        )
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.the_selected_music_files_are_7430c2ed4a"),
            409
          );
        throw error;
      }
    }
  );
}

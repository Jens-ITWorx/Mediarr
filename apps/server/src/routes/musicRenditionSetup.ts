import {
  AppError,
  ErrorCode,
  musicPreparationUndoInputSchema,
  musicPreparationUndoPreviewSchema,
  musicRenditionSetupInputSchema,
  musicRenditionSetupPreviewSchema,
  musicRenditionSetupQuerySchema,
  musicRepresentationReadinessSchema,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_34828ac332,
  getMusicAlbumsByAlbumIdRepresentationsSetupUndoQuerySchema,
} from "@mediarr/contracts/requests/musicRenditionSetup";
import type { Db } from "@mediarr/database";
import { MusicEditionWriteError, MusicRepresentationWriteError } from "@mediarr/domain";
import { MusicQualityPolicyError, MusicRenditionBindingError } from "@mediarr/soulseek";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  previewMusicPreparationUndo,
  undoMusicPreparation,
} from "../services/musicPreparationUndo.js";
import {
  musicRenditionSetupAccess,
  prepareMusicRenditions,
  previewMusicRenditionSetup,
} from "../services/musicRenditionSetup.js";
import type { Runtime } from "../services/runtime.js";

export function registerMusicRenditionSetupRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const params = requestSchema_34828ac332;
  app.get(
    "/music/albums/:albumId/representations/setup/undo",
    {
      schema: {
        params,
        querystring: getMusicAlbumsByAlbumIdRepresentationsSetupUndoQuerySchema,
        response: { 200: musicPreparationUndoPreviewSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      return previewMusicPreparationUndo(
        db,
        runtime,
        (req.params as z.infer<typeof params>).albumId,
        actor.id
      );
    }
  );
  app.post(
    "/music/albums/:albumId/representations/setup/undo",
    {
      schema: {
        params,
        querystring: getMusicAlbumsByAlbumIdRepresentationsSetupUndoQuerySchema,
        body: musicPreparationUndoInputSchema,
        response: { 200: musicRepresentationReadinessSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      return undoMusicPreparation(db, runtime, {
        albumId: (req.params as z.infer<typeof params>).albumId,
        actorUserId: actor.id,
        correlationId: req.id,
        change: req.body,
      });
    }
  );
  app.get(
    "/music/albums/:albumId/representations/setup",
    {
      schema: {
        params,
        querystring: musicRenditionSetupQuerySchema,
        response: { 200: musicRenditionSetupPreviewSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const target = {
        ...(req.params as z.infer<typeof params>),
        ...(req.query as z.infer<typeof musicRenditionSetupQuerySchema>),
      };
      const preview = await previewMusicRenditionSetup(db, target);
      return musicRenditionSetupPreviewSchema.parse({
        ...preview,
        access: await musicRenditionSetupAccess(db, runtime, actor.id),
      });
    }
  );
  app.post(
    "/music/albums/:albumId/representations/setup",
    {
      schema: {
        params,
        querystring: getMusicAlbumsByAlbumIdRepresentationsSetupUndoQuerySchema,
        body: musicRenditionSetupInputSchema,
        response: { 201: musicRepresentationReadinessSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      try {
        const result = await prepareMusicRenditions(db, runtime, {
          ...(req.params as z.infer<typeof params>),
          ...(req.body as z.infer<typeof musicRenditionSetupInputSchema>),
          actorUserId: actor.id,
          correlationId: req.id,
        });
        return reply.code(201).send(result);
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? error.code : null;
        const contention =
          typeof code === "string" &&
          [
            "SQLITE_BUSY",
            "SQLITE_BUSY_SNAPSHOT",
            "SQLITE_LOCKED",
            "40001",
            "40P01",
            "55P03",
          ].includes(code);
        if (
          error instanceof MusicEditionWriteError ||
          error instanceof MusicRepresentationWriteError ||
          error instanceof MusicRenditionBindingError ||
          error instanceof MusicQualityPolicyError ||
          contention
        )
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.music_setup_changed_refresh_and_25fa95ec0a"),
            409
          );
        throw error;
      }
    }
  );
}

import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_7d501ca4bb,
  requestSchema_d0bee25691,
} from "@mediarr/contracts/requests/musicQualityPolicy";
import type { Db } from "@mediarr/database";
import { MusicEditionWriteError, PolicyWriteConflict } from "@mediarr/domain";
import { MusicQualityPolicyError } from "@mediarr/soulseek";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import {
  musicQualityUpdateSchema,
  readMusicArtistQualityView,
  readMusicQualityView,
  updateMusicArtistQualityPolicy,
  updateMusicQualityPolicy,
} from "../services/musicQualityPolicy.js";
import type { Runtime } from "../services/runtime.js";

export function registerMusicQualityPolicyRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const artistParams = requestSchema_d0bee25691;
  app.get(
    "/music/artists/:artistId/quality-policy",
    { schema: { params: artistParams, tags: ["music"] } },
    async (req) =>
      readMusicArtistQualityView(db, runtime, {
        ...(req.params as { artistId: string }),
        actorUserId: req.sessionUser!.id,
      })
  );
  app.put(
    "/music/artists/:artistId/quality-policy",
    { schema: { params: artistParams, body: musicQualityUpdateSchema, tags: ["music"] } },
    async (req) => {
      const actor = requireAdmin(req);
      try {
        return await updateMusicArtistQualityPolicy(db, runtime, {
          ...(req.params as { artistId: string }),
          actorUserId: actor.id,
          correlationId: req.id,
          body: req.body,
        });
      } catch (error) {
        if (error instanceof MusicQualityPolicyError || error instanceof PolicyWriteConflict)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.artist_quality_settings_changed_refresh_b48cf6663e"),
            409
          );
        throw error;
      }
    }
  );
  const params = requestSchema_7d501ca4bb;
  app.get(
    "/music/albums/:albumId/quality-policy",
    { schema: { params, tags: ["music"] } },
    async (req) =>
      readMusicQualityView(db, runtime, {
        ...(req.params as { albumId: string }),
        actorUserId: req.sessionUser!.id,
      })
  );
  app.put(
    "/music/albums/:albumId/quality-policy",
    {
      schema: { params, body: musicQualityUpdateSchema, tags: ["music"] },
    },
    async (req) => {
      requireAdmin(req);
      try {
        return await updateMusicQualityPolicy(db, runtime, {
          ...(req.params as { albumId: string }),
          actorUserId: req.sessionUser!.id,
          correlationId: req.id,
          body: req.body,
        });
      } catch (error) {
        if (
          error instanceof MusicQualityPolicyError ||
          error instanceof PolicyWriteConflict ||
          error instanceof MusicEditionWriteError
        )
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.music_quality_settings_changed_refresh_64b9728cd2"),
            409
          );
        throw error;
      }
    }
  );
}

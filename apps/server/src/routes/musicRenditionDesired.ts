import {
  AppError,
  ErrorCode,
  MusicRenditionDesiredAssignmentSnapshotSchema,
  musicRenditionDesiredAcquisitionConfirmSchema,
  musicRenditionDesiredAcquisitionQueuedSchema,
  musicRenditionDesiredAcquisitionReviewQuerySchema,
  musicRenditionDesiredAcquisitionReviewSchema,
  musicRenditionDesiredSettingsQuerySchema,
  musicRenditionDesiredSettingsReviewSchema,
  musicRenditionDesiredSettingsWriteSchema,
  type MusicRenditionDesiredSettingsQuery,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_49449c28fe,
  requestSchema_efbdc44556,
} from "@mediarr/contracts/requests/musicRenditionDesired";
import type { Db } from "@mediarr/database";
import { MusicEditionWriteError, MusicRepresentationWriteError } from "@mediarr/domain";
import {
  MusicDesiredRenditionBindingError,
  MusicQualityPolicyError,
  MusicRenditionBindingError,
} from "@mediarr/soulseek";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { MusicRenditionDesiredAcquisitionRuntime } from "../services/musicRenditionDesiredAcquisition.js";
import {
  confirmMusicRenditionDesiredAcquisition,
  reviewMusicRenditionDesiredAcquisition,
} from "../services/musicRenditionDesiredAcquisitionReview.js";
import {
  reviewMusicRenditionDesiredSettings,
  saveMusicRenditionDesiredSettings,
} from "../services/musicRenditionDesiredSettings.js";
import type { Runtime } from "../services/runtime.js";

export function registerMusicRenditionDesiredRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
) {
  const params = requestSchema_efbdc44556;
  const acquisition: MusicRenditionDesiredAcquisitionRuntime = {
    authorizeDatabaseMutation: runtime.authorizeDatabaseMutation,
    authorizeAcquisition: async (connection) => {
      const grant = await runtime
        .effectBrokerForDatabase(connection)
        .authorize("ACQUISITION", "music.rendition.desired.acquire");
      return grant.granted ? grant.capability : null;
    },
    soulseek: runtime.soulseek,
    engine: runtime.engine,
    events: runtime.events,
  };
  const checked = async <T>(work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof MusicRenditionBindingError ||
        error instanceof MusicDesiredRenditionBindingError ||
        error instanceof MusicQualityPolicyError ||
        error instanceof MusicEditionWriteError ||
        error instanceof MusicRepresentationWriteError
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.desired_music_settings_changed_reload_a04a33c839"),
          409
        );
      throw error;
    }
  };
  const scope = (albumId: string, editionId: string, representationId: string) => ({
    albumIdentityId: albumId,
    editionId,
    representationId,
  });
  const base = "/music/albums/:albumId/representations/:representationId";
  app.get(
    `${base}/desired-settings`,
    {
      schema: {
        params,
        querystring: musicRenditionDesiredSettingsQuerySchema,
        response: { 200: musicRenditionDesiredSettingsReviewSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { albumId, representationId } = req.params as z.infer<typeof params>;
      const { editionId, ...selection } = req.query as MusicRenditionDesiredSettingsQuery;
      return checked(() =>
        reviewMusicRenditionDesiredSettings(
          db,
          runtime,
          scope(albumId, editionId, representationId),
          actor.id,
          selection
        )
      );
    }
  );
  app.put(
    `${base}/desired-settings`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionDesiredSettingsWriteSchema,
        response: { 200: MusicRenditionDesiredAssignmentSnapshotSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { albumId, representationId } = req.params as z.infer<typeof params>;
      const change = req.body as z.infer<typeof musicRenditionDesiredSettingsWriteSchema>;
      return checked(() =>
        saveMusicRenditionDesiredSettings(
          db,
          runtime,
          scope(albumId, change.editionId, representationId),
          actor.id,
          change,
          req.id
        )
      );
    }
  );
  app.get(
    `${base}/desired-acquisition-review`,
    {
      schema: {
        params,
        querystring: musicRenditionDesiredAcquisitionReviewQuerySchema,
        response: { 200: musicRenditionDesiredAcquisitionReviewSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { albumId, representationId } = req.params as z.infer<typeof params>;
      const { editionId, trackId } = req.query as z.infer<
        typeof musicRenditionDesiredAcquisitionReviewQuerySchema
      >;
      return checked(() =>
        reviewMusicRenditionDesiredAcquisition(
          db,
          acquisition,
          scope(albumId, editionId, representationId),
          actor.id,
          trackId
        )
      );
    }
  );
  app.post(
    `${base}/desired-acquire`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionDesiredAcquisitionConfirmSchema,
        response: { 202: musicRenditionDesiredAcquisitionQueuedSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const { albumId, representationId } = req.params as z.infer<typeof params>;
      const change = req.body as z.infer<typeof musicRenditionDesiredAcquisitionConfirmSchema>;
      // Partial takeover (ledger #218): only a reviewed, pinned rendition may be queued
      const result = await checked(() =>
        runtime.migrationExecution.runMusicRendition(
          "music.rendition.desired.acquire",
          {
            albumIdentityId: albumId,
            editionId: change.editionId,
            representationId,
          },
          () =>
            confirmMusicRenditionDesiredAcquisition(
              db,
              acquisition,
              scope(albumId, change.editionId, representationId),
              actor.id,
              change,
              req.id
            )
        )
      );
      return reply.code(202).send(result);
    }
  );
}

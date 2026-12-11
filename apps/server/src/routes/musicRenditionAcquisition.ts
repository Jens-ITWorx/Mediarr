import {
  AppError,
  ErrorCode,
  musicRenditionAcquisitionConfirmSchema,
  musicRenditionAcquisitionQueuedSchema,
  musicRenditionAcquisitionReviewQuerySchema,
  musicRenditionAcquisitionReviewSchema,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_49449c28fe,
  requestSchema_efbdc44556,
} from "@mediarr/contracts/requests/musicRenditionAcquisition";
import type { Db } from "@mediarr/database";
import { MusicEditionWriteError, MusicRepresentationWriteError } from "@mediarr/domain";
import { MusicQualityPolicyError, MusicRenditionBindingError } from "@mediarr/soulseek";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { MusicRenditionAcquisitionRuntime } from "../services/musicRenditionAcquisition.js";
import {
  confirmMusicRenditionAcquisition,
  reviewMusicRenditionAcquisition,
} from "../services/musicRenditionAcquisitionReview.js";
import type { Runtime } from "../services/runtime.js";

export function registerMusicRenditionAcquisitionRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
) {
  const params = requestSchema_efbdc44556;
  const acquisition: MusicRenditionAcquisitionRuntime = {
    authorizeDatabaseMutation: runtime.authorizeDatabaseMutation,
    authorizeAcquisition: async (connection) => {
      const grant = await runtime
        .effectBrokerForDatabase(connection)
        .authorize("ACQUISITION", "music.rendition.acquire");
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
        error instanceof MusicQualityPolicyError ||
        error instanceof MusicEditionWriteError ||
        error instanceof MusicRepresentationWriteError
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.music_acquisition_changed_reload_and_0bd0ded836"),
          409
        );
      throw error;
    }
  };
  const base = "/music/albums/:albumId/representations/:representationId";
  app.get(
    `${base}/acquisition-review`,
    {
      schema: {
        params,
        querystring: musicRenditionAcquisitionReviewQuerySchema,
        response: { 200: musicRenditionAcquisitionReviewSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { albumId, representationId } = req.params as z.infer<typeof params>;
      const { editionId } = req.query as z.infer<typeof musicRenditionAcquisitionReviewQuerySchema>;
      return checked(() =>
        reviewMusicRenditionAcquisition(
          db,
          acquisition,
          { albumIdentityId: albumId, editionId, representationId },
          actor.id
        )
      );
    }
  );
  app.post(
    `${base}/acquire`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionAcquisitionConfirmSchema,
        response: { 202: musicRenditionAcquisitionQueuedSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const { albumId, representationId } = req.params as z.infer<typeof params>;
      const change = req.body as z.infer<typeof musicRenditionAcquisitionConfirmSchema>;
      // Partial takeover (ledger #218): only a reviewed, pinned rendition may be queued
      const result = await checked(() =>
        runtime.migrationExecution.runMusicRendition(
          "music.rendition.acquire",
          {
            albumIdentityId: albumId,
            editionId: change.editionId,
            representationId,
          },
          () =>
            confirmMusicRenditionAcquisition(
              db,
              acquisition,
              { albumIdentityId: albumId, editionId: change.editionId, representationId },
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

import {
  AppError,
  ErrorCode,
  musicRenditionAudioAnalyzeAckSchema,
  musicRenditionAudioAnalyzeSchema,
  musicRenditionAudioReviewSchema,
  musicRenditionTagCopyAckSchema,
  musicRenditionTagCopyApplySchema,
  musicRenditionTagCopyHistorySchema,
  musicRenditionTagCopyOperationQuerySchema,
  musicRenditionTagCopyRecoverySchema,
  musicRenditionTagCopyRetirementApplySchema,
  musicRenditionTagCopyRetirementReviewSchema,
  musicRenditionTagCopyReviewQuerySchema,
  musicRenditionTagCopyReviewSchema,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_2dc56b0fc5,
  requestSchema_49449c28fe,
  requestSchema_e2817aa849,
} from "@mediarr/contracts/requests/musicRenditionTrackFiles";
import type { Db } from "@mediarr/database";
import { MusicFileWriteError, MusicRepresentationWriteError } from "@mediarr/domain";
import { ImportJournalProofConflict, StagedDerivationConflict } from "@mediarr/storage";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  getMusicRenditionTagCopyHistory,
  getMusicRenditionTagCopyRetirementReview,
  getMusicRenditionTagCopyReview,
  queueMusicRenditionTagCopy,
  queueMusicRenditionTagCopyRecovery,
  queueMusicRenditionTagCopyRetirement,
} from "../services/musicRenditionTagCopy.js";
import {
  getMusicRenditionAudioReview,
  queueMusicRenditionAudioAnalysis,
} from "../services/musicTrackFiles.js";
import type { Runtime } from "../services/runtime.js";

export function registerMusicRenditionTrackFilesRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
) {
  const map = async <T>(work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof StagedDerivationConflict ||
        error instanceof ImportJournalProofConflict ||
        error instanceof z.ZodError
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.rendition_copy_evidence_requires_review_1ef56ab97b"),
          409
        );
      if (error instanceof MusicFileWriteError || error instanceof MusicRepresentationWriteError)
        throw new AppError(
          error.statusCode === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT,
          error.message,
          error.statusCode
        );
      throw error;
    }
  };
  const params = requestSchema_e2817aa849;
  const query = requestSchema_2dc56b0fc5;
  const base = "/music/albums/:albumId/representations/:representationId/tracks/:trackId";
  const target = (route: z.infer<typeof params>, selection: z.infer<typeof query>) => ({
    albumIdentityId: route.albumId,
    representationId: route.representationId,
    trackId: route.trackId,
    editionId: selection.editionId,
    fileAssetId: selection.fileAssetId,
  });
  app.get(
    `${base}/tag-copy-history`,
    {
      schema: {
        params,
        querystring: query,
        response: { 200: musicRenditionTagCopyHistorySchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      return map(() =>
        getMusicRenditionTagCopyHistory(
          db,
          runtime,
          target(req.params as z.infer<typeof params>, req.query as z.infer<typeof query>),
          actor.id
        )
      );
    }
  );
  app.get(
    `${base}/tag-copy-retirement-review`,
    {
      schema: {
        params,
        querystring: musicRenditionTagCopyOperationQuerySchema,
        response: { 200: musicRenditionTagCopyRetirementReviewSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const selected = req.query as z.infer<typeof musicRenditionTagCopyOperationQuerySchema>;
      return map(() =>
        getMusicRenditionTagCopyRetirementReview(
          db,
          runtime,
          target(req.params as z.infer<typeof params>, selected),
          actor.id,
          selected
        )
      );
    }
  );
  app.post(
    `${base}/tag-copy-recover`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionTagCopyRecoverySchema,
        response: { 202: musicRenditionTagCopyAckSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const change = req.body as z.infer<typeof musicRenditionTagCopyRecoverySchema>;
      const ack = await map(() =>
        queueMusicRenditionTagCopyRecovery(
          db,
          runtime,
          target(req.params as z.infer<typeof params>, change),
          actor.id,
          change,
          req.id
        )
      );
      return reply.code(202).send(ack);
    }
  );
  app.post(
    `${base}/tag-copy-retire`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionTagCopyRetirementApplySchema,
        response: { 202: musicRenditionTagCopyAckSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const change = req.body as z.infer<typeof musicRenditionTagCopyRetirementApplySchema>;
      const ack = await map(() =>
        queueMusicRenditionTagCopyRetirement(
          db,
          runtime,
          target(req.params as z.infer<typeof params>, change),
          actor.id,
          change,
          req.id
        )
      );
      return reply.code(202).send(ack);
    }
  );
  app.get(
    `${base}/tag-copy-review`,
    {
      schema: {
        params,
        querystring: musicRenditionTagCopyReviewQuerySchema,
        response: { 200: musicRenditionTagCopyReviewSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const selected = req.query as z.infer<typeof musicRenditionTagCopyReviewQuerySchema>;
      return map(() =>
        getMusicRenditionTagCopyReview(
          db,
          runtime,
          target(req.params as z.infer<typeof params>, selected),
          actor.id,
          selected
        )
      );
    }
  );
  app.post(
    `${base}/tag-copy`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionTagCopyApplySchema,
        response: { 202: musicRenditionTagCopyAckSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const change = req.body as z.infer<typeof musicRenditionTagCopyApplySchema>;
      const result = await map(() =>
        queueMusicRenditionTagCopy(
          db,
          runtime,
          target(req.params as z.infer<typeof params>, change),
          actor.id,
          change,
          req.id
        )
      );
      return reply.code(202).send(result);
    }
  );
  app.get(
    `${base}/audio-review`,
    {
      schema: {
        params,
        querystring: query,
        response: { 200: musicRenditionAudioReviewSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      return map(() =>
        getMusicRenditionAudioReview(
          db,
          runtime,
          target(req.params as z.infer<typeof params>, req.query as z.infer<typeof query>),
          actor.id
        )
      );
    }
  );
  app.post(
    `${base}/audio-analyze`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionAudioAnalyzeSchema,
        response: { 202: musicRenditionAudioAnalyzeAckSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const change = req.body as z.infer<typeof musicRenditionAudioAnalyzeSchema>;
      const result = await map(() =>
        queueMusicRenditionAudioAnalysis(
          db,
          runtime,
          target(req.params as z.infer<typeof params>, change),
          actor.id,
          change,
          req.id
        )
      );
      return reply.code(202).send(result);
    }
  );
}

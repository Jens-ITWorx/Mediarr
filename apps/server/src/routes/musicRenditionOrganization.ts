import {
  musicRenditionOrganizationAckSchema,
  musicRenditionOrganizationCancelAckSchema,
  musicRenditionOrganizationCancelSchema,
  musicRenditionOrganizationConfirmSchema,
  musicRenditionOrganizationHistorySchema,
  musicRenditionOrganizationOperationSchema,
  musicRenditionOrganizationReviewQuerySchema,
  musicRenditionOrganizationReviewSchema,
} from "@mediarr/contracts";
import {
  requestSchema_49449c28fe,
  requestSchema_e2817aa849,
} from "@mediarr/contracts/requests/musicRenditionOrganization";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  cancelMusicRenditionOrganization,
  confirmMusicRenditionOrganization,
  musicRenditionOrganizationHistory,
  recoverMusicRenditionOrganization,
  reviewMusicRenditionOrganization,
} from "../services/musicRenditionOrganization.js";
import type { Runtime } from "../services/runtime.js";

export function registerMusicRenditionOrganizationRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
) {
  const params = requestSchema_e2817aa849;
  const base = "/music/albums/:albumId/representations/:representationId/tracks/:trackId";
  app.post(
    `${base}/organization-cancel`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionOrganizationCancelSchema,
        response: { 200: musicRenditionOrganizationCancelAckSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const route = req.params as z.infer<typeof params>;
      const change = req.body as z.infer<typeof musicRenditionOrganizationCancelSchema>;
      return cancelMusicRenditionOrganization(
        db,
        runtime,
        {
          albumIdentityId: route.albumId,
          representationId: route.representationId,
          trackId: route.trackId,
          editionId: change.editionId,
          fileAssetId: change.fileAssetId,
        },
        actor.id,
        change
      );
    }
  );
  app.get(
    `${base}/organization-history`,
    {
      schema: {
        params,
        querystring: musicRenditionOrganizationReviewQuerySchema,
        response: { 200: musicRenditionOrganizationHistorySchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const route = req.params as z.infer<typeof params>;
      const query = req.query as z.infer<typeof musicRenditionOrganizationReviewQuerySchema>;
      return musicRenditionOrganizationHistory(
        db,
        runtime,
        {
          albumIdentityId: route.albumId,
          representationId: route.representationId,
          trackId: route.trackId,
          editionId: query.editionId,
          fileAssetId: query.fileAssetId,
        },
        actor.id
      );
    }
  );
  app.post(
    `${base}/organization-recover`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionOrganizationOperationSchema,
        response: { 202: musicRenditionOrganizationAckSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const route = req.params as z.infer<typeof params>;
      const change = req.body as z.infer<typeof musicRenditionOrganizationOperationSchema>;
      const queued = await recoverMusicRenditionOrganization(
        db,
        runtime,
        {
          albumIdentityId: route.albumId,
          representationId: route.representationId,
          trackId: route.trackId,
          editionId: change.editionId,
          fileAssetId: change.fileAssetId,
        },
        actor.id,
        change
      );
      return reply.code(202).send(queued);
    }
  );
  app.get(
    `${base}/organization-review`,
    {
      schema: {
        params,
        querystring: musicRenditionOrganizationReviewQuerySchema,
        response: { 200: musicRenditionOrganizationReviewSchema },
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const route = req.params as z.infer<typeof params>;
      const query = req.query as z.infer<typeof musicRenditionOrganizationReviewQuerySchema>;
      return reviewMusicRenditionOrganization(
        db,
        runtime,
        {
          albumIdentityId: route.albumId,
          representationId: route.representationId,
          trackId: route.trackId,
          editionId: query.editionId,
          fileAssetId: query.fileAssetId,
        },
        actor.id
      );
    }
  );
  app.post(
    `${base}/organize`,
    {
      schema: {
        params,
        querystring: requestSchema_49449c28fe,
        body: musicRenditionOrganizationConfirmSchema,
        response: { 202: musicRenditionOrganizationAckSchema },
        tags: ["music"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const route = req.params as z.infer<typeof params>;
      const change = req.body as z.infer<typeof musicRenditionOrganizationConfirmSchema>;
      const queued = await confirmMusicRenditionOrganization(
        db,
        runtime,
        {
          albumIdentityId: route.albumId,
          representationId: route.representationId,
          trackId: route.trackId,
          editionId: change.editionId,
          fileAssetId: change.fileAssetId,
        },
        actor.id,
        change
      );
      return reply.code(202).send(queued);
    }
  );
}

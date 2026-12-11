import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  getMusicTransfersByTransferIdImportFulfillmentsParamsSchema,
  postMusicTransfersByTransferIdImportFulfillmentsByPlanIdRecoverParamsSchema,
  getMusicTransfersByTransferIdImportFulfillmentsQuerySchema,
  postMusicTransfersByTransferIdImportFulfillmentsByPlanIdContinueBodySchema,
} from "@mediarr/contracts/requests/musicImportRecovery";
import type { Db } from "@mediarr/database";
import { MusicEditionWriteError } from "@mediarr/domain";
import { EffectCapabilityError } from "@mediarr/effects";
import { MusicFulfillmentConflict, MusicQualityPolicyError } from "@mediarr/soulseek";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import {
  enqueueMusicImportContinuation,
  reviewMusicImportContinuation,
} from "../services/musicImportContinuation.js";
import {
  musicRecoveryAccess,
  readMusicRecoveryPage,
  recoverMusicImport,
} from "../services/musicImportRecovery.js";
import type { Runtime } from "../services/runtime.js";

function continuationError(error: unknown): never {
  if (error instanceof AppError) throw error;
  if (error instanceof EffectCapabilityError)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      applicationMessage("apiMessage.music_continuation_is_disabled_in_08bcc2e0ae"),
      503
    );
  if (
    error instanceof MusicFulfillmentConflict ||
    error instanceof MusicEditionWriteError ||
    error instanceof MusicQualityPolicyError
  )
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.music_continuation_evidence_changed_refresh_ff1aabde29"),
      409
    );
  throw error;
}

export function registerMusicImportRecoveryRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  const continuationParams =
    postMusicTransfersByTransferIdImportFulfillmentsByPlanIdRecoverParamsSchema;
  app.get(
    "/music/transfers/:transferId/import-fulfillments/:planId/continuation-review",
    {
      schema: { params: continuationParams, tags: ["music"] },
    },
    async (req) => {
      requireAdmin(req);
      try {
        return await reviewMusicImportContinuation(db, runtime, {
          ...(req.params as { transferId: string; planId: string }),
          actorUserId: req.sessionUser!.id,
        });
      } catch (error) {
        continuationError(error);
      }
    }
  );
  app.post(
    "/music/transfers/:transferId/import-fulfillments/:planId/continue",
    {
      schema: {
        params: continuationParams,
        body: postMusicTransfersByTransferIdImportFulfillmentsByPlanIdContinueBodySchema,
        tags: ["music"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      try {
        const result = await enqueueMusicImportContinuation(db, runtime, {
          ...(req.params as { transferId: string; planId: string }),
          ...(req.body as { expectedRevision: string }),
          actorUserId: req.sessionUser!.id,
          correlationId: req.id,
        });
        return reply.code(202).send(result);
      } catch (error) {
        continuationError(error);
      }
    }
  );
  app.get(
    "/music/transfers/:transferId/import-fulfillments",
    {
      schema: {
        params: getMusicTransfersByTransferIdImportFulfillmentsParamsSchema,
        tags: ["music"],
        querystring: getMusicTransfersByTransferIdImportFulfillmentsQuerySchema,
      },
    },
    async (req) => {
      const { transferId } = req.params as { transferId: string };
      const page = req.query as { offset: number; limit: number };
      const result = await readMusicRecoveryPage(
        db,
        runtime.soulseek.musicLibraryRoot,
        transferId,
        page
      );
      return { ...result, access: await musicRecoveryAccess(db, runtime, req.sessionUser!.id) };
    }
  );
  app.post(
    "/music/transfers/:transferId/import-fulfillments/:planId/recover",
    {
      schema: {
        params: postMusicTransfersByTransferIdImportFulfillmentsByPlanIdRecoverParamsSchema,
        body: postMusicTransfersByTransferIdImportFulfillmentsByPlanIdContinueBodySchema,
        tags: ["music"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const ids = req.params as { transferId: string; planId: string };
      const body = req.body as { expectedRevision: string };
      try {
        return await recoverMusicImport(db, runtime, runtime.soulseek.musicLibraryRoot, {
          ...ids,
          ...body,
          actorUserId: req.sessionUser!.id,
          correlationId: req.id,
        });
      } catch (error) {
        if (error instanceof MusicFulfillmentConflict || error instanceof MusicEditionWriteError)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.music_recovery_evidence_changed_refresh_3c52b3f41f"),
            409
          );
        if (error instanceof EffectCapabilityError)
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.metadata_recovery_is_disabled_in_6ad988a210"),
            503
          );
        throw error;
      }
    }
  );
}

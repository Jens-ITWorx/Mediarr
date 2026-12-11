import {
  AppError,
  ErrorCode,
  musicTitleCopyApplySchema,
  musicTitleCopyRecoverySchema,
  musicTitleCopyRetirementApplySchema,
  musicTrackFileAnalyzeSchema,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_65ef193fd4,
  requestSchema_78786171a4,
  requestSchema_bdd56948bd,
  requestSchema_d045401dd3,
  requestSchema_f3ec023097,
} from "@mediarr/contracts/requests/musicTrackFiles";
import type { Db } from "@mediarr/database";
import { LibraryMetadataError, MusicEditionWriteError, MusicFileWriteError } from "@mediarr/domain";
import { ImportJournalProofConflict, StagedDerivationConflict } from "@mediarr/storage";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  getMusicTitleCopyPreview,
  queueMusicTitleCopy,
  queueMusicTitleCopyRecovery,
} from "../services/musicTitleCopy.js";
import {
  getMusicTitleCopyRetirementPreview,
  queueMusicTitleCopyRetirement,
} from "../services/musicTitleCopyRetirement.js";
import {
  getMusicTrackFiles,
  queueMusicAudioAnalysis,
  replaceMusicTrackFile,
} from "../services/musicTrackFiles.js";
import type { Runtime } from "../services/runtime.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";

export function registerMusicTrackFilesRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const params = requestSchema_f3ec023097;
  const fileParams = params.extend({ fileId: requestSchema_bdd56948bd });
  const query = requestSchema_65ef193fd4;
  const base = "/music/albums/:albumId/editions/:editionId/tracks/:trackId/files";
  const copyQuery = requestSchema_78786171a4;
  const retireQuery = copyQuery.omit({ mode: true }).extend({
    derivationId: musicTitleCopyRetirementApplySchema.shape.derivationId,
  });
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
          applicationMessage("apiMessage.title_copy_evidence_is_unavailable_56ef06d314"),
          409
        );
      if (
        error instanceof LibraryMetadataError ||
        error instanceof MusicEditionWriteError ||
        error instanceof MusicFileWriteError
      )
        throw new AppError(
          error.statusCode === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT,
          error.message,
          error.statusCode
        );
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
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
          applicationMessage("apiMessage.music_file_is_busy_refresh_3dd75c7e63"),
          409
        );
      throw error;
    }
  };
  app.get(base, { schema: { params, querystring: query, tags: ["music"] } }, async (req) => {
    const scope = await currentVideoComparisonScope(req, db);
    const result = await map(() =>
      getMusicTrackFiles(db, runtime, {
        ...(req.params as z.infer<typeof params>),
        ...(req.query as z.infer<typeof query>),
        actorUserId: req.sessionUser!.id,
      })
    );
    if ((await currentVideoComparisonScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current account or privacy scope changed", 403);
    return result;
  });
  app.post(
    `${base}/:fileId/analyze`,
    { schema: { params: fileParams, body: musicTrackFileAnalyzeSchema, tags: ["music"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const result = await map(() =>
        queueMusicAudioAnalysis(db, runtime, {
          ...(req.params as z.infer<typeof fileParams>),
          ...(req.body as z.infer<typeof musicTrackFileAnalyzeSchema>),
          actorUserId: actor.id,
          correlationId: req.id,
        })
      );
      return reply.code(202).send(result);
    }
  );
  // Reviewed replacement (TODO 279): recycle exactly the reviewed file so the track is wanted again
  app.post(
    `${base}/:fileId/replace`,
    {
      schema: {
        params: fileParams,
        body: requestSchema_d045401dd3,
        tags: ["music"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      return map(() =>
        replaceMusicTrackFile(db, runtime, {
          ...(req.params as z.infer<typeof fileParams>),
          ...(req.body as { expectedRevision: string }),
          actorUserId: actor.id,
          correlationId: req.id,
        })
      );
    }
  );
  app.get(
    `${base}/:fileId/title-copy`,
    {
      schema: { params: fileParams, querystring: copyQuery, tags: ["music"] },
    },
    (req) =>
      map(() =>
        getMusicTitleCopyPreview(db, runtime, {
          ...(req.params as z.infer<typeof fileParams>),
          ...(req.query as z.infer<typeof copyQuery>),
          actorUserId: req.sessionUser!.id,
        })
      )
  );
  app.post(
    `${base}/:fileId/title-copy`,
    {
      schema: { params: fileParams, body: musicTitleCopyApplySchema, tags: ["music"] },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const result = await map(() =>
        queueMusicTitleCopy(db, runtime, {
          ...(req.params as z.infer<typeof fileParams>),
          ...(req.body as z.infer<typeof musicTitleCopyApplySchema>),
          actorUserId: actor.id,
          correlationId: req.id,
        })
      );
      return reply.code(202).send(result);
    }
  );
  app.get(
    `${base}/:fileId/title-copy/retire`,
    {
      schema: { params: fileParams, querystring: retireQuery, tags: ["music"] },
    },
    (req) =>
      map(() =>
        getMusicTitleCopyRetirementPreview(db, runtime, {
          ...(req.params as z.infer<typeof fileParams>),
          ...(req.query as z.infer<typeof retireQuery>),
          actorUserId: req.sessionUser!.id,
        })
      )
  );
  app.post(
    `${base}/:fileId/title-copy/retire`,
    {
      schema: { params: fileParams, body: musicTitleCopyRetirementApplySchema, tags: ["music"] },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const result = await map(() =>
        queueMusicTitleCopyRetirement(db, runtime, {
          ...(req.params as z.infer<typeof fileParams>),
          ...(req.body as z.infer<typeof musicTitleCopyRetirementApplySchema>),
          actorUserId: actor.id,
          correlationId: req.id,
        })
      );
      return reply.code(202).send(result);
    }
  );
  app.post(
    `${base}/:fileId/title-copy/recover`,
    {
      schema: { params: fileParams, body: musicTitleCopyRecoverySchema, tags: ["music"] },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const result = await map(() =>
        queueMusicTitleCopyRecovery(db, runtime, {
          ...(req.params as z.infer<typeof fileParams>),
          ...(req.body as z.infer<typeof musicTitleCopyRecoverySchema>),
          actorUserId: actor.id,
          correlationId: req.id,
        })
      );
      return reply.code(202).send(result);
    }
  );
}

import {
  AppError,
  ErrorCode,
  musicRetagApplySchema,
  musicTaggingProfileSaveSchema,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { requestSchema_34828ac332 } from "@mediarr/contracts/requests/musicRetag";
import type { Db } from "@mediarr/database";
import { LibraryMetadataError, MusicEditionWriteError, MusicFileWriteError } from "@mediarr/domain";
import { ImportJournalProofConflict, StagedDerivationConflict } from "@mediarr/storage";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  applyMusicRetag,
  getMusicRetagPreview,
  getMusicTaggingProfile,
  saveMusicTaggingProfile,
} from "../services/musicRetag.js";
import type { Runtime } from "../services/runtime.js";

/** Profile-driven Music retag (master TODO 277): profile, read-only album preview, reviewed apply. */
export function registerMusicRetagRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const params = requestSchema_34828ac332;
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
          applicationMessage("apiMessage.retag_evidence_is_unavailable_refresh_173ae36aac"),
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
          applicationMessage("apiMessage.music_files_are_busy_refresh_92afb83dbd"),
          409
        );
      throw error;
    }
  };
  app.get("/music/tagging-profile", { schema: { tags: ["music"] } }, () =>
    map(() => getMusicTaggingProfile(db))
  );
  app.put(
    "/music/tagging-profile",
    { schema: { body: musicTaggingProfileSaveSchema, tags: ["music"] } },
    (req) => {
      const actor = requireAdmin(req);
      return map(() =>
        saveMusicTaggingProfile(db, runtime, {
          body: req.body,
          actorUserId: actor.id,
          correlationId: req.id,
        })
      );
    }
  );
  app.get("/music/albums/:albumId/retag", { schema: { params, tags: ["music"] } }, (req) =>
    map(() =>
      getMusicRetagPreview(db, runtime, {
        albumId: (req.params as z.infer<typeof params>).albumId,
        actorUserId: req.sessionUser!.id,
      })
    )
  );
  app.post(
    "/music/albums/:albumId/retag",
    { schema: { params, body: musicRetagApplySchema, tags: ["music"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const result = await map(() =>
        applyMusicRetag(db, runtime, {
          albumId: (req.params as z.infer<typeof params>).albumId,
          actorUserId: actor.id,
          correlationId: req.id,
          body: req.body,
        })
      );
      return reply.code(202).send(result);
    }
  );
}

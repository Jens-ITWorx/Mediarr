import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_11576f04af,
  requestSchema_d29c64db00,
  requestSchema_d40d57d657,
  requestSchema_e824795b81,
} from "@mediarr/contracts/requests/musicFileAssignments";
import type { Db } from "@mediarr/database";
import { MusicEditionWriteError, MusicFileWriteError } from "@mediarr/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { MusicFileAssignmentsService } from "../services/musicFileAssignments.js";
import type { Runtime } from "../services/runtime.js";
import {
  fileAssignmentDetailQuery,
  fileAssignmentListQuery,
  fileAssignmentTargetPageQuery,
} from "./fileAssignmentListQuery.js";

export function registerMusicFileAssignmentRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const service = new MusicFileAssignmentsService(db, runtime);
  const params = requestSchema_e824795b81;
  const targetIds = requestSchema_d29c64db00;
  const body = z
    .object({
      revision: requestSchema_11576f04af,
      targetIds,
      reviewMode: requestSchema_d40d57d657,
    })
    .strict();
  const base = "/music/albums/:albumId/file-assignments";
  app.get(
    base,
    {
      schema: {
        params: params.pick({ albumId: true }),
        querystring: fileAssignmentListQuery,
        tags: ["music"],
      },
    },
    async (req) =>
      service.list(
        (req.params as { albumId: string }).albumId,
        req.sessionUser!.id,
        req.query as z.infer<typeof fileAssignmentListQuery>
      )
  );
  app.get(
    `${base}/:fileAssetId`,
    { schema: { params, querystring: fileAssignmentDetailQuery, tags: ["music"] } },
    async (req) => {
      const { albumId, fileAssetId } = req.params as z.infer<typeof params>;
      return service.detail(
        albumId,
        fileAssetId,
        req.sessionUser!.id,
        (req.query as z.infer<typeof fileAssignmentDetailQuery>).reviewMode
      );
    }
  );
  app.get(
    `${base}/:fileAssetId/targets`,
    { schema: { params, querystring: fileAssignmentTargetPageQuery, tags: ["music"] } },
    async (req) => {
      const { albumId, fileAssetId } = req.params as z.infer<typeof params>;
      return service.targetPage(
        albumId,
        fileAssetId,
        req.sessionUser!.id,
        req.query as z.infer<typeof fileAssignmentTargetPageQuery>
      );
    }
  );
  app.post(
    `${base}/:fileAssetId/review`,
    { schema: { params, body: z.object({ targetIds }).strict(), tags: ["music"] } },
    async (req) => {
      const { albumId, fileAssetId } = req.params as z.infer<typeof params>;
      return service.review(
        albumId,
        fileAssetId,
        req.sessionUser!.id,
        (req.body as { targetIds: string[] }).targetIds
      );
    }
  );
  app.post(`${base}/:fileAssetId`, { schema: { params, body, tags: ["music"] } }, async (req) => {
    const actor = requireAdmin(req);
    try {
      return await service.replace({
        ...(req.params as z.infer<typeof params>),
        ...(req.body as z.infer<typeof body>),
        actorUserId: actor.id,
        correlationId: req.id,
      });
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
        error instanceof MusicFileWriteError ||
        contention
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.music_file_assignments_changed_refresh_58409410cb"),
          409
        );
      throw error;
    }
  });
}

import {
  requestSchema_0ed41eb68a,
  requestSchema_8b506c216a,
} from "@mediarr/contracts/requests/movieFileAssignments";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { MovieFileAssignmentsService } from "../services/movieFileAssignments.js";
import type { Runtime } from "../services/runtime.js";
import {
  fileAssignmentDetailQuery,
  fileAssignmentListQuery,
  fileAssignmentReviewBody,
  fileAssignmentTargetPageQuery,
} from "./fileAssignmentListQuery.js";

export function registerMovieFileAssignmentRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  const service = new MovieFileAssignmentsService(
    db,
    async (trx) => !!(await runtime.authorizeDatabaseMutation(trx, "library.movie.file-assignment"))
  );
  const params = requestSchema_8b506c216a;
  const body = requestSchema_0ed41eb68a;
  app.get(
    "/movies/:id/file-assignments",
    {
      schema: {
        params: params.pick({ id: true }),
        querystring: fileAssignmentListQuery,
        tags: ["library"],
      },
    },
    async (req) =>
      service.list(
        (req.params as { id: string }).id,
        req.query as z.infer<typeof fileAssignmentListQuery>
      )
  );
  app.get(
    "/movies/:id/file-assignments/:fileAssetId",
    { schema: { params, querystring: fileAssignmentDetailQuery, tags: ["library"] } },
    async (req) => {
      const { id, fileAssetId } = req.params as z.infer<typeof params>;
      return service.detail(
        id,
        fileAssetId,
        (req.query as z.infer<typeof fileAssignmentDetailQuery>).reviewMode
      );
    }
  );
  app.get(
    "/movies/:id/file-assignments/:fileAssetId/targets",
    { schema: { params, querystring: fileAssignmentTargetPageQuery, tags: ["library"] } },
    async (req) => {
      const { id, fileAssetId } = req.params as z.infer<typeof params>;
      return service.targetPage(
        id,
        fileAssetId,
        req.query as z.infer<typeof fileAssignmentTargetPageQuery>
      );
    }
  );
  app.post(
    "/movies/:id/file-assignments/:fileAssetId/review",
    { schema: { params, body: fileAssignmentReviewBody, tags: ["library"] } },
    async (req) => {
      const { id, fileAssetId } = req.params as z.infer<typeof params>;
      return service.review(
        id,
        fileAssetId,
        (req.body as z.infer<typeof fileAssignmentReviewBody>).targetIds
      );
    }
  );
  app.post(
    "/movies/:id/file-assignments/:fileAssetId",
    { schema: { params, body, tags: ["library"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const { id, fileAssetId } = req.params as z.infer<typeof params>;
      return service.replace({
        movieId: id,
        fileAssetId,
        ...(req.body as z.infer<typeof body>),
        actorId: actor.id,
        correlationId: req.id,
      });
    }
  );
}

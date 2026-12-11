import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  getRecoveryVideoTargetsQuerySchema,
  postRecoveryVideoReconstructApplyBodySchema,
  requestSchema_2ff70e5ac5,
  requestSchema_68ef4cdb74,
  requestSchema_6d75ec6b07,
  getRecoveryVideoScanQuerySchema,
  requestSchema_8a7fc9e7c0,
  requestSchema_b6f3828bc2,
  requestSchema_c2273e6837,
  requestSchema_d5ac4c0486,
} from "@mediarr/contracts/requests/videoRecovery";
import type { Db } from "@mediarr/database";
import { CandidateAnalyzer } from "@mediarr/workbench";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  MovieReconstructionService,
  type MovieReconstructionSelection,
} from "../services/movieReconstruction.js";
import type { Runtime } from "../services/runtime.js";
import {
  SeriesReconstructionService,
  type SeriesPackReconstructionSelection,
  type SeriesReconstructionSelection,
} from "../services/seriesReconstruction.js";
import { VideoRecoveryService, type VideoRecoveryDomain } from "../services/videoRecovery.js";

function recoveryError(error: unknown): never {
  const message = error instanceof Error ? error.message : "Video recovery could not be verified";
  throw new AppError(ErrorCode.CONFLICT, message.slice(0, 500), 409);
}

export const videoRecoveryBindBodySchema = z
  .object({
    rootId: requestSchema_6d75ec6b07,
    relativePath: requestSchema_b6f3828bc2,
    candidateId: requestSchema_c2273e6837,
    targetId: requestSchema_8a7fc9e7c0,
    targetIds: requestSchema_d5ac4c0486,
  })
  .strict()
  .superRefine((body, ctx) => {
    if (Boolean(body.targetId) === Boolean(body.targetIds)) {
      ctx.addIssue({
        code: "custom",
        message: "Provide either targetId or targetIds, but not both",
        path: ["targetIds"],
      });
    }
    if (body.targetIds && new Set(body.targetIds).size !== body.targetIds.length) {
      ctx.addIssue({
        code: "custom",
        message: "Target representations must be unique",
        path: ["targetIds"],
      });
    }
  });

export function registerVideoRecoveryRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  _databaseDriver: "sqlite" | "postgres" = "sqlite"
): void {
  const roots = () => runtime.workbench.roots();
  const service = new VideoRecoveryService(db, roots, async (paths, options) => {
    if (options.verifyIntegrity === false) {
      const libraryRoots = Object.fromEntries(
        roots()
          .filter((root) => root.kind === "library" && root.domain)
          .map((root) => [root.domain!, root.path])
      );
      return new CandidateAnalyzer({
        ownership: runtime.ownership,
        libraryRoots,
        domain: options.domain,
        repairReason: options.repairReason,
        verifyIntegrity: false,
      }).analyze(paths);
    }
    // Binding is the mutation boundary: re-run the canonical Workbench analysis with its default
    // full integrity verification immediately before the representation is changed.
    return runtime.workbench.analyze(paths, {
      domain: options.domain,
      repairReason: options.repairReason,
    });
  });
  const reconstruction = new MovieReconstructionService(db, roots, _databaseDriver);
  const seriesReconstruction = new SeriesReconstructionService(db, roots, _databaseDriver);

  const reconstructionSelectionSchema = requestSchema_68ef4cdb74;

  const seriesPackReconstructionSchema = requestSchema_2ff70e5ac5;

  app.get("/recovery/video/roots", { schema: { tags: ["recovery"] } }, async (req) => {
    requireAdmin(req);
    return { roots: service.listRoots() };
  });

  app.get(
    "/recovery/video/scan",
    {
      schema: {
        querystring: getRecoveryVideoScanQuerySchema,
        tags: ["recovery"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const query = req.query as { rootId: string; cursor?: string; limit: number };
      try {
        return await service.scan(query.rootId, query.cursor ?? null, query.limit);
      } catch (error) {
        return recoveryError(error);
      }
    }
  );

  app.get(
    "/recovery/video/targets",
    {
      schema: {
        querystring: getRecoveryVideoTargetsQuerySchema,
        tags: ["recovery"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const query = req.query as { domain: VideoRecoveryDomain; q?: string };
      try {
        return { targets: await service.targets(query.domain, query.q ?? "") };
      } catch (error) {
        return recoveryError(error);
      }
    }
  );

  /**
   * Explicit canonical-state repair. This route is deliberately NOT a DENY_ALL exemption: Observe
   * may scan and compare, but binding inventory/representation ownership requires leaving Observe.
   * The service performs no media-byte mutation and revalidates source + target inside its transaction.
   */
  app.post(
    "/recovery/video/reconstruct/preview",
    {
      schema: { body: reconstructionSelectionSchema, tags: ["recovery"] },
    },
    async (req) => {
      requireAdmin(req);
      try {
        return await reconstruction.preview(req.body as MovieReconstructionSelection);
      } catch (error) {
        return recoveryError(error);
      }
    }
  );

  app.post(
    "/recovery/video/reconstruct/apply",
    {
      schema: {
        body: reconstructionSelectionSchema.extend({
          previewToken: postRecoveryVideoReconstructApplyBodySchema,
        }),
        tags: ["recovery"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      try {
        return await reconstruction.apply({
          ...(req.body as MovieReconstructionSelection & { previewToken: string }),
          actorId: actor.id,
          correlationId: req.id,
        });
      } catch (error) {
        return recoveryError(error);
      }
    }
  );

  app.post(
    "/recovery/video/reconstruct-series/preview",
    {
      schema: { body: reconstructionSelectionSchema, tags: ["recovery"] },
    },
    async (req) => {
      requireAdmin(req);
      try {
        return await seriesReconstruction.preview(req.body as SeriesReconstructionSelection);
      } catch (error) {
        return recoveryError(error);
      }
    }
  );

  app.post(
    "/recovery/video/reconstruct-series/apply",
    {
      schema: {
        body: reconstructionSelectionSchema.extend({
          previewToken: postRecoveryVideoReconstructApplyBodySchema,
        }),
        tags: ["recovery"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      try {
        return await seriesReconstruction.apply({
          ...(req.body as SeriesReconstructionSelection & { previewToken: string }),
          actorId: actor.id,
          correlationId: req.id,
        });
      } catch (error) {
        return recoveryError(error);
      }
    }
  );

  app.post(
    "/recovery/video/reconstruct-series-pack/preview",
    {
      schema: { body: seriesPackReconstructionSchema, tags: ["recovery"] },
    },
    async (req) => {
      requireAdmin(req);
      try {
        return await seriesReconstruction.previewPack(
          req.body as SeriesPackReconstructionSelection
        );
      } catch (error) {
        return recoveryError(error);
      }
    }
  );

  app.post(
    "/recovery/video/reconstruct-series-pack/apply",
    {
      schema: {
        body: seriesPackReconstructionSchema.extend({
          previewToken: postRecoveryVideoReconstructApplyBodySchema,
        }),
        tags: ["recovery"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      try {
        return await seriesReconstruction.applyPack({
          ...(req.body as SeriesPackReconstructionSelection & { previewToken: string }),
          actorId: actor.id,
          correlationId: req.id,
        });
      } catch (error) {
        return recoveryError(error);
      }
    }
  );

  app.post(
    "/recovery/video/bind",
    {
      schema: {
        body: videoRecoveryBindBodySchema,
        tags: ["recovery"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const body = req.body as {
        rootId: string;
        relativePath: string;
        candidateId: string;
        targetId?: string;
        targetIds?: string[];
      };
      try {
        return await service.bind({
          ...body,
          actorId: actor.id,
          correlationId: req.id,
        });
      } catch (error) {
        return recoveryError(error);
      }
    }
  );
}

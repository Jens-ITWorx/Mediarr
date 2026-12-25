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
  MovieReconstructionError,
  MovieReconstructionService,
  type MovieReconstructionSelection,
} from "../services/movieReconstruction.js";
import { suggestMovieForFolder } from "../services/libraryImport.js";
import {
  containImportFolder,
  enqueueSeriesImport,
  listSeriesImportFolders,
  normaliseImportFolder,
  profileSlots,
  readSeriesImportPreview,
  SERIES_IMPORT_JOB,
  SeriesImportError,
  seriesImportRoot,
  suggestSeriesForFolder,
} from "../services/seriesImport.js";
import { addSeriesBodySchema, addSeriesToLibrary } from "./library.js";
import type { Runtime } from "../services/runtime.js";
import {
  SeriesReconstructionService,
  type SeriesPackReconstructionSelection,
  type SeriesReconstructionSelection,
} from "../services/seriesReconstruction.js";
import { VideoRecoveryService, type VideoRecoveryDomain } from "../services/videoRecovery.js";

function seriesImportError(error: unknown): never {
  if (error instanceof SeriesImportError)
    throw new AppError(ErrorCode.VALIDATION_FAILED, error.message.slice(0, 500), 400);
  throw error;
}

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
  const reconstruction = new MovieReconstructionService(
    db,
    roots,
    _databaseDriver,
    async (tmdbId) => {
      const [hit] = await runtime.tmdb.lookupExternal(
        { provider: "tmdb", id: tmdbId, kind: "movie" },
        "movie"
      );
      if (!hit) throw new MovieReconstructionError("TMDB does not know this movie.");
      const external = await runtime.tmdb.collectionMovieIdentity(tmdbId);
      return { title: hit.title, year: hit.year, imdbId: external.imdbId };
    }
  );
  const seriesReconstruction = new SeriesReconstructionService(db, roots, _databaseDriver);

  const reconstructionSelectionSchema = requestSchema_68ef4cdb74;
  // Library import: a movie folder without an NFO is matched to the TMDB movie the operator chose.
  const movieReconstructionSchema = reconstructionSelectionSchema.extend({
    tmdbId: z
      .string()
      .regex(/^[1-9][0-9]{0,15}$/)
      .optional(),
  });
  const movieSuggestQuery = z
    .object({
      rootId: z.string().min(1).max(160),
      relativePath: z.string().min(1).max(4096),
      q: z.string().trim().min(1).max(200).optional(),
      year: z.coerce.number().int().min(1870).max(2200).optional(),
    })
    .strict();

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
  /**
   * Library import (owner decision 2026-12-16): which TMDB movies a folder name points at. Read-only;
   * an explicit {tmdb-123} / tt123 tag in the folder name is taken as the answer.
   */
  app.get(
    "/recovery/video/reconstruct/suggest",
    { schema: { querystring: movieSuggestQuery, tags: ["recovery"] } },
    async (req) => {
      requireAdmin(req);
      const query = req.query as z.infer<typeof movieSuggestQuery>;
      const root = roots().find(
        (candidate) =>
          candidate.id === query.rootId &&
          candidate.kind === "library" &&
          candidate.domain === "movie"
      );
      if (!root)
        throw new AppError(ErrorCode.VALIDATION_FAILED, "Select a registered Movie library root.", 400);
      return suggestMovieForFolder(db, runtime.tmdb, query);
    }
  );

  // -------------------------------------------------------------------------------------------
  // Series library import (owner decision 2026-12-16): take over a Sonarr-style show folder with
  // no NFO. The reads below are admin-only and read-only. The POSTs add a series and queue the
  // durable `library.import-series-folder` job; like reconstruct/apply and bind they are
  // deliberately NOT DENY_ALL exemptions: Observe may look, but adding a series and binding files
  // into inventory requires leaving Observe. Responses name paths relative to the root only.
  // -------------------------------------------------------------------------------------------
  const seriesImportFoldersQuery = z.object({ rootId: z.string().min(1).max(160) }).strict();
  const seriesImportSuggestQuery = z
    .object({
      rootId: z.string().min(1).max(160),
      folder: z.string().min(1).max(1024),
      q: z.string().trim().min(1).max(200).optional(),
      year: z.coerce.number().int().min(1870).max(2200).optional(),
    })
    .strict();
  const seriesImportTarget = {
    rootId: z.string().min(1).max(160),
    folder: z.string().min(1).max(1024),
    slotKey: z.string().regex(/^[\w.-]{1,64}$/),
  };
  const seriesImportPreviewBody = z
    .object({ ...seriesImportTarget, seriesIdentityId: z.string().uuid() })
    .strict();
  const seriesImportAddBody = z
    .object({ ...seriesImportTarget, series: addSeriesBodySchema })
    .strict();
  const seriesImportApplyBody = z.object({ previewReportId: z.string().uuid() }).strict();
  const seriesImportJobParams = z.object({ id: z.string().uuid() }).strict();

  /** The chosen version must be a slot of the profile the series uses (or would use). */
  const assertSeriesImportSlot = async (profileId: string | null, slotKey: string) => {
    if (!(await profileSlots(db, profileId)).some((slot) => slot.key === slotKey))
      throw new SeriesImportError("The chosen version is not part of the series' setup.");
  };
  const seriesProfileId = async (seriesIdentityId: string) => {
    const series = await db
      .selectFrom("series")
      .select("representation_profile_id")
      .where("identity_id", "=", seriesIdentityId)
      .executeTakeFirst();
    if (!series) throw new SeriesImportError("The series is not in the library.");
    return series.representation_profile_id;
  };

  app.get(
    "/recovery/video/series-import/folders",
    { schema: { querystring: seriesImportFoldersQuery, tags: ["recovery"] } },
    async (req) => {
      requireAdmin(req);
      const query = req.query as z.infer<typeof seriesImportFoldersQuery>;
      try {
        const root = seriesImportRoot(roots(), query.rootId);
        return { rootId: root.id, ...(await listSeriesImportFolders(db, root)) };
      } catch (error) {
        return seriesImportError(error);
      }
    }
  );

  app.get(
    "/recovery/video/series-import/suggest",
    { schema: { querystring: seriesImportSuggestQuery, tags: ["recovery"] } },
    async (req) => {
      requireAdmin(req);
      const query = req.query as z.infer<typeof seriesImportSuggestQuery>;
      try {
        seriesImportRoot(roots(), query.rootId);
        return await suggestSeriesForFolder(db, runtime.tmdb, {
          folder: normaliseImportFolder(query.folder),
          q: query.q,
          year: query.year,
        });
      } catch (error) {
        return seriesImportError(error);
      }
    }
  );

  app.get(
    "/recovery/video/series-import/jobs/:id",
    { schema: { params: seriesImportJobParams, tags: ["recovery"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof seriesImportJobParams>;
      const job = await db
        .selectFrom("jobs")
        .select(["id", "status", "payload", "result", "error", "phase", "progress_current", "progress_total"])
        .where("id", "=", id)
        .where("type", "=", SERIES_IMPORT_JOB)
        .executeTakeFirst();
      if (!job) throw new AppError(ErrorCode.NOT_FOUND, "Import job not found", 404);
      let error: string | null = null;
      if (job.error) {
        try {
          error = String((JSON.parse(job.error) as { message?: unknown }).message ?? "") || null;
        } catch {
          error = null;
        }
      }
      const payload = JSON.parse(job.payload) as { mode?: string };
      return {
        id: job.id,
        mode: payload.mode === "apply" ? "apply" : "preview",
        status: job.status,
        phase: job.phase,
        progress: { current: job.progress_current, total: job.progress_total },
        error: error?.slice(0, 500) ?? null,
        report: job.status === "succeeded" && job.result ? JSON.parse(job.result) : null,
      };
    }
  );

  app.post(
    "/recovery/video/series-import/add",
    { schema: { body: seriesImportAddBody, tags: ["recovery"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const body = req.body as z.infer<typeof seriesImportAddBody>;
      try {
        const root = seriesImportRoot(roots(), body.rootId);
        const folder = await containImportFolder(root, body.folder);
        if (!body.series.tmdbId)
          throw new SeriesImportError("Choose the TMDB series this folder holds.");
        await assertSeriesImportSlot(body.series.representationProfileId ?? null, body.slotKey);
        // The one Add Series path: same reviewed, configuration-fenced transaction as POST /series.
        const added = await addSeriesToLibrary(db, runtime, actor, body.series, req.id);
        // A series already in the library keeps its own setup; check the version against it.
        if (added.payload.existed)
          await assertSeriesImportSlot(await seriesProfileId(added.payload.id), body.slotKey);
        const job = await enqueueSeriesImport(
          runtime.engine,
          {
            rootId: root.id,
            folder: folder.relative,
            seriesIdentityId: added.payload.id,
            slotKey: body.slotKey,
            mode: "preview",
          },
          req.id
        );
        reply.code(202);
        return { series: added.payload, previewJobId: job.id };
      } catch (error) {
        return seriesImportError(error);
      }
    }
  );

  app.post(
    "/recovery/video/series-import/preview",
    { schema: { body: seriesImportPreviewBody, tags: ["recovery"] } },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as z.infer<typeof seriesImportPreviewBody>;
      try {
        const root = seriesImportRoot(roots(), body.rootId);
        const folder = await containImportFolder(root, body.folder);
        await assertSeriesImportSlot(await seriesProfileId(body.seriesIdentityId), body.slotKey);
        const job = await enqueueSeriesImport(
          runtime.engine,
          {
            rootId: root.id,
            folder: folder.relative,
            seriesIdentityId: body.seriesIdentityId,
            slotKey: body.slotKey,
            mode: "preview",
          },
          req.id
        );
        reply.code(202);
        return { previewJobId: job.id };
      } catch (error) {
        return seriesImportError(error);
      }
    }
  );

  app.post(
    "/recovery/video/series-import/apply",
    { schema: { body: seriesImportApplyBody, tags: ["recovery"] } },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as z.infer<typeof seriesImportApplyBody>;
      const preview = await readSeriesImportPreview(db, body.previewReportId);
      if (!preview)
        throw new AppError(
          ErrorCode.CONFLICT,
          "The preview has not finished or is no longer available. Preview the folder again.",
          409
        );
      if (preview.report.ready === 0)
        throw new AppError(ErrorCode.CONFLICT, "The preview approved no files to register.", 409);
      const job = await enqueueSeriesImport(
        runtime.engine,
        {
          rootId: preview.payload.rootId,
          folder: preview.payload.folder,
          seriesIdentityId: preview.payload.seriesIdentityId,
          slotKey: preview.payload.slotKey,
          mode: "apply",
          previewReportId: body.previewReportId,
        },
        req.id
      );
      reply.code(202);
      return { applyJobId: job.id };
    }
  );

  app.post(
    "/recovery/video/reconstruct/preview",
    {
      schema: { body: movieReconstructionSchema, tags: ["recovery"] },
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
        body: movieReconstructionSchema.extend({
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

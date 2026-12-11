import { statfs } from "node:fs/promises";
import {
  AppError,
  AudioRenditionTargetSchema,
  ErrorCode,
  musicRenditionUpgradeCutoffSchema,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  lifecycleSchema,
  postRepresentationProfilesBodySchema_9eb8,
  putLibraryByKindByIdRepresentationProfileBodySchema,
  putRepresentationProfilesByIdRetentionByFileAssetIdHoldBodySchema,
  postRepresentationProfilesByIdRetentionBulkParamsSchema,
  postRepresentationProfilesBodySchema,
  requestSchema_363ba0e433,
  requestSchema_502d1140c6,
  putRepresentationProfilesByIdBodySchema_cd94,
  putLibraryByKindByIdRepresentationProfileParamsSchema,
  postRepresentationProfilesByIdRetentionBulkBodySchema,
  requestSchema_6d6a3d3a5d,
  putRepresentationProfilesByIdBodySchema,
  getRootFoldersQuerySchema,
  requestSchema_bc39bbe4a2,
  postRepresentationProfilesBodySchema_9631,
  deleteRootFoldersByIdParamsSchema,
  postRepresentationProfilesByIdRetentionByFileAssetIdParamsSchema,
  requestSchema_f27d8de8ef,
  postRootFoldersBodySchema,
} from "@mediarr/contracts/requests/representations";
import type { Db } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  RootFolderRepository,
  type RepresentationSlot,
} from "@mediarr/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { readRootFolderTitleCounts } from "../services/videoLibraryFilters.js";
import { assignItemRepresentationProfile } from "../services/itemRepresentationProfile.js";
import { representationProfileForecast } from "../services/representationLifecycle.js";
import {
  clearRetentionHold,
  retentionControlState,
  setRetentionHold,
} from "../services/representationRetentionControl.js";
import {
  representationSelectionError,
  type RepresentationSelection,
} from "../services/representationSelection.js";
import type { Runtime } from "../services/runtime.js";
import { beginConfigRestorePoint } from "../services/configRestorePoints.js";
import {
  ADD_DEFAULT_DOMAINS,
  addDefaultsBody,
  readAddDefaults,
  saveAddDefaults,
  type AddDefaultDomain,
  type AddDefaults,
} from "../services/addDefaults.js";

/**
 * Representation model API (M17): root folders + representation profiles. This is the
 * foundation surface; representation-aware acquisition/naming/Seerr binding land in M18–M20.
 */

/** How long one root title count is shared between reads of /root-folders. */
const ROOT_TITLE_COUNT_TTL_MS = 30_000;

const slotSchema = z.object({
  key: requestSchema_363ba0e433,
  label: requestSchema_f27d8de8ef,
  qualityProfileId: requestSchema_502d1140c6,
  rootFolderId: requestSchema_502d1140c6,
  clientTag: requestSchema_6d6a3d3a5d,
  required: requestSchema_bc39bbe4a2,
  audioTarget: AudioRenditionTargetSchema.optional(),
  upgradeCutoff: musicRenditionUpgradeCutoffSchema.optional(),
  lifecycle: lifecycleSchema.optional(),
});

export function registerRepresentationRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const roots = new RootFolderRepository(db);
  const profiles = new RepresentationProfileRepository(db, (trx) =>
    beginConfigRestorePoint(trx, {
      operation: "representation.profile.update",
      selection: [{ table: "representation_profiles", all: true }],
    })
  );

  const mutationProfiles = (req: FastifyRequest, operation: string) =>
    new RepresentationProfileRepository(db, async (trx) => {
      const authorize = currentAdminDatabaseWrite(req, runtime, operation);
      await authorize(trx);
      const finish = await beginConfigRestorePoint(trx, {
        operation,
        selection: [{ table: "representation_profiles", all: true }],
      });
      return async () => {
        await authorize(trx);
        await finish();
      };
    });
  const retentionForecast = async (profileId: string) => {
    const forecast = await representationProfileForecast(db, profileId);
    if (!forecast)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.representation_profile_not_found_or_d7af0da9f5"),
        404
      );
    return {
      ...forecast,
      slots: await Promise.all(
        forecast.slots.map(async (slot) => ({
          ...slot,
          retentionCandidates: await Promise.all(
            slot.retentionCandidates.map(async (candidate) => ({
              ...candidate,
              ...(await retentionControlState(db, {
                profileId,
                slotKey: slot.slot,
                fileAssetId: candidate.fileAssetId,
                eligibleSince: candidate.eligibleSince,
              })),
            }))
          ),
        }))
      ),
    };
  };

  const requireForecastCandidate = async (
    profileId: string,
    fileAssetId: string
  ): Promise<void> => {
    const forecast = await representationProfileForecast(db, profileId);
    const exists = forecast?.slots.some((slot) =>
      slot.retentionCandidates.some((candidate) => candidate.fileAssetId === fileAssetId)
    );
    if (!exists)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_file_is_not_a_32a233c246"),
        409
      );
  };

  // ---- root folders --------------------------------------------------------

  // The count scans every recorded video file, and several pages read this route: share one read briefly.
  let titleCountRead: { at: number; counts: Promise<Map<string, number>> } | null = null;
  const rootFolderTitleCounts = (): Promise<Map<string, number>> => {
    const now = Date.now();
    if (!titleCountRead || now - titleCountRead.at > ROOT_TITLE_COUNT_TTL_MS) {
      const read = { at: now, counts: readRootFolderTitleCounts(db) };
      read.counts.catch(() => {
        if (titleCountRead === read) titleCountRead = null;
      });
      titleCountRead = read;
    }
    return titleCountRead.counts;
  };

  app.get(
    "/root-folders",
    {
      schema: {
        querystring: getRootFoldersQuerySchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      const { domain } = req.query as { domain?: string };
      // VI061/FS057: free space per root, read-only; an unreadable or missing root reports null.
      const rows = await roots.list(domain);
      // VI069: titles in each root, by where their files are (see readRootFolderTitleCounts)
      const titleCounts = await rootFolderTitleCounts();
      return {
        rootFolders: await Promise.all(
          rows.map(async (row) => {
            const fs = await statfs(row.path).catch(() => null);
            const freeBytes = fs ? Number(fs.bavail) * Number(fs.bsize) : NaN;
            const totalBytes = fs ? Number(fs.blocks) * Number(fs.bsize) : NaN;
            return {
              ...row,
              freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
              totalBytes: Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : null,
              titleCount: titleCounts.get(row.id) ?? 0,
            };
          })
        ),
      };
    }
  );

  app.post(
    "/root-folders",
    {
      schema: {
        body: postRootFoldersBodySchema,
        tags: ["representations"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as { domain: string; path: string; label: string };
      const id = await roots.create(body);
      reply.code(201);
      return { id };
    }
  );

  app.delete(
    "/root-folders/:id",
    { schema: { params: deleteRootFoldersByIdParamsSchema, tags: ["representations"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      try {
        await roots.remove(id);
      } catch (error) {
        representationSelectionError(error);
      }
      return { ok: true as const };
    }
  );

  // ---- representation profiles ---------------------------------------------

  app.get(
    "/representation-profiles",
    {
      schema: {
        querystring: getRootFoldersQuerySchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      const { domain } = req.query as { domain?: string };
      const list = await profiles.list(domain);
      // ST019: the Settings-managed add defaults ride along for the Add title flow's domain.
      return (ADD_DEFAULT_DOMAINS as readonly string[]).includes(domain ?? "")
        ? { profiles: list, addDefaults: await readAddDefaults(db, domain as AddDefaultDomain) }
        : { profiles: list };
    }
  );

  /** ST019: per-domain starting values for Add title, managed in Settings. */
  app.get("/settings/add-defaults", { schema: { tags: ["representations"] } }, async () => ({
    defaults: Object.fromEntries(
      await Promise.all(
        ADD_DEFAULT_DOMAINS.map(
          async (domain) => [domain, await readAddDefaults(db, domain)] as const
        )
      )
    ),
  }));
  app.put(
    "/settings/add-defaults/:domain",
    {
      schema: {
        params: z.object({ domain: z.enum(ADD_DEFAULT_DOMAINS) }),
        body: addDefaultsBody,
        tags: ["representations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { domain } = req.params as { domain: AddDefaultDomain };
      const body = req.body as AddDefaults;
      if (body.setupId) {
        const setup = (await profiles.list(domain)).find((profile) => profile.id === body.setupId);
        if (!setup)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            "Unknown version setup for this domain",
            400
          );
      }
      return {
        defaults: await saveAddDefaults(db, domain, body, async (trx) => {
          if (!(await runtime.authorizeDatabaseMutation(trx, "settings.add-defaults")))
            throw new AppError(ErrorCode.EFFECT_DENIED, "Settings changes are disabled", 503);
        }),
      };
    }
  );

  /**
   * Read-only R3 storage/retention projection. Forecast bytes come only from observed same-slot file
   * sizes. Retention rows include live grace/protect/postpone state, but execution still rebuilds all
   * canonical policy, mapping, ownership and source facts before a journal can recycle anything.
   */
  app.get(
    "/representation-profiles/:id/forecast",
    { schema: { params: deleteRootFoldersByIdParamsSchema, tags: ["representations"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      return retentionForecast(id);
    }
  );

  /** Queue exactly one reviewed representation retirement through the canonical command path. */
  app.post(
    "/representation-profiles/:id/retention/:fileAssetId",
    {
      schema: {
        params: postRepresentationProfilesByIdRetentionByFileAssetIdParamsSchema,
        tags: ["representations"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const { id, fileAssetId } = req.params as { id: string; fileAssetId: string };
      const result = await runtime.commands.requestRepresentationRetention(
        { profileId: id, fileAssetId, createdBy: actor.id },
        req.id
      );
      if (result.status === "queued") reply.code(202);
      return result;
    }
  );

  /**
   * Bounded reviewed bulk request. This is orchestration only: every file still travels through the
   * same single-item live resolver, ownership proof, deletion journal and durable retention worker.
   */
  app.post(
    "/representation-profiles/:id/retention/bulk",
    {
      schema: {
        params: postRepresentationProfilesByIdRetentionBulkParamsSchema,
        body: postRepresentationProfilesByIdRetentionBulkBodySchema,
        tags: ["representations"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const { fileAssetIds } = req.body as { fileAssetIds: string[] };
      const unique = [...new Set(fileAssetIds)];
      const results: {
        fileAssetId: string;
        status: "queued" | "plan_only" | "review_required" | "failed";
        result?: Awaited<ReturnType<typeof runtime.commands.requestRepresentationRetention>>;
        error?: string;
      }[] = [];
      for (const fileAssetId of unique) {
        try {
          const result = await runtime.commands.requestRepresentationRetention(
            { profileId: id, fileAssetId, createdBy: actor.id },
            req.id
          );
          results.push({ fileAssetId, status: result.status, result });
        } catch (error) {
          results.push({
            fileAssetId,
            status: "failed",
            error:
              error instanceof Error ? error.message.slice(0, 500) : "retention request failed",
          });
        }
      }
      if (results.some((result) => result.status === "queued")) reply.code(202);
      return {
        requested: unique.length,
        queued: results.filter((result) => result.status === "queued").length,
        planOnly: results.filter((result) => result.status === "plan_only").length,
        reviewRequired: results.filter((result) => result.status === "review_required").length,
        failed: results.filter((result) => result.status === "failed").length,
        results,
      };
    }
  );

  /** Protect indefinitely or postpone a currently observed managed-retention candidate. */
  app.put(
    "/representation-profiles/:id/retention/:fileAssetId/hold",
    {
      schema: {
        params: postRepresentationProfilesByIdRetentionByFileAssetIdParamsSchema,
        body: putRepresentationProfilesByIdRetentionByFileAssetIdHoldBodySchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id, fileAssetId } = req.params as { id: string; fileAssetId: string };
      const body = req.body as {
        mode: "protect" | "postpone";
        until?: string | null;
        reason?: string | null;
      };
      await requireForecastCandidate(id, fileAssetId);
      try {
        return {
          hold: await setRetentionHold(db, fileAssetId, {
            mode: body.mode,
            until: body.until ?? null,
            reason: body.reason ?? null,
            createdBy: actor.id,
          }),
        };
      } catch (error) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          error instanceof Error ? error.message : "invalid retention hold",
          400
        );
      }
    }
  );

  /** Clearing protection is non-destructive; any later retirement still rebuilds all safety evidence. */
  app.delete(
    "/representation-profiles/:id/retention/:fileAssetId/hold",
    {
      schema: {
        params: postRepresentationProfilesByIdRetentionByFileAssetIdParamsSchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id, fileAssetId } = req.params as { id: string; fileAssetId: string };
      if (!(await profiles.get(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.representation_profile_not_found_1cd6605fe4"),
          404
        );
      return { cleared: await clearRetentionHold(db, fileAssetId) };
    }
  );

  app.post(
    "/representation-profiles",
    {
      schema: {
        body: z.object({
          name: postRepresentationProfilesBodySchema,
          domain: postRepresentationProfilesBodySchema_9eb8,
          slots: z.array(slotSchema).min(1),
          isDefault: postRepresentationProfilesBodySchema_9631,
        }),
        tags: ["representations"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        name: string;
        domain: string;
        slots: RepresentationSlot[];
        isDefault: boolean;
      };
      try {
        const id = await mutationProfiles(req, "representation.profile.create").create(body);
        reply.code(201);
        return { id };
      } catch (err) {
        representationSelectionError(err);
      }
    }
  );

  app.put(
    "/representation-profiles/:id",
    {
      schema: {
        params: deleteRootFoldersByIdParamsSchema,
        body: z.object({
          name: putRepresentationProfilesByIdBodySchema,
          slots: z.array(slotSchema).min(1).optional(),
          isDefault: putRepresentationProfilesByIdBodySchema_cd94,
        }),
        tags: ["representations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as { name?: string; slots?: RepresentationSlot[]; isDefault?: boolean };
      try {
        await mutationProfiles(req, "representation.profile.update").update(id, body);
        return { ok: true as const };
      } catch (err) {
        representationSelectionError(err);
      }
    }
  );

  app.delete(
    "/representation-profiles/:id",
    { schema: { params: deleteRootFoldersByIdParamsSchema, tags: ["representations"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      try {
        await mutationProfiles(req, "representation.profile.remove").remove(id);
      } catch (error) {
        representationSelectionError(error);
      }
      return { ok: true as const };
    }
  );

  /** Assign a representation profile to a movie or series (item-level override). */
  app.put(
    "/library/:kind/:id/representation-profile",
    {
      schema: {
        params: putLibraryByKindByIdRepresentationProfileParamsSchema,
        body: putLibraryByKindByIdRepresentationProfileBodySchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { kind, id } = req.params as { kind: "movie" | "series"; id: string };
      const body = req.body as RepresentationSelection & {
        representationProfileId: string | null;
        expectedCurrentRepresentationProfileId?: string | null;
      };
      await assignItemRepresentationProfile(db, kind, id, body);
      return { ok: true as const, representationProfileId: body.representationProfileId };
    }
  );
}

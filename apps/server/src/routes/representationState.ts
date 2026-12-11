import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { videoLibraryVisibilityPredicate } from "../services/videoLibraryFilters.js";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postLibraryMovieByIdRepresentationsBySlotSearchParamsSchema,
  putLibraryMovieByIdRepresentationsBySlotMonitorBodySchema,
  getLibraryMovieByIdRepresentationsParamsSchema,
} from "@mediarr/contracts/requests/representationState";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  RootFolderRepository,
  normalizeRepresentationLifecycle,
  resolveVideoSlot,
  readVideoRootOverrides,
  withRepresentationWrite,
} from "@mediarr/domain";
import type { TdarrSecondarySettings } from "@mediarr/integrations";
import type { FastifyInstance } from "fastify";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import { openSettings } from "../services/secret-fields.js";
import { secondaryEligibility } from "../services/tdarrSecondary.js";
import { slotCutoffEvidence, type SlotCutoff } from "../services/slotCutoff.js";

/**
 * Per-representation state for the movie UX (M21). Returns each slot in the movie's
 * representation profile with a human status the UI renders as a StateChip, the current file,
 * root folder, quality and monitor flag, plus a per-representation "search" action. This is the
 * data behind the Representations panel on the movie Detail page.
 */
export type RepresentationUiStatus =
  | "desired" // monitored, nothing yet, not currently searching
  | "present" // has a file at/above policy
  | "missing" // monitored + wanted + no file
  | "searching" // an acquire job is running for it
  | "downloading" // a grab for it is in flight
  | "imported" // just imported (present, recent)
  | "upgradable" // present but below cutoff / upgrade available
  | "retired"; // unmonitored

export function registerRepresentationStateRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  const profiles = new RepresentationProfileRepository(db);
  const roots = new RootFolderRepository(db);

  app.get(
    "/library/movie/:id/representations",
    {
      schema: { params: getLibraryMovieByIdRepresentationsParamsSchema, tags: ["representations"] },
    },
    async (req) => {
      const before = await currentVideoComparisonScope(req, db);
      const { id } = req.params as { id: string };
      const movie = await db
        .selectFrom("movies")
        .select(["identity_id", "representation_profile_id", "title"])
        .where("identity_id", "=", id)
        .where(videoLibraryVisibilityPredicate("movie", before.adult))
        .executeTakeFirst();
      if (!movie)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.movie_not_found_1e2b8a733c"),
          404
        );

      const edition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", id)
        .orderBy("is_default", "desc")
        .executeTakeFirst();

      const profile = await profiles.resolveForItem("movie", movie.representation_profile_id);
      const slots = profile?.slots ?? [
        {
          key: "default",
          label: "Standard",
          qualityProfileId: null,
          rootFolderId: null,
          clientTag: null,
          required: true,
        },
      ];

      // active jobs / grabs for this movie (search + download state)
      const jobs = await db
        .selectFrom("jobs")
        .select(["type", "status", "payload"])
        .where("resource_ref", "=", `movie:${id}`)
        .where("status", "in", ["queued", "running"])
        .execute();
      const searching = jobs.some((j) => j.type === "acquire.search");
      const grabs = await db
        .selectFrom("grabs")
        .selectAll()
        .where("resource_ref", "=", `movie:${id}`)
        .where("status", "in", ["sent", "downloading"])
        .execute();

      const result = [];
      const cutoffs = new Map<string, Promise<SlotCutoff | null>>();
      const rootOverrides = await readVideoRootOverrides(db, { domain: "movie", id });
      const viewToken =
        rootOverrides.find((row) => row.pending_move_token)?.pending_move_token ?? undefined;
      for (const slot of slots) {
        const effective = profile
          ? await resolveVideoSlot(db, { domain: "movie", id }, profile, slot.key, viewToken)
          : null;
        const rep = edition
          ? await db
              .selectFrom("movie_representations")
              .selectAll()
              .where("edition_id", "=", edition.id)
              .where("slot_key", "=", slot.key)
              .executeTakeFirst()
          : undefined;
        const file = rep
          ? await db
              .selectFrom("movie_representation_files")
              .innerJoin(
                "file_assets",
                "file_assets.id",
                "movie_representation_files.file_asset_id"
              )
              .select(["file_assets.path", "file_assets.import_quality", "file_assets.size_bytes"])
              .where("movie_representation_files.representation_id", "=", rep.id)
              .where("file_assets.missing_since", "is", null)
              .executeTakeFirst()
          : undefined;

        // slot is "active" when explicitly monitored, or (no row yet) when required
        const monitored = rep ? rep.monitored === 1 : slot.required;
        // V4-C3 — match an in-flight grab to this slot by DURABLE identity first (the realized rep id,
        // then the canonical slot key), falling back to the legacy routing tag only for pre-migration
        // grabs. A clientTag edit no longer detaches a running grab from its slot in the UI.
        const grabForSlot = grabs.find(
          (g) =>
            (rep != null && g.representation_slot_id === rep.id) ||
            (g.representation_slot_key != null && g.representation_slot_key === slot.key) ||
            (g.representation_slot_id == null &&
              g.representation_slot_key == null &&
              (g.representation_slot ?? "") === (slot.clientTag ?? slot.key))
        );

        let status: RepresentationUiStatus;
        if (!monitored) status = "retired";
        else if (grabForSlot)
          status = grabForSlot.status === "downloading" ? "downloading" : "searching";
        else if (file) status = rep?.status === "upgradable" ? "upgradable" : "present";
        else if (searching) status = "searching";
        else status = slot.required || monitored ? "missing" : "desired";

        let rootPath: string | null = null;
        const effectiveRootId = effective
          ? effective.roots.placementRootFolderId
          : slot.rootFolderId;
        if (effectiveRootId) rootPath = (await roots.get(effectiveRootId))?.path ?? null;

        // FS067 — whether the current file already meets this slot's quality cutoff
        let cutoff: SlotCutoff | null = null;
        if (file) {
          const policyId = rep?.quality_profile_id ?? slot.qualityProfileId ?? null;
          const key = `${policyId ?? "default"}|${file.import_quality ?? ""}|${file.path}`;
          if (!cutoffs.has(key))
            cutoffs.set(key, slotCutoffEvidence(db, policyId, file.import_quality, file.path));
          cutoff = await cutoffs.get(key)!;
        }

        result.push({
          slot: slot.key,
          label: slot.label,
          monitored,
          required: slot.required,
          status,
          cutoff,
          quality: file?.import_quality ?? null,
          filePath: file?.path ?? null,
          sizeBytes: file ? Number(file.size_bytes ?? 0) : null,
          rootPath,
          ...(effective &&
          (effective.roots.overrideRevision > 0 ||
            effective.roots.primaryOverrideRevision > 0 ||
            effective.roots.pendingMoveToken !== null)
            ? { rootPolicy: effective.roots }
            : {}),
          clientTag: slot.clientTag ?? null,
          lifecycle: normalizeRepresentationLifecycle(slot.lifecycle),
        });
      }
      if ((await currentVideoComparisonScope(req, db)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Representation review scope changed", 403);
      return {
        movie: { id: movie.identity_id, title: movie.title },
        profile: profile?.name ?? null,
        representations: result,
      };
    }
  );

  /** Search a single representation (M21 per-representation action). */
  app.post(
    "/library/movie/:id/representations/:slot/search",
    {
      schema: {
        params: postLibraryMovieByIdRepresentationsBySlotSearchParamsSchema,
        tags: ["representations"],
      },
    },
    async (req, reply) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const { id, slot } = req.params as { id: string; slot: string };
      const jobId = await runtime.engine.enqueue(
        "acquire.search",
        { resourceRef: `movie:${id}`, representationSlot: slot },
        { correlationId: req.id }
      );
      reply.code(202);
      return { jobId };
    }
  );

  // Tdarr-generated secondary representations (TODO 49): which Tdarr integration (if any) makes a
  // version for this slot, whether this movie is eligible, and the request/collect history.
  const tdarrFor = async (slot: string) => {
    const rows = await db
      .selectFrom("integrations")
      .select(["id", "settings"])
      .where("kind", "=", "tdarr")
      .where("enabled", "=", 1)
      .execute();
    for (const row of rows) {
      const settings = openSettings(row.settings, runtime.secretBox) as {
        secondary?: TdarrSecondarySettings;
      };
      if (settings.secondary?.slotKey === slot) return { id: row.id, settings: settings.secondary };
    }
    return null;
  };

  app.get(
    "/library/movie/:id/representations/:slot/tdarr",
    {
      schema: {
        params: postLibraryMovieByIdRepresentationsBySlotSearchParamsSchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      const { id, slot } = req.params as { id: string; slot: string };
      const tdarr = await tdarrFor(slot);
      if (!tdarr)
        return {
          configured: false,
          eligible: false,
          reason: "no Tdarr version is configured for this slot",
          derivations: [],
        };
      const check = await secondaryEligibility(db, tdarr.settings, id);
      const derivations = await db
        .selectFrom("tdarr_derivations")
        .select(["id", "state", "error", "created_at", "updated_at"])
        .where("movie_id", "=", id)
        .where("slot_key", "=", slot)
        .orderBy("created_at", "desc")
        .limit(10)
        .execute();
      return { configured: true, eligible: check.eligible, reason: check.reason, derivations };
    }
  );

  app.post(
    "/library/movie/:id/representations/:slot/tdarr",
    {
      schema: {
        params: postLibraryMovieByIdRepresentationsBySlotSearchParamsSchema,
        tags: ["representations"],
      },
    },
    async (req, reply) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const { id, slot } = req.params as { id: string; slot: string };
      const tdarr = await tdarrFor(slot);
      if (!tdarr)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.no_tdarr_version_is_configured_7333e54e2c"),
          400
        );
      const check = await secondaryEligibility(db, tdarr.settings, id);
      if (!check.eligible) throw new AppError(ErrorCode.CONFLICT, check.reason, 409);
      const jobId = await runtime.engine.enqueue(
        "tdarr.secondary.request",
        { integrationId: tdarr.id, movieId: id },
        { correlationId: req.id, idempotencyKey: `tdarr-secondary:${id}:${slot}` }
      );
      reply.code(202);
      return { jobId };
    }
  );

  /** Toggle a representation's monitored flag (M21). Materializes the slot row if needed. */
  app.put(
    "/library/movie/:id/representations/:slot/monitor",
    {
      schema: {
        params: postLibraryMovieByIdRepresentationsBySlotSearchParamsSchema,
        body: putLibraryMovieByIdRepresentationsBySlotMonitorBodySchema,
        tags: ["representations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id, slot } = req.params as { id: string; slot: string };
      const { monitored } = req.body as { monitored: boolean };
      return withRepresentationWrite(db, async (trx) => {
        const movie = await trx
          .selectFrom("movies")
          .select("representation_profile_id")
          .where("identity_id", "=", id)
          .executeTakeFirstOrThrow();
        const profile = await new RepresentationProfileRepository(trx).resolveForItem(
          "movie",
          movie.representation_profile_id
        );
        const effective = profile
          ? await resolveVideoSlot(trx, { domain: "movie", id }, profile, slot)
          : null;
        const edition = await trx
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", id)
          .orderBy("is_default", "desc")
          .executeTakeFirst();
        if (!edition)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.movie_edition_not_found_b0bad96e86"),
            404
          );
        const existing = await trx
          .selectFrom("movie_representations")
          .select("id")
          .where("edition_id", "=", edition.id)
          .where("slot_key", "=", slot)
          .executeTakeFirst();
        if (existing) {
          await trx
            .updateTable("movie_representations")
            .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
            .where("id", "=", existing.id)
            .execute();
        } else {
          const { MovieRepresentationRepository } = await import("@mediarr/domain");
          await new MovieRepresentationRepository(trx).ensureSlot({
            editionId: edition.id,
            slotKey: slot,
            monitored,
            ...(effective
              ? {
                  rootFolderId: effective.slot.rootFolderId,
                  qualityProfileId: effective.slot.qualityProfileId,
                }
              : {}),
          });
        }
        return { ok: true as const };
      });
    }
  );
}

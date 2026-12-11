import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postMigrationArrFilesReconcileBodySchema,
  requestSchema_05cd5a9eb8,
  requestSchema_13d221558c,
  postConfigImportPreviewBodySchema,
  postConfigImportBodySchema,
  requestSchema_345f7a39ed,
  requestSchema_3a09295b5a,
  postMigrationArrApplyBodySchema,
  postMigrationAonarrApplyBodySchema,
  postMigrationProwlarrReconcileBodySchema,
  getMigrationReportsByIdParamsSchema,
  requestSchema_de560187af,
} from "@mediarr/contracts/requests/migration";
import { nowIso, type Db } from "@mediarr/database";
import { readDonorDatabase } from "@mediarr/donor-migration";
import {
  applyPlan,
  ArrProfileAssignmentError,
  customFormatSemanticKey,
  listArrProfileTargets,
  matchingProfile,
  planFromArr,
  planFromDonor,
  planFromMylar,
  planHash,
  readArrOwners,
  readArrHistory,
  readArrSnapshot,
  readMylarSnapshot,
  readProwlarrState,
  reconcileWithProwlarr,
  planProwlarrTakeover,
  redactPlan,
  storeReport,
  type ArrConnection,
  type MigrationPlan,
  type PlanItem,
} from "@mediarr/migration";
import { SafeHttpClient } from "@mediarr/networking";
import {
  validateCustomFormatSpec,
  validateDesiredFormats,
  validateQualityGroups,
} from "@mediarr/release-engine";
import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { sealColumn } from "../services/secret-fields.js";
import { createBackup } from "../services/backup.js";
import { ARR_APPS } from "../services/cutoverReadiness.js";
import { discoverArrApps } from "../services/dockerDiscovery.js";
import { readConflictReviews, reviewKey, writeConflictReviews } from "../services/migrationConflictReviews.js";
import type { Runtime } from "../services/runtime.js";
import { registerFormatRepairRoutes } from "./formatRepair.js";
import { registerArrQualityBasisRoutes } from "./arrQualityBases.js";
import { registerRadarrLinksRules } from "./radarrLinksRules.js";
import { registerSonarrLinksRules } from "./sonarrLinksRules.js";
import { registerArrProfileRoots } from "./arrProfileRoots.js";
import { registerRegistrationRoots } from "./registrationRoots.js";
import { registerDailyServices } from "./dailyServices.js";
import { registerProwlarrCredentials } from "./prowlarrCredentials.js";
import { ARR_BACKUP_MAX_BYTES, readArrBackup } from "../services/arrBackup.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminArrPolicyRepair, currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { assignItemRepresentationProfile } from "../services/itemRepresentationProfile.js";
import { beginMigrationConfigRestorePoint } from "../services/configRestorePoints.js";


const arrBodySchema = z.object({
  app: z.enum(ARR_APPS),
  url: requestSchema_345f7a39ed,
  apiKey: requestSchema_05cd5a9eb8,
  arrSizePolicy: requestSchema_3a09295b5a,
  arrProfileAssignments: requestSchema_de560187af,
  arrPolicyRepair: z.literal(true).optional(),
});

/**
 * Migration center (M14). Preview is pure read; apply pre-backs-up the Mediarr SQLite
 * database, executes the plan idempotently and stores a REDACTED provenance report.
 * NO file operation ever happens because configuration was migrated.
 */
export function registerMigrationRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: Pick<AppConfig, "allowPrivateHosts" | "dataDir" | "database" | "mediaRoots"> & Partial<Pick<AppConfig, "dockerDiscoveryUrl">>
): void {
  registerFormatRepairRoutes(app, db, runtime);
  registerArrQualityBasisRoutes(app, db, runtime);
  registerRadarrLinksRules(app, db, runtime, config);
  registerSonarrLinksRules(app, db, runtime, config);
  registerArrProfileRoots(app, db, runtime, config);
  registerRegistrationRoots(app, db, runtime, config);
  registerDailyServices(app, db, runtime, config);
  registerProwlarrCredentials(app, db, runtime, config);
  const backupInput = z.object({
    app: z.enum(["sonarr", "radarr"]),
    zipBase64: z.string().min(4).max(Math.ceil(ARR_BACKUP_MAX_BYTES / 3) * 4)
      .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
    arrSizePolicy: z.literal("native-reviewed").optional(),
  }).strict();
  async function backupPlan(body: z.infer<typeof backupInput>) {
    let snapshot;
    try {
      snapshot = await readArrBackup(Buffer.from(body.zipBase64, "base64"), body.app);
    } catch {
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Backup configuration is invalid, unsupported or exceeds the import budget", 400);
    }
    const plan = await planFromArr(db, snapshot, body.arrSizePolicy ? { arrSizePolicy: body.arrSizePolicy } : undefined);
    plan.unsupported.push({ area: "backup", name: "Configuration only",
      reason: "Imports reviewed profiles, formats, tags and supported indexers only. Library, accounts, API keys from config.xml, root paths, clients, schedules and history are not restored. No file operations or jobs start." });
    return plan;
  }
  const http = new SafeHttpClient({
    allowPrivateHosts: config.allowPrivateHosts ?? [],
    timeoutMs: 30_000,
  });
  const cipher = runtime.secretBox; // R6: seal imported credentials at rest (parity with live writes)

  /**
   * R7 immutable apply: load the preview report that apply must match. Rejects unknown ids, non-
   * preview reports, and legacy previews with no stored hash (which cannot be safely re-applied).
   */
  async function loadPreview(reportId: string) {
    const row = await db
      .selectFrom("migration_reports")
      .selectAll()
      .where("id", "=", reportId)
      .executeTakeFirst();
    if (!row)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.preview_not_found_de0ea0382d", { apiValue0: `${reportId}` }),
        404
      );
    if (row.mode !== "preview")
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.reportid_must_reference_a_preview_1a95c39b29"),
        400
      );
    if (!row.plan_hash)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.this_preview_predates_immutable_apply_de7399cdae"),
        400
      );
    return row;
  }

  /** R7: apply may execute the rebuilt plan ONLY if it matches the previewed plan hash. */
  function assertMatchesPreview(plan: MigrationPlan, previewHash: string): void {
    if (planHash(plan) !== previewHash) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_source_changed_since_preview_baf3e77be2"),
        409
      );
    }
  }

  async function buildArrPlan(body: z.infer<typeof arrBodySchema>): Promise<MigrationPlan> {
    if (body.arrPolicyRepair && (body.arrSizePolicy !== "native-reviewed" ||
        (body.app !== "radarr" && body.app !== "sonarr")))
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Scoped repair requires reviewed Radarr or Sonarr video policy.", 400);
    if (body.arrProfileAssignments?.length && !["radarr", "sonarr"].includes(body.app))
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.profile_assignments_require_radarr_or_5e630ef896"),
        400
      );
    if (body.app === "mylar") {
      // Mylar3 speaks its own API; identities + monitoring + donor status only (P1D slice 1)
      return planFromMylar(
        db,
        await readMylarSnapshot(http, { url: body.url, apiKey: body.apiKey })
      );
    }
    const conn: ArrConnection = { app: body.app, url: body.url, apiKey: body.apiKey };
    const snapshot = await readArrSnapshot(http, conn, body.arrPolicyRepair ? {
      existingSeriesTvdbIds: new Set(body.app === "sonarr"
        ? (await readArrOwners(db, "series")).map((owner) => owner.value)
        : []),
    } : undefined);
    let plan: MigrationPlan;
    try {
      plan = await planFromArr(
        db,
        snapshot,
        body.arrSizePolicy || body.arrProfileAssignments || body.arrPolicyRepair
          ? {
              ...(body.arrSizePolicy ? { arrSizePolicy: body.arrSizePolicy } : {}),
              ...(body.arrProfileAssignments
                ? { arrProfileAssignments: body.arrProfileAssignments }
                : {}),
              ...(body.arrPolicyRepair ? { arrPolicyRepair: true as const } : {}),
            }
          : undefined
      );
    } catch (error) {
      if (error instanceof ArrProfileAssignmentError)
        throw new AppError(ErrorCode.CONFLICT, error.message, 409);
      throw error;
    }
    // Prowlarr proxied indexers authenticate with the Prowlarr key itself
    for (const item of plan.items) {
      const payload = item.payload as { apiKey?: string };
      if (item.kind === "indexer" && payload.apiKey === "PROWLARR_API_KEY") {
        payload.apiKey = body.apiKey;
      }
    }
    return plan;
  }

  // Use the shared consistent online snapshot (including SQLite WAL) and manifest. A failed
  // backup must abort every apply path before configuration changes; rollback is not optional.
  async function requireMigrationEffect(
    effectClass: "FILESYSTEM_WRITE" | "CONFIG_MUTATION",
    operation: string
  ): Promise<void> {
    const grant = await runtime.effectBroker.authorize(effectClass, operation);
    if (!grant.granted)
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.migration_effect_denied_3e0dbafe56", {
          apiValue0: `${grant.reason}`,
        }),
        503
      );
  }

  // ST072: settings items (the Bazarr subtitle default) re-authorize in their own write transaction.
  // The *arr import carries its own op so the reviewed Observe allowlist names exactly this path.
  const arrApplyOptions = {
    beforeConfigurationMutation: (trx: Db, items: readonly PlanItem[]) => beginMigrationConfigRestorePoint(trx, items, cipher),
    authorizeSettingsMutation: (trx: Db) =>
      runtime.authorizeDatabaseMutation(trx, "migration.arr.subtitle-default"),
  };
  const migrationApplyOptions = {
    beforeConfigurationMutation: (trx: Db, items: readonly PlanItem[]) => beginMigrationConfigRestorePoint(trx, items, cipher),
    authorizeSettingsMutation: (trx: Db) =>
      runtime.authorizeDatabaseMutation(trx, "migration.subtitle-default"),
  };

  async function backupDatabase(operation = "migration.backup"): Promise<string> {
    // Donor reads/planning can outlive a mode switch after the route-entry check.
    await requireMigrationEffect("FILESYSTEM_WRITE", operation);
    const backup = await createBackup(db, config);
    return path.join(config.dataDir, "backups", backup.dbFile);
  }

  app.post("/migration/arr/backup/preview", {
    bodyLimit: 45 * 1024 ** 2, schema: { body: backupInput, tags: ["migration"] },
  }, async (req) => {
    await currentAdminReadScope(req, db);
    const plan = await backupPlan(req.body as z.infer<typeof backupInput>);
    await currentAdminReadScope(req, db);
    const reportId = await storeReport(db, plan, "preview", null);
    await currentAdminReadScope(req, db);
    return { reportId, plan: redactPlan(plan) };
  });
  app.post("/migration/arr/backup/apply", {
    bodyLimit: 45 * 1024 ** 2,
    schema: { body: backupInput.extend({ reportId: z.string().uuid() }), tags: ["migration"] },
  }, async (req) => {
    requireAdmin(req);
    const { reportId, ...input } = req.body as z.infer<typeof backupInput> & { reportId: string };
    const authorize = currentAdminDatabaseWrite(req, runtime, "migration.arr.backup-apply");
    const preview = await loadPreview(reportId);
    const stored = JSON.parse(preview.plan) as MigrationPlan;
    if (!/^backup-sha256:[a-f0-9]{64}$/.test(preview.source_location) ||
        stored.source.app !== input.app || stored.options?.arrSizePolicy !== input.arrSizePolicy)
      throw new AppError(ErrorCode.CONFLICT, "Backup source or reviewed policy changed; preview again", 409);
    const plan = await backupPlan(input);
    assertMatchesPreview(plan, preview.plan_hash!);
    if (!cipher && plan.items.some((item) => item.kind === "indexer" && item.action !== "skip-exists" &&
      typeof (item.payload as { apiKey?: unknown }).apiKey === "string" && (item.payload as { apiKey: string }).apiKey.length > 0))
      throw new AppError(ErrorCode.CONFLICT, "Configure the deployment encryption key before importing backup credentials", 409);
    await db.transaction().execute(authorize);
    const backupPath = await backupDatabase();
    await requireMigrationEffect("CONFIG_MUTATION", "migration.arr.backup-apply");
    const result = await applyPlan(db, plan, cipher, { ...arrApplyOptions, authorizeMutation: authorize });
    const applyReportId = await db.transaction().execute(async (trx) => {
      await authorize(trx); return storeReport(trx, plan, "apply", result);
    });
    return { reportId: applyReportId, previewReportId: reportId, backupPath, result, plan: redactPlan(plan) };
  });

  app.post(
    "/migration/arr/preview",
    { schema: { body: arrBodySchema, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const plan = await buildArrPlan(req.body as z.infer<typeof arrBodySchema>);
      try {
        const reportId = await storeReport(db, plan, "preview", null);
        return { reportId, plan: redactPlan(plan) };
      } catch (error) {
        if (error instanceof ArrProfileAssignmentError)
          throw new AppError(ErrorCode.CONFLICT, error.message, 409);
        throw error;
      }
    }
  );

  /**
   * ST122 (owner decision 2026-11-11): copy the grab/import history of an opted-in Radarr or Sonarr
   * (one whose settings were applied) as read-only imported history. Reads the old app only; writes
   * only Mediarr's own arr_history_imports rows; never drives a decision. Re-running is idempotent.
   */
  app.post(
    "/migration/arr/history/import",
    { schema: { body: postMigrationArrApplyBodySchema, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const { reportId, apiKey } = req.body as { reportId: string; apiKey: string };
      const preview = await loadPreview(reportId);
      const app = preview.source_app;
      if (app !== "radarr" && app !== "sonarr")
        throw new AppError(ErrorCode.VALIDATION_FAILED, "History can be imported from Radarr or Sonarr only.", 400, {
          reason: "ARR_HISTORY_APP",
        });
      const applied = await db
        .selectFrom("migration_reports")
        .select("id")
        .where("mode", "=", "apply")
        .where("source_app", "=", app)
        .where("source_location", "=", preview.source_location)
        .executeTakeFirst();
      if (!applied)
        throw new AppError(ErrorCode.CONFLICT, "Apply this app's settings first; history follows an opted-in app.", 409, {
          reason: "ARR_HISTORY_NOT_OPTED_IN",
        });
      await requireMigrationEffect("CONFIG_MUTATION", "migration.history-import");
      const { records, complete } = await readArrHistory(http, { app, url: preview.source_location, apiKey });
      const importedAt = nowIso();
      let stored = 0;
      for (let i = 0; i < records.length; i += 200) {
        const chunk = records.slice(i, i + 200).map((record) => ({
          source_id: record.sourceId,
          source_app: app,
          source_location: preview.source_location,
          event_type: record.eventType,
          source_title: record.sourceTitle,
          occurred_at: record.occurredAt,
          quality: record.quality,
          indexer: record.indexer,
          tmdb_id: record.tmdbId,
          tvdb_id: record.tvdbId,
          season_number: record.seasonNumber,
          episode_number: record.episodeNumber,
          imported_at: importedAt,
        }));
        const result = await db
          .insertInto("arr_history_imports")
          .values(chunk)
          .onConflict((conflict) => conflict.column("source_id").doNothing())
          .executeTakeFirst();
        stored += Number(result.numInsertedOrUpdatedRows ?? 0);
      }
      return { read: records.length, stored, complete };
    }
  );

  // SN066 (owner decision 2026-11-11): suggest the *arr apps running as containers on this host,
  // through an operator-provided read-only socket proxy. Read only; suggestions only fill the form.
  app.get("/migration/discover", { schema: { tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    try {
      return await discoverArrApps(config.dockerDiscoveryUrl ?? null);
    } catch {
      return { available: true as const, apps: [], unreachable: true as const };
    }
  });

  // ST119: review marks ("handled" / "later") on the "decision required" notes of one preview.
  const noteSchema = z.object({ area: z.string().min(1).max(64), name: z.string().min(1).max(512), reason: z.string().min(1).max(4096) }).strict();
  const previewNotes = async (reportId: string) => {
    const preview = await loadPreview(reportId);
    const plan = JSON.parse(preview.plan) as { conflicts?: { area?: unknown; name?: unknown; reason?: unknown }[] };
    const notes = (Array.isArray(plan.conflicts) ? plan.conflicts : []).map((note) => ({
      area: String(note.area ?? ""),
      name: String(note.name ?? ""),
      reason: String(note.reason ?? ""),
    }));
    return { location: preview.source_location, notes };
  };
  app.get(
    "/migration/conflict-reviews",
    { schema: { querystring: z.object({ reportId: z.string().min(1).max(128) }), tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const { location, notes } = await previewNotes((req.query as { reportId: string }).reportId);
      const reviews = await readConflictReviews(db, location);
      return {
        reviews: notes.map((note) => ({ ...note, state: reviews.get(reviewKey(note.area, note.name, note.reason)) ?? null })),
      };
    }
  );
  app.put(
    "/migration/conflict-reviews",
    {
      schema: {
        body: z
          .object({
            reportId: z.string().min(1).max(128),
            items: z.array(noteSchema).min(1).max(500),
            state: z.enum(["handled", "later"]).nullable(),
          })
          .strict(),
        tags: ["migration"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const body = req.body as { reportId: string; items: { area: string; name: string; reason: string }[]; state: "handled" | "later" | null };
      const { location, notes } = await previewNotes(body.reportId);
      const known = new Set(notes.map((note) => reviewKey(note.area, note.name, note.reason)));
      if (body.items.some((item) => !known.has(reviewKey(item.area, item.name, item.reason))))
        throw new AppError(ErrorCode.CONFLICT, "A note is no longer in this preview. Preview again.", 409, { reason: "CONFLICT_REVIEW_STALE" });
      await writeConflictReviews(db, location, body.items, body.state, actor.id);
      return { updated: body.items.length, state: body.state };
    }
  );

  app.get("/migration/arr/profile-targets", { schema: { tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    return { targets: await listArrProfileTargets(db) };
  });

  app.post(
    "/migration/arr/apply",
    {
      schema: {
        body: postMigrationArrApplyBodySchema,
        tags: ["migration"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { reportId, apiKey } = req.body as { reportId: string; apiKey: string };
      // R7: apply references the immutable preview and re-supplies only the secret (never stored).
      const preview = await loadPreview(reportId);
      if (!ARR_APPS.includes(preview.source_app as (typeof ARR_APPS)[number])) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.preview_is_not_an_arr_16eb2bc56f", {
            apiValue0: `${reportId}`,
          }),
          400
        );
      }
      // rebuild from the SAME source the preview recorded — the operator cannot redirect apply
      const storedPlan = JSON.parse(preview.plan) as MigrationPlan;
      const plan = await buildArrPlan(
        arrBodySchema.parse({
          app: preview.source_app as (typeof ARR_APPS)[number],
          url: preview.source_location,
          apiKey,
          ...(storedPlan.options?.arrSizePolicy === "native-reviewed"
            ? { arrSizePolicy: "native-reviewed" as const }
            : {}),
          ...(storedPlan.options?.arrProfileAssignments
            ? { arrProfileAssignments: storedPlan.options.arrProfileAssignments }
            : {}),
          ...(storedPlan.options?.arrPolicyRepair ? { arrPolicyRepair: true as const } : {}),
        })
      );
      assertMatchesPreview(plan, preview.plan_hash!);
      const repair = plan.options?.arrPolicyRepair;
      if (repair && plan.conflicts.some((note) => note.area === "arr-policy-repair"))
        throw new AppError(ErrorCode.CONFLICT, "Resolve the scored policy conflicts in the scoped preview first.", 409);
      const authorizeRepair = repair ? currentAdminArrPolicyRepair(req, runtime) : undefined;
      if (authorizeRepair) await db.transaction().execute(authorizeRepair);
      const backupPath = await backupDatabase("migration.arr.backup");
      await requireMigrationEffect("CONFIG_MUTATION", "migration.arr.apply");
      const result = await applyPlan(db, plan, cipher, repair ? {
        ...arrApplyOptions,
        ...(authorizeRepair ? { authorizeMutation: authorizeRepair } : {}),
        assignExistingArrProfile: async (trx, kind, id, profileId) => {
          const profile = await trx.selectFrom("representation_profiles").select("updated_at")
            .where("id", "=", profileId).executeTakeFirstOrThrow();
          await assignItemRepresentationProfile(trx, kind, id, {
            representationProfileId: profileId,
            expectedRepresentationProfileUpdatedAt: profile.updated_at,
            expectedCurrentRepresentationProfileId: null,
          }, true);
        },
      } : arrApplyOptions);
      if (!repair) await runtime.reloadNaming();
      const applyReportId = await storeReport(db, plan, "apply", result);
      await runtime.events.append("migration.applied", {
        correlationId: req.id,
        payload: {
          source: plan.source.app,
          reportId: applyReportId,
          previewReportId: reportId,
          created: result.created,
          failed: result.failed.length,
        },
      });
      return {
        reportId: applyReportId,
        previewReportId: reportId,
        backupPath,
        result,
        plan: redactPlan(plan),
      };
    }
  );

  /**
   * P0C — file truth reconciliation. Enqueues the durable `library.reconcile-donor-files` job: read
   * the donor's inventory and verify files read-only on Mediarr's mounts. Sonarr records evidence
   * without changing episode links. The donor API key is sealed for the job payload.
   */
  app.post(
    "/migration/arr/files/reconcile",
    {
      schema: {
        body: postMigrationArrFilesReconcileBodySchema,
        tags: ["migration"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as {
        app: "radarr" | "sonarr" | "lidarr";
        url: string;
        apiKey: string;
        mode: "preview" | "apply";
        pathMappings: { from: string; to: string }[];
      };
      if (!cipher) {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.secrets_are_locked_the_donor_c72a8a3b0b"),
          409
        );
      }
      const jobId = await runtime.engine.enqueue(
        "library.reconcile-donor-files",
        {
          app: body.app,
          url: body.url.replace(/\/+$/, ""),
          apiKeySealed: cipher.encrypt(body.apiKey),
          mode: body.mode,
          pathMappings: body.pathMappings,
        },
        { idempotencyKey: `${body.app}:${body.url}:${body.mode}`, correlationId: req.id }
      );
      return { jobId, mode: body.mode };
    }
  );

  /**
   * P0F slice 2 — Prowlarr reconciliation (preview only). Reads Prowlarr's indexers, statuses, app
   * profiles and tags, compares them with Mediarr's indexers by Prowlarr endpoint id (fallback: name)
   * and stores a secret-free `indexers-preview` report. Nothing is changed on either side.
   */
  app.post(
    "/migration/prowlarr/reconcile",
    {
      schema: {
        body: postMigrationProwlarrReconcileBodySchema,
        tags: ["migration"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { url: string; apiKey: string };
      const state = await readProwlarrState(http, { url: body.url, apiKey: body.apiKey });
      const rows = await db
        .selectFrom("indexers")
        .select(["id", "name", "protocol", "url", "enabled", "priority"])
        .execute();
      // evidence-based state per indexer (bounded by the indexer count; observatory ledger only)
      const views = [];
      for (const r of rows) {
        const health =
          r.enabled === 1 ? await runtime.indexerServices.planner.observatory.health(r.id) : null;
        views.push({
          id: r.id,
          name: r.name,
          protocol: r.protocol,
          url: r.url,
          enabled: r.enabled === 1,
          priority: r.priority,
          state:
            r.enabled !== 1
              ? "disabled"
              : health && health.lastSuccessAt
                ? health.state
                : "untested",
        });
      }
      const report = reconcileWithProwlarr(views, state);
      const reportId = randomUUID();
      await db
        .insertInto("migration_reports")
        .values({
          id: reportId,
          source_app: "prowlarr",
          source_version: state.source.version,
          source_location: state.source.location,
          mode: "indexers-preview",
          plan: JSON.stringify(report),
          result: null,
          created_at: nowIso(),
          plan_hash: null,
        })
        .execute();
      return { reportId, report };
    }
  );

  /**
   * ST120 — take over indexers that exist only in Prowlarr. Opt-in per indexer: the operator picks
   * them from a stored comparison report (the reviewed preview), re-enters the Prowlarr API key, and
   * this guarded apply re-reads Prowlarr live, re-plans against Mediarr's current indexers and
   * creates only indexers that are still missing, searchable and of a known protocol. Each becomes
   * Prowlarr's per-indexer Torznab/Newznab endpoint. Nothing is changed in Prowlarr; refused under
   * Observe/deny-all; the outcome is stored as a secret-free `indexers-apply` report.
   */
  app.post(
    "/migration/prowlarr/takeover",
    {
      schema: {
        body: z
          .object({
            reportId: z.string().uuid(),
            url: z.string().url(),
            apiKey: z.string().min(1).max(512),
            prowlarrIds: z.array(z.number().int().positive()).min(1).max(200),
          })
          .strict(),
        tags: ["migration"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { reportId: string; url: string; apiKey: string; prowlarrIds: number[] };
      const grant = await runtime.mutationGuard.authorize("migration.prowlarr.takeover", "mutate");
      if (!grant.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, grant.reason, 403);
      const reviewed = await db
        .selectFrom("migration_reports")
        .select(["plan", "source_location"])
        .where("id", "=", body.reportId)
        .where("source_app", "=", "prowlarr")
        .where("mode", "=", "indexers-preview")
        .executeTakeFirst();
      if (!reviewed)
        throw new AppError(ErrorCode.NOT_FOUND, "Compare with Prowlarr first; that report is the preview to review", 404);
      const base = body.url.replace(/\/+$/, "");
      if (reviewed.source_location !== base)
        throw new AppError(ErrorCode.CONFLICT, "The Prowlarr address differs from the reviewed comparison; compare again", 409);
      let reviewedMissing: number[] = [];
      try {
        const plan = JSON.parse(reviewed.plan) as { missingInMediarr?: { prowlarrId?: unknown }[] };
        reviewedMissing = (plan.missingInMediarr ?? [])
          .map((item) => item.prowlarrId)
          .filter((id): id is number => typeof id === "number");
      } catch {
        throw new AppError(ErrorCode.CONFLICT, "The stored comparison cannot be read; compare again", 409);
      }
      const unreviewed = body.prowlarrIds.filter((id) => !reviewedMissing.includes(id));
      if (unreviewed.length)
        throw new AppError(
          ErrorCode.CONFLICT,
          `Indexer(s) ${unreviewed.join(", ")} were not in the reviewed comparison; compare again`,
          409
        );
      const state = await readProwlarrState(http, { url: base, apiKey: body.apiKey });
      const result = await db.transaction().execute(async (trx) => {
        const rows = await trx
          .selectFrom("indexers")
          .select(["id", "name", "protocol", "url", "enabled", "priority"])
          .execute();
        const plan = planProwlarrTakeover(
          rows.map((row) => ({
            id: row.id,
            name: row.name,
            protocol: row.protocol,
            url: row.url,
            enabled: row.enabled === 1,
            priority: row.priority,
          })),
          state,
          body.prowlarrIds
        );
        const created: { prowlarrId: number; id: string; name: string }[] = [];
        const now = nowIso();
        for (const item of plan.items) {
          const id = randomUUID();
          await trx
            .insertInto("indexers")
            .values({
              id,
              name: item.name,
              protocol: item.protocol,
              enabled: item.enabled ? 1 : 0,
              priority: item.priority,
              url: item.url,
              api_key: sealColumn(body.apiKey, cipher),
              categories: "[]",
              disabled_domains: "[]",
              definition_id: null,
              settings: "{}",
              request_delay_ms: null,
              rate_limit_per_hour: null,
              query_limit_per_day: null,
              grab_limit_per_day: null,
              minimum_seeders: null,
              seed_ratio: null,
              seed_time_minutes: null,
              pack_seed_time_minutes: null,
              proxy: null,
              created_at: now,
              updated_at: now,
            })
            .execute();
          created.push({ prowlarrId: item.prowlarrId, id, name: item.name });
        }
        const reportId = randomUUID();
        await trx
          .insertInto("migration_reports")
          .values({
            id: reportId,
            source_app: "prowlarr",
            source_version: state.source.version,
            source_location: state.source.location,
            mode: "indexers-apply",
            plan: JSON.stringify({ reviewedReportId: body.reportId, items: plan.items, refused: plan.refused }),
            result: JSON.stringify({ created }),
            created_at: now,
            plan_hash: null,
          })
          .execute();
        return { reportId, created, refused: plan.refused };
      });
      await runtime.events.append("migration.prowlarr.takeover", {
        correlationId: req.id,
        payload: { reportId: result.reportId, created: result.created.length, refused: result.refused.length },
      });
      return result;
    }
  );

  const donorBodySchema = requestSchema_13d221558c;

  app.post(
    "/migration/aonarr/preview",
    { schema: { body: donorBodySchema, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const { sqlitePath } = req.body as z.infer<typeof donorBodySchema>;
      if (!existsSync(sqlitePath)) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.no_database_at_fb9c6d0435", {
            apiValue0: `${sqlitePath}`,
          }),
          400
        );
      }
      const snapshot = readDonorDatabase(sqlitePath);
      const plan = await planFromDonor(db, snapshot, sqlitePath);
      const reportId = await storeReport(db, plan, "preview", null);
      return { reportId, plan: redactPlan(plan) };
    }
  );

  app.post(
    "/migration/aonarr/apply",
    { schema: { body: postMigrationAonarrApplyBodySchema, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const { reportId } = req.body as { reportId: string };
      // R7: apply the exact plan that was previewed — the donor path comes from the stored preview.
      const preview = await loadPreview(reportId);
      if (preview.source_app !== "aonarr") {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.preview_is_not_an_aonarr_3f678b117f", {
            apiValue0: `${reportId}`,
          }),
          400
        );
      }
      const sqlitePath = preview.source_location;
      if (!existsSync(sqlitePath)) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.donor_database_no_longer_at_1342234d58", {
            apiValue0: `${sqlitePath}`,
          }),
          400
        );
      }
      const snapshot = readDonorDatabase(sqlitePath);
      const plan = await planFromDonor(db, snapshot, sqlitePath);
      assertMatchesPreview(plan, preview.plan_hash!);
      const backupPath = await backupDatabase();
      await requireMigrationEffect("CONFIG_MUTATION", "migration.apply");
      const result = await applyPlan(db, plan, cipher, migrationApplyOptions);
      await runtime.reloadNaming();
      const applyReportId = await storeReport(db, plan, "apply", result);
      await runtime.events.append("migration.applied", {
        correlationId: req.id,
        payload: {
          source: "aonarr",
          reportId: applyReportId,
          previewReportId: reportId,
          created: result.created,
          failed: result.failed.length,
        },
      });
      return {
        reportId: applyReportId,
        previewReportId: reportId,
        backupPath,
        result,
        plan: redactPlan(plan),
      };
    }
  );

  app.get("/migration/reports", { schema: { tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    const rows = await db
      .selectFrom("migration_reports")
      .select([
        "id",
        "source_app",
        "source_version",
        "source_location",
        "mode",
        "created_at",
        "result",
      ])
      .orderBy("created_at", "desc")
      .limit(50)
      .execute();
    return {
      reports: rows.map((r) => ({
        id: r.id,
        sourceApp: r.source_app,
        sourceVersion: r.source_version,
        sourceLocation: r.source_location,
        mode: r.mode,
        createdAt: r.created_at,
        result: r.result ? (JSON.parse(r.result) as unknown) : null,
      })),
    };
  });

  app.get(
    "/migration/reports/:id/sonarr-holds",
    { schema: {
      params: getMigrationReportsByIdParamsSchema,
      querystring: z.object({
        after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
        reason: z.string().min(1).max(100).optional(),
      }),
      tags: ["migration"],
    } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { after, reason } = req.query as { after: number; reason?: string };
      const report = await db.selectFrom("migration_reports").select("id")
        .where("id", "=", id).where("source_app", "=", "sonarr")
        .where("mode", "in", ["files-preview", "files-apply"]).executeTakeFirst();
      if (!report) throw new AppError(ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.report_not_found_b0599f49b1", { apiValue0: id }), 404);
      let query = db.selectFrom("sonarr_report_holds").select(["position", "finding"])
        .where("report_id", "=", id).where("position", ">", after);
      if (reason) query = query.where("reason", "=", reason);
      const rows = await query.orderBy("position").limit(101).execute();
      const page = rows.slice(0, 100);
      return {
        findings: page.map(row => JSON.parse(row.finding) as unknown),
        nextAfter: rows.length > 100 ? page[99]!.position : null,
      };
    }
  );

  app.get(
    "/migration/reports/:id",
    { schema: { params: getMigrationReportsByIdParamsSchema, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const row = await db
        .selectFrom("migration_reports")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.report_not_found_b0599f49b1", { apiValue0: `${id}` }),
          404
        );
      return {
        id: row.id,
        sourceApp: row.source_app,
        mode: row.mode,
        createdAt: row.created_at,
        plan: JSON.parse(row.plan) as unknown,
        result: row.result ? (JSON.parse(row.result) as unknown) : null,
      };
    }
  );

  /** Seerr rewire assistant: after migrating FROM Radarr/Sonarr, Seerr is REPOINTED, never
   * migrated (MIGRATION_STRATEGY). The Integration Center issues the persona keys. */
  app.get("/migration/seerr-rewire", { schema: { tags: ["migration"] } }, async () => {
    const tokens = await db
      .selectFrom("api_tokens")
      .select(["name", "scopes", "revoked_at"])
      .where("revoked_at", "is", null)
      .execute();
    const hasScope = (scope: string): boolean =>
      tokens.some((t) => (JSON.parse(t.scopes) as string[]).includes(scope));
    return {
      steps: [
        "In Seerr → Settings → Services, edit the Radarr entry: keep hostname/port of Mediarr, set URL Base to /compat/radarr, paste a compat:radarr token as the API key.",
        "Do the same for Sonarr with URL Base /compat/sonarr and a compat:sonarr token.",
        "Re-select the quality profile and root folder Seerr shows (they now come from Mediarr).",
        "Send a test request; it appears in Mediarr's Activity ledger as compat.movie.added.",
      ],
      personas: {
        radarr: { urlBase: "/compat/radarr", tokenIssued: hasScope("compat:radarr") },
        sonarr: { urlBase: "/compat/sonarr", tokenIssued: hasScope("compat:sonarr") },
      },
      issueTokensAt: "/integrations (Integration Center → Seerr personas)",
    };
  });

  // ---- Config Studio export/import bundles ---------------------------------

  /** Naming template settings are `naming.<templateName>`; nothing else is importable as naming. */
  const NAMING_TEMPLATE_KEY = /^naming\.[a-z][A-Za-z0-9]{0,63}$/;

  interface ConfigBundle {
    version: 1;
    exportedAt: string;
    qualityProfiles: Record<string, unknown>[];
    customFormats: {
      name: string;
      spec: unknown;
      mediaDomains?: string[] | null;
      trashId?: string | null;
    }[];
    delayProfile: Record<string, unknown> | null;
    naming: Record<string, string>;
    indexers: Record<string, unknown>[];
    downloadClients: Record<string, unknown>[];
  }

  /** Secrets export as REFERENCES, never values — a bundle is safe to share/commit. */
  const secretRef = (kind: string, name: string, field: string) => ({
    $secretRef: `${kind}:${name}:${field}`,
  });

  const indexerEntry = (i: {
    name: string;
    protocol: string;
    url: string;
    api_key: string | null;
    categories: string;
    priority: number;
    enabled: number;
  }) => ({
    name: i.name,
    protocol: i.protocol,
    url: i.url,
    apiKey: i.api_key ? secretRef("indexer", i.name, "apiKey") : null,
    categories: JSON.parse(i.categories) as unknown,
    priority: i.priority,
    enabled: i.enabled === 1,
  });
  const clientEntry = (c: {
    name: string;
    kind: string;
    host: string | null;
    port: number | null;
    use_ssl: number;
    url_base: string | null;
    username: string | null;
    password: string | null;
    api_key: string | null;
    category: string | null;
    enabled: number;
    priority: number;
  }) => ({
    name: c.name,
    kind: c.kind,
    host: c.host,
    port: c.port,
    useSsl: c.use_ssl === 1,
    urlBase: c.url_base,
    username: c.username,
    password: c.password ? secretRef("download-client", c.name, "password") : null,
    apiKey: c.api_key ? secretRef("download-client", c.name, "apiKey") : null,
    category: c.category,
    enabled: c.enabled === 1,
    priority: c.priority,
  });

  /** The current configuration as a shareable bundle (secrets as references only). */
  const exportConfigBundle = async (): Promise<ConfigBundle> => {
    const profiles = await db.selectFrom("quality_profiles").selectAll().execute();
    const formats = await db.selectFrom("custom_formats").selectAll().execute();
    const activeDelay = await db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "delay.activeProfileId")
      .executeTakeFirst();
    const delayQuery = db.selectFrom("delay_profiles").selectAll();
    const delay = await (
      activeDelay
        ? delayQuery.where("id", "=", activeDelay.value)
        : delayQuery.orderBy("created_at").orderBy("id")
    ).executeTakeFirst();
    if (activeDelay && !delay)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.active_delay_profile_is_missing_631acb2b74"),
        409
      );
    const naming = await db
      .selectFrom("app_settings")
      .selectAll()
      .where("key", "like", "naming.%")
      .execute();
    const indexers = await db.selectFrom("indexers").selectAll().execute();
    const clients = await db.selectFrom("download_clients").selectAll().execute();
    const bundle: ConfigBundle = {
      version: 1,
      exportedAt: new Date().toISOString(),
      qualityProfiles: profiles.map((p) => ({
        name: p.name,
        allowed: JSON.parse(p.items) as unknown,
        qualityGroups: validateQualityGroups(
          p.quality_groups === null ? null : JSON.parse(p.quality_groups)
        ),
        cutoff: p.cutoff,
        upgradesAllowed: p.upgrades_allowed === 1,
        minFormatScore: p.min_format_score,
        cutoffFormatScore: p.cutoff_format_score,
        formatScores: (() => {
          const output: Record<string, number> = {};
          for (const [id, score] of Object.entries(
            JSON.parse(p.format_scores) as Record<string, number>
          )) {
            const exactId = formats.find((f) => f.id === id);
            const named = formats.filter((f) => f.name === id);
            const format = exactId ?? (named.length === 1 ? named[0] : undefined);
            if (!format) {
              if (score === 0 && named.length === 0) continue;
              throw new AppError(
                ErrorCode.CONFLICT,
                applicationMessage(
                  "apiMessage.profile_references_missing_or_ambiguous_ceabc40b4a",
                  { apiValue0: `${p.name}`, apiValue1: `${id}` }
                ),
                409
              );
            }
            if (
              Object.hasOwn(output, format.name) ||
              formats.filter((f) => f.name === format.name).length !== 1
            )
              throw new AppError(
                ErrorCode.CONFLICT,
                applicationMessage(
                  "apiMessage.profile_contains_ambiguous_custom_format_34a181b1ec",
                  { apiValue0: `${p.name}` }
                ),
                409
              );
            output[format.name] = score;
          }
          return output;
        })(),
      })),
      customFormats: formats.map((f) => ({
        name: f.name,
        spec: JSON.parse(f.spec) as unknown,
        mediaDomains: f.media_domains ? (JSON.parse(f.media_domains) as string[]) : null,
        trashId: f.trash_id,
      })),
      delayProfile: delay
        ? {
            name: delay.name,
            scope: "global-active",
            preferredProtocol: delay.preferred_protocol,
            torrentDelayMinutes: delay.torrent_delay_minutes,
            usenetDelayMinutes: delay.usenet_delay_minutes,
            bypassAboveFormatScore: delay.bypass_above_format_score,
            bypassIfHighestQuality: delay.bypass_if_highest_quality === 1,
            importNote:
              "Only the active global settings are included; inactive profiles and scoped assignments are not exported. Review delay settings manually on import.",
          }
        : null,
      naming: Object.fromEntries(naming.map((n) => [n.key, n.value])),
      indexers: indexers.map(indexerEntry),
      downloadClients: clients.map(clientEntry),
    };
    return bundle;
  };

  app.post("/config/export", { schema: { tags: ["config"] } }, async (req) => {
    requireAdmin(req);
    return exportConfigBundle();
  });

  /** Builds the reviewed migration plan for a bundle; secrets resolve only against existing rows. */
  const buildImportPlan = async (
    bundle: Partial<ConfigBundle>
  ): Promise<{ plan: MigrationPlan; unresolved: string[] }> => {
    /** {$secretRef: "kind:name:field"} resolves against EXISTING rows; unresolvable refs
     * import the entity without the secret and report it. */
    const unresolved: string[] = [];
    const resolveSecret = async (value: unknown): Promise<string | null> => {
      if (typeof value === "string") return value;
      const ref = (value as { $secretRef?: string } | null)?.$secretRef;
      if (!ref) return null;
      const [kind, name, field] = ref.split(":");
      // Existing rows hold encrypted credentials (R6): decrypt to plaintext here so applyPlan
      // can re-seal on insert (decrypt is a no-op on legacy plaintext).
      const open = (v: string | null | undefined): string | null =>
        v ? (cipher ? cipher.decrypt(v) : v) : null;
      if (kind === "indexer") {
        const row = await db
          .selectFrom("indexers")
          .select("api_key")
          .where("name", "=", name!)
          .executeTakeFirst();
        const secret = open(row?.api_key);
        if (secret) return secret;
      } else if (kind === "download-client") {
        const row = await db
          .selectFrom("download_clients")
          .select(["api_key", "password"])
          .where("name", "=", name!)
          .executeTakeFirst();
        const secret = open(field === "password" ? row?.password : row?.api_key);
        if (secret) return secret;
      }
      unresolved.push(ref);
      return null;
    };

    const items: PlanItem[] = [];
    for (const p of bundle.qualityProfiles ?? []) {
      if (!p || typeof p !== "object" || Array.isArray(p))
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.quality_profile_must_be_an_fcfd64115e"),
          400
        );
      const record = p as { name?: string; qualityGroups?: unknown };
      let qualityGroups;
      try {
        qualityGroups = validateQualityGroups(record.qualityGroups ?? null);
      } catch (error) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.invalid_quality_groups_b1954e893c", {
            apiValue0: `${(error as Error).message}`,
          }),
          400
        );
      }
      items.push({
        kind: "quality-profile",
        name: record.name ?? "unnamed",
        action: "create",
        provenance: "config bundle",
        payload: { ...record, qualityGroups },
      });
    }
    try {
      validateDesiredFormats(
        (bundle.customFormats ?? []).map((f) => ({
          ...f,
          spec: validateCustomFormatSpec(f.spec),
        }))
      );
    } catch (error) {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.invalid_custom_formats_de7f4bf580", {
          apiValue0: `${(error as Error).message}`,
        }),
        400
      );
    }
    for (const f of bundle.customFormats ?? []) {
      items.push({
        kind: "custom-format",
        name: f.name,
        action: "create",
        provenance: "config bundle",
        payload: f,
      });
    }
    if (bundle.naming && Object.keys(bundle.naming).length > 0) {
      // Naming imports write app settings: only naming template keys with text values are
      // accepted, so a bundle can never set runtime, security or other configuration keys.
      const invalid = Object.entries(bundle.naming as Record<string, unknown>).filter(
        ([key, value]) =>
          !NAMING_TEMPLATE_KEY.test(key) || typeof value !== "string" || value.length > 4096
      );
      if (invalid.length)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.bundle_naming_contains_entries_that_97fa7bc816", {
            apiValue0: `${invalid
              .slice(0, 5)
              .map(([key]) => key.slice(0, 80))
              .join(", ")}`,
          }),
          400
        );
      items.push({
        kind: "naming",
        name: "naming templates",
        action: "merge",
        provenance: "config bundle",
        payload: { settings: bundle.naming },
      });
    }
    for (const ix of bundle.indexers ?? []) {
      const record = ix as Record<string, unknown>;
      items.push({
        kind: "indexer",
        name: String(record.name ?? "unnamed"),
        action: "create",
        provenance: "config bundle",
        payload: { ...record, apiKey: await resolveSecret(record.apiKey) },
      });
    }
    for (const c of bundle.downloadClients ?? []) {
      const record = c as Record<string, unknown>;
      items.push({
        kind: "download-client",
        name: String(record.name ?? "unnamed"),
        action: "create",
        provenance: "config bundle",
        payload: {
          ...record,
          password: await resolveSecret(record.password),
          apiKey: await resolveSecret(record.apiKey),
        },
      });
    }

    const plan: MigrationPlan = {
      source: { app: "aonarr", version: "config-bundle-1", location: "uploaded bundle" },
      items,
      unsupported: [
        ...unresolved.map((ref) => ({
          area: "secret",
          name: ref,
          reason: "secret reference did not resolve — re-enter the credential after import",
        })),
        ...(bundle.delayProfile
          ? [
              {
                area: "delay-profile",
                name: "bundle delay settings",
                reason:
                  "Review the bundled global delay values in Settings. Bundles do not contain reviewed destination profile/selection evidence, so delay profiles are not overwritten automatically.",
              },
            ]
          : []),
      ],
      conflicts: [],
    };
    return { plan, unresolved };
  };

  type PreviewEffect = "create" | "unchanged" | "keep_existing" | "update" | "conflict";

  /**
   * What an import would do, per item, against the CURRENT configuration (read-only). Names are
   * the import key: an existing profile/indexer/client is kept as is; a differing custom format
   * would roll back the whole policy batch; naming keys are overwritten. The digest binds the
   * reviewed preview to the exact bundle and current state.
   */
  const previewImport = async (
    bundle: Partial<ConfigBundle>,
    plan: MigrationPlan,
    unresolved: string[]
  ) => {
    // Read the current state directly (not through the export), so a configuration the export
    // refuses (for example a missing active delay profile) can still be previewed and imported.
    const [namingRows, indexerRows, clientRows, profileRows, formatRows] = await Promise.all([
      db.selectFrom("app_settings").selectAll().where("key", "like", "naming.%").execute(),
      db.selectFrom("indexers").selectAll().execute(),
      db.selectFrom("download_clients").selectAll().execute(),
      db.selectFrom("quality_profiles").selectAll().orderBy("id").execute(),
      db.selectFrom("custom_formats").selectAll().orderBy("id").execute(),
    ]);
    const currentNaming = Object.fromEntries(namingRows.map((row) => [row.key, row.value]));
    const stable = (value: unknown): string =>
      JSON.stringify(value, (_key, inner: unknown) =>
        inner && typeof inner === "object" && !Array.isArray(inner)
          ? Object.fromEntries(
              Object.entries(inner as Record<string, unknown>).sort(([x], [y]) =>
                x < y ? -1 : x > y ? 1 : 0
              )
            )
          : inner
      );
    const changedFields = (incoming: unknown, existing: unknown): string[] => {
      if (!incoming || typeof incoming !== "object" || !existing || typeof existing !== "object")
        return [];
      const a = incoming as Record<string, unknown>,
        b = existing as Record<string, unknown>;
      return Object.keys(a)
        .filter((key) => stable(a[key]) !== stable(b[key]))
        .sort();
    };
    const byName = <T extends { name: string }>(rows: T[]) =>
      new Map(rows.map((row) => [row.name, row] as const));
    const existingEntries = {
      indexer: byName(indexerRows.map(indexerEntry)),
      "download-client": byName(clientRows.map(clientEntry)),
    } as const;
    const items: {
      kind: string;
      name: string;
      effect: PreviewEffect;
      changedFields: string[];
      note: string | null;
    }[] = [];
    for (const item of plan.items) {
      if (item.kind === "naming") {
        const settings = (item.payload as { settings: Record<string, string> }).settings;
        for (const [key, value] of Object.entries(settings)) {
          const before = currentNaming[key];
          items.push({
            kind: "naming",
            name: key,
            effect: before === undefined ? "create" : before === value ? "unchanged" : "update",
            changedFields: before !== undefined && before !== value ? ["value"] : [],
            note: null,
          });
        }
        continue;
      }
      if (item.kind === "quality-profile") {
        // The same predicate the import uses: a same-name profile must match exactly.
        try {
          const matched = await matchingProfile(db, item.payload as never);
          items.push({
            kind: item.kind,
            name: item.name,
            effect: matched ? "unchanged" : "create",
            changedFields: [],
            note: null,
          });
        } catch (error) {
          items.push({
            kind: item.kind,
            name: item.name,
            effect: "conflict",
            changedFields: [],
            note: `${(error as Error).message}. The import refuses the whole profile and format batch.`,
          });
        }
        continue;
      }
      if (item.kind === "custom-format") {
        const payload = item.payload as {
          name: string;
          spec: unknown;
          mediaDomains?: string[] | null;
        };
        const matches = formatRows.filter((row) => row.name === payload.name);
        const differs =
          matches.length > 1 ||
          (matches[0] !== undefined &&
            (customFormatSemanticKey(JSON.parse(matches[0].spec)) !==
              customFormatSemanticKey(payload.spec) ||
              JSON.stringify(
                matches[0].media_domains ? JSON.parse(matches[0].media_domains) : null
              ) !== JSON.stringify(payload.mediaDomains ?? null)));
        items.push({
          kind: item.kind,
          name: item.name,
          effect: !matches.length ? "create" : differs ? "conflict" : "unchanged",
          changedFields: [],
          note: differs
            ? "An existing custom format with this name differs; the import refuses the whole profile and format batch."
            : null,
        });
        continue;
      }
      const kind = item.kind as keyof typeof existingEntries;
      const prior = existingEntries[kind]?.get(item.name);
      const incomingEntry = (kind === "indexer" ? bundle.indexers : bundle.downloadClients)?.find(
        (entry) => String((entry as { name?: unknown }).name ?? "") === item.name
      );
      const fields = prior ? changedFields(incomingEntry, prior) : [];
      items.push({
        kind: item.kind,
        name: item.name,
        effect: !prior ? "create" : fields.length ? "keep_existing" : "unchanged",
        changedFields: fields,
        note:
          fields.length && prior
            ? "An entry with this name exists and is kept unchanged; differences are not applied."
            : null,
      });
    }
    const counts = Object.fromEntries(
      (["create", "unchanged", "keep_existing", "update", "conflict"] as const).map((effect) => [
        effect,
        items.filter((entry) => entry.effect === effect).length,
      ])
    ) as Record<PreviewEffect, number>;
    const digest = createHash("sha256")
      .update(
        stable({
          bundle: { ...bundle, exportedAt: null },
          unresolved,
          current: {
            naming: currentNaming,
            indexers: indexerRows.map(indexerEntry),
            clients: clientRows.map(clientEntry),
            profiles: profileRows,
            formats: formatRows,
          },
        })
      )
      .digest("hex");
    return {
      version: 1 as const,
      items,
      counts,
      unresolvedSecrets: unresolved,
      unsupported: plan.unsupported,
      digest,
    };
  };

  app.post(
    "/config/import/preview",
    {
      schema: {
        body: postConfigImportPreviewBodySchema,
        tags: ["config"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const bundle = (req.body as { bundle: Partial<ConfigBundle> }).bundle;
      if (bundle.version !== 1)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.unsupported_bundle_version_b05aab825a"),
          400
        );
      const { plan, unresolved } = await buildImportPlan(bundle);
      return previewImport(bundle, plan, unresolved);
    }
  );

  app.post(
    "/config/import",
    {
      schema: {
        body: postConfigImportBodySchema,
        tags: ["config"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { bundle: Partial<ConfigBundle>; expectedPreviewDigest?: string };
      const bundle = body.bundle;
      if (bundle.version !== 1) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.unsupported_bundle_version_b05aab825a"),
          400
        );
      }

      const { plan, unresolved } = await buildImportPlan(bundle);
      if (body.expectedPreviewDigest !== undefined) {
        const current = await previewImport(bundle, plan, unresolved);
        if (current.digest !== body.expectedPreviewDigest)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.the_configuration_or_the_bundle_c89c8ee047"),
            409
          );
      }
      const backupPath = await backupDatabase();
      await requireMigrationEffect("CONFIG_MUTATION", "migration.apply");
      const result = await applyPlan(db, plan, cipher, migrationApplyOptions);
      await runtime.reloadNaming();
      const reportId = await storeReport(db, plan, "apply", result);
      return {
        reportId,
        backupPath,
        result,
        unresolvedSecrets: unresolved,
        unsupported: plan.unsupported,
      };
    }
  );
}

import { Observatory } from "@mediarr/indexers";
import type { AppConfig, SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postSystemBackupsByNameVerifyParamsSchema,
  requestSchema_d416aae869,
} from "@mediarr/contracts/requests/ops";
import type { Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import type { FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { verifyPassword } from "../services/passwords.js";
import { findUserById } from "../services/users.js";
import {
  backupsDir,
  createBackup,
  listBackups,
  pruneBackups,
  readRestorability,
  recordRestoreDrill,
  restoreDrill,
  verifyBackup,
} from "../services/backup.js";
import {
  createOffsiteS3,
  fetchOffsiteBackup,
  listOffsiteBackups,
  OffsiteBackupError,
  offsiteErrorText,
  offsiteTarget,
  readOffsiteStatus,
  recordOffsiteStatus,
  uploadOffsiteBackup,
  verifyOffsiteBackup,
} from "../services/offsiteBackup.js";
import { MutationGuard, RuntimeModeService } from "../services/operations.js";
import { pruneRetention } from "../services/retention.js";
import { S3RequestError } from "../services/s3Client.js";
import { buildSupportBundle } from "../services/supportBundle.js";
import { scheduleTimeline } from "../services/scheduleTimeline.js";
import { stuckSystemTasks } from "../services/stuckSystemTasks.js";
import { privacyScope } from "../services/adultScope.js";
import { backupPolicySchema, readBackupPolicy, readBackupSchedule, saveBackupPolicy, LEGACY_KEEP, type BackupPolicy } from "../services/backupPolicy.js";
import { offsiteSettingsSchema, readOffsiteBackupSettings, resolveOffsiteBackupSettings, saveOffsiteBackupSettings } from "../services/offsiteBackupSettings.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import type { Runtime } from "../services/runtime.js";

/** Operations surface (M15): backups, restore drills, retention, support bundle. */
export function registerOpsRoutes(app: FastifyInstance, db: Db, config: AppConfig, secretBox?: SecretBox, runtime?: Pick<Runtime, "authorizeDatabaseMutation">): void {
  app.get("/system/backups/offsite/settings", { schema: { tags: ["ops"] } }, async req => {
    requireAdmin(req);
    return readOffsiteBackupSettings(db, config, secretBox);
  });
  // Ordinary mutation: Observe and deny-all continue to refuse configuration changes centrally.
  app.put("/system/backups/offsite/settings", { schema: { tags: ["ops"], body: offsiteSettingsSchema } }, async req => {
    requireAdmin(req);
    if (!runtime) throw new AppError(ErrorCode.CONFLICT, "Current settings authority is unavailable.", 409);
    return saveOffsiteBackupSettings(db, config, secretBox, req.body as Parameters<typeof saveOffsiteBackupSettings>[3], currentAdminDatabaseWrite(req, runtime, "backup.offsite.settings"));
  });
  // FE016: the recurring tasks for today's timeline (read-only, administrators only)
  app.get("/system/schedules", { schema: { tags: ["ops"] } }, async (req) => {
    requireAdmin(req);
    return { schedules: await scheduleTimeline(db, await privacyScope(req, db)) };
  });

  /**
   * SN043: Run now for a recurring task. It does not run anything itself: it moves the schedule's
   * next beat to now, so the scheduler enqueues the job through the Job Engine on its next tick,
   * with the same idempotency key (a run already in flight is not doubled) and the same admission
   * check. A mutation without any deny-all exemption: Observe refuses it centrally.
   */
  app.post(
    "/system/schedules/:name/run",
    { schema: { params: z.object({ name: z.string().min(1).max(120) }), tags: ["ops"] } },
    async (req) => {
      requireAdmin(req);
      const { name } = req.params as { name: string };
      const row = await db.selectFrom("job_schedules").select(["name", "job_type", "enabled"]).where("name", "=", name).executeTakeFirst();
      if (!row || (!(await privacyScope(req, db)).adult && row.job_type.startsWith("adult.")))
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
      if (Number(row.enabled) !== 1)
        throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.scheduleDisabled"), 409);
      const at = new Date().toISOString();
      await db.updateTable("job_schedules").set({ next_run_at: at, updated_at: at }).where("name", "=", name).execute();
      return { name, requestedAt: at };
    }
  );

  // SN018: recurring tasks that run far longer than usual or keep failing (read-only, admins only)
  app.get("/system/stuck-tasks", { schema: { tags: ["ops"] } }, async (req) => {
    requireAdmin(req);
    return { tasks: await stuckSystemTasks(db, await privacyScope(req, db)) };
  });

  // Backup inventory is admin-operational: it exposes backup names/timestamps and the DB driver,
  // and every mutating sibling here is already admin-only, so reading it must be too.
  app.get("/system/backups", { schema: { tags: ["ops"] } }, async (req) => {
    requireAdmin(req);
    let offsiteUnavailable = false;
    const offsiteBackup = await resolveOffsiteBackupSettings(db, config, secretBox).catch(() => {
      offsiteUnavailable = true;
      return null;
    });
    return {
      driver: config.database.driver,
      backups: listBackups(config),
      restorability: readRestorability(config),
      offsite: offsiteBackup
        ? {
            configured: true,
            target: offsiteTarget(offsiteBackup),
            status: readOffsiteStatus(config),
          }
        : { configured: false, unavailable: offsiteUnavailable },
      ...(config.database.driver === "postgres"
        ? {
            note: "PostgreSQL deployments back up with a portable logical archive (R19); restore-drills run in a disposable database",
          }
        : {}),
    };
  });

  app.post("/system/backups", { schema: { tags: ["ops"] } }, async (req, reply) => {
    requireAdmin(req);
    // SQLite → VACUUM INTO snapshot; PostgreSQL → portable logical archive (R19). Both are real,
    // verifiable, restore-drillable backups.
    const backup = await createBackup(db, config);
    reply.code(201);
    return backup;
  });

  // ST107 (owner decision 2026-11-11): an administrator may download a backup after re-entering
  // the password. The ticket is single use, lives one minute, is held in memory only and is bound to
  // the backup and the account. Stored secrets stay sealed in the file; the key never leaves.
  const downloadTickets = new Map<string, { name: string; userId: string; expires: number }>();
  const DOWNLOAD_TICKET_MS = 60_000;
  // a stolen session must not be able to guess the password here: 5 wrong entries lock this for 15 minutes
  const PASSWORD_FAILURE_LIMIT = 5;
  const PASSWORD_LOCK_MS = 15 * 60_000;
  const passwordFailures = new Map<string, { count: number; since: number }>();
  app.post(
    "/system/backups/:name/download-ticket",
    {
      schema: {
        params: postSystemBackupsByNameVerifyParamsSchema,
        body: z.object({ password: z.string().min(1).max(1024) }).strict(),
        tags: ["ops"],
      },
    },
    async (req) => {
      const admin = requireAdmin(req);
      const { name } = req.params as { name: string };
      const { password } = req.body as { password: string };
      const failures = passwordFailures.get(admin.id);
      if (failures && Date.now() - failures.since > PASSWORD_LOCK_MS) passwordFailures.delete(admin.id);
      if ((passwordFailures.get(admin.id)?.count ?? 0) >= PASSWORD_FAILURE_LIMIT)
        throw new AppError(ErrorCode.RATE_LIMITED, "Too many wrong passwords. Try again in 15 minutes.", 429, {
          reason: "BACKUP_DOWNLOAD_LOCKED",
        });
      const user = await findUserById(db, admin.id);
      if (!user?.password_hash || !(await verifyPassword(user.password_hash, password))) {
        const current = passwordFailures.get(admin.id);
        passwordFailures.set(admin.id, { count: (current?.count ?? 0) + 1, since: current?.since ?? Date.now() });
        throw new AppError(ErrorCode.FORBIDDEN, "The password is not correct.", 403, { reason: "BACKUP_DOWNLOAD_PASSWORD" });
      }
      passwordFailures.delete(admin.id);
      if (!listBackups(config).some((backup) => backup.name === name))
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
      const now = Date.now();
      for (const [key, entry] of downloadTickets) if (entry.expires <= now) downloadTickets.delete(key);
      const ticket = randomBytes(32).toString("base64url");
      downloadTickets.set(ticket, { name, userId: admin.id, expires: now + DOWNLOAD_TICKET_MS });
      return { ticket, expiresAt: new Date(now + DOWNLOAD_TICKET_MS).toISOString() };
    }
  );

  app.get(
    "/system/backups/:name/download",
    {
      schema: {
        params: postSystemBackupsByNameVerifyParamsSchema,
        querystring: z.object({ ticket: z.string().min(16).max(128) }),
        tags: ["ops"],
      },
    },
    async (req, reply) => {
      const admin = requireAdmin(req);
      const { name } = req.params as { name: string };
      const { ticket } = req.query as { ticket: string };
      const entry = downloadTickets.get(ticket);
      downloadTickets.delete(ticket);
      if (!entry || entry.expires <= Date.now() || entry.name !== name || entry.userId !== admin.id)
        throw new AppError(ErrorCode.FORBIDDEN, "This download link is no longer valid. Enter your password again.", 403, {
          reason: "BACKUP_DOWNLOAD_TICKET",
        });
      const backup = listBackups(config).find((candidate) => candidate.name === name);
      const file = backup?.dbFile;
      if (!backup || !file || path.basename(file) !== file)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
      req.log.warn({ actorId: admin.id, backup: name, sizeBytes: backup.sizeBytes }, "backup downloaded");
      await new EventLog(db).append("backup.downloaded", {
        correlationId: req.id,
        payload: { backup: name, sizeBytes: backup.sizeBytes, actorUserId: admin.id },
      });
      reply
        .header("content-type", "application/octet-stream")
        .header("content-disposition", `attachment; filename="${file}"`)
        .header("x-mediarr-backup-sha256", backup.sha256);
      return reply.send(createReadStream(path.join(backupsDir(config), file)));
    }
  );

  app.post(
    "/system/backups/:name/verify",
    { schema: { params: postSystemBackupsByNameVerifyParamsSchema, tags: ["ops"] } },
    async (req) => {
      requireAdmin(req);
      const { name } = req.params as { name: string };
      return verifyBackup(config, name);
    }
  );

  app.post(
    "/system/backups/:name/restore-drill",
    { schema: { params: postSystemBackupsByNameVerifyParamsSchema, tags: ["ops"] } },
    async (req) => {
      requireAdmin(req);
      const { name } = req.params as { name: string };
      const result = await restoreDrill(config, name);
      // Only an existing backup can carry restorability evidence.
      if (listBackups(config).some((backup) => backup.name === name))
        recordRestoreDrill(config, name, result);
      return result;
    }
  );

  // Resolve current sealed settings for every operation, without mutating process configuration.
  const offsite = async () => {
    const offsiteBackup = await resolveOffsiteBackupSettings(db, config, secretBox);
    if (!offsiteBackup)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.no_offsite_backup_target_is_36195dd7f7"),
        409
      );
    const target = { ...config, offsiteBackup };
    return { target, s3: createOffsiteS3(target) };
  };
  const offsiteFailure = (error: unknown): never => {
    if (error instanceof AppError) throw error;
    if (error instanceof OffsiteBackupError)
      throw new AppError(ErrorCode.VALIDATION_FAILED, error.message, 422);
    if (error instanceof S3RequestError)
      throw new AppError(ErrorCode.INTERNAL, offsiteErrorText(error), 502);
    throw error;
  };
  const offsiteKeySchema = requestSchema_d416aae869;

  app.get("/system/backups/offsite", { schema: { tags: ["ops"] } }, async (req) => {
    requireAdmin(req);
    const { target, s3 } = await offsite();
    try {
      return {
        target: offsiteTarget(target.offsiteBackup),
        objects: await listOffsiteBackups(s3, target),
        status: readOffsiteStatus(config),
      };
    } catch (error) {
      return offsiteFailure(error);
    }
  });

  app.post(
    "/system/backups/:name/offsite",
    { schema: { params: postSystemBackupsByNameVerifyParamsSchema, tags: ["ops"] } },
    async (req) => {
      requireAdmin(req);
      const { name } = req.params as { name: string };
      const { target, s3 } = await offsite();
      try {
        const result = await uploadOffsiteBackup(s3, target, name);
        recordOffsiteStatus(config, {
          lastUpload: { ...result, at: new Date().toISOString(), ok: true },
        });
        return result;
      } catch (error) {
        if (!(error instanceof OffsiteBackupError))
          recordOffsiteStatus(config, {
            lastUpload: {
              name,
              at: new Date().toISOString(),
              ok: false,
              error: offsiteErrorText(error),
            },
          });
        return offsiteFailure(error);
      }
    }
  );

  app.post(
    "/system/backups/offsite/verify",
    {
      schema: {
        body: z.object({ key: offsiteKeySchema.optional() }).strict().optional(),
        tags: ["ops"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { target, s3 } = await offsite();
      const requested = (req.body as { key?: string } | undefined)?.key;
      try {
        const key = requested ?? (await listOffsiteBackups(s3, target))[0]?.key;
        if (!key) throw new OffsiteBackupError("No offsite backup exists yet");
        const result = await verifyOffsiteBackup(s3, target, key);
        recordOffsiteStatus(config, { lastVerify: { ...result, at: result.verifiedAt, ok: true } });
        return result;
      } catch (error) {
        recordOffsiteStatus(config, {
          lastVerify: {
            ...(requested ? { key: requested } : {}),
            at: new Date().toISOString(),
            ok: false,
            error: offsiteErrorText(error),
          },
        });
        return offsiteFailure(error);
      }
    }
  );

  app.post(
    "/system/backups/offsite/fetch",
    { schema: { body: z.object({ key: offsiteKeySchema }).strict(), tags: ["ops"] } },
    async (req, reply) => {
      requireAdmin(req);
      const { target, s3 } = await offsite();
      try {
        const fetched = await fetchOffsiteBackup(s3, target, (req.body as { key: string }).key);
        reply.code(201);
        return { name: fetched.name, ...fetched.manifest };
      } catch (error) {
        return offsiteFailure(error);
      }
    }
  );

  app.post("/system/backups/prune", { schema: { tags: ["ops"] } }, async (req) => {
    requireAdmin(req);
    return { removed: pruneBackups(config, await readBackupPolicy(db)) };
  });

  // ST104: schedule time and retention of the daily backup.
  app.get("/system/backups/policy", { schema: { tags: ["ops"] } }, async (req) => {
    requireAdmin(req);
    return {
      policy: await readBackupPolicy(db),
      legacyKeep: LEGACY_KEEP,
      schedule: await readBackupSchedule(db),
      timeZoneOffsetMinutes: -new Date().getTimezoneOffset(),
    };
  });
  app.put("/system/backups/policy", { schema: { body: backupPolicySchema, tags: ["ops"] } }, async (req) => {
    requireAdmin(req);
    const saved = await saveBackupPolicy(db, req.body as BackupPolicy);
    return { ...saved, schedule: await readBackupSchedule(db) };
  });

  app.post("/system/retention/prune", { schema: { tags: ["ops"] } }, async (req) => {
    requireAdmin(req);
    // D2b: the route is deny-all exempt (BOOKKEEPING_MAINTENANCE) and re-authorized here as the
    // reviewed MAINTENANCE op, so it stays default-closed if the allowlist entry is ever removed.
    const grant = await new MutationGuard(
      new RuntimeModeService(db),
      async () =>
        (
          await db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirst()
        )?.value === "1"
    ).authorize("route:system.retention.prune", "maintenance");
    if (!grant.allowed)
      throw new AppError(ErrorCode.EFFECT_DENIED, grant.reason, 503, { mode: grant.mode });
    return pruneRetention(db);
  });

  /** First-run onboarding status: which setup steps are done (the wizard reads this). Admin-only —
   * it enumerates the deployment's indexer/client/integration topology and configured personas. */
  app.get("/system/onboarding", { schema: { tags: ["ops"] } }, async (req, reply) => {
    requireAdmin(req);
    reply.header("Cache-Control", "no-store");
    const scope = await privacyScope(req, db);
    const count = async (
      table:
        | "indexers"
        | "download_clients"
        | "integrations"
        | "notification_targets"
        | "movies"
        | "series"
        | "artists"
        | "authors"
        | "audiobook_editions"
        | "periodical_publications"
        | "adult_scenes"
        | "comic_series"
        | "manga_series"
        | "podcast_shows"
        | "creators"
        | "games"
    ) => {
      const row = await db
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      return Number(row.n);
    };
    const tokens = await db
      .selectFrom("api_tokens")
      .select("scopes")
      .where("revoked_at", "is", null)
      .execute();
    const hasScope = (scope: string) =>
      tokens.some((t) => (JSON.parse(t.scopes) as string[]).includes(scope));
    // The first-run checklist must describe a unified Mediarr library, not just the Movie
    // aggregate. Standalone editions and publications also establish a library. The private domain
    // participates only for sessions that may already read it.
    const [
      indexers,
      downloadClients,
      integrations,
      notificationTargets,
      movies,
      series,
      artists,
      authors,
      audiobookEditions,
      periodicals,
      adultScenes,
      comics,
      manga,
      podcasts,
      creators,
      games,
    ] = await Promise.all([
      count("indexers"),
      count("download_clients"),
      count("integrations"),
      count("notification_targets"),
      count("movies"),
      count("series"),
      count("artists"),
      count("authors"),
      count("audiobook_editions"),
      count("periodical_publications"),
      scope.adult ? count("adult_scenes") : 0,
      count("comic_series"),
      count("manga_series"),
      count("podcast_shows"),
      count("creators"),
      count("games"),
    ]);
    // Read durable checks only: onboarding never contacts an indexer/client or upgrades
    // stored connection evidence into a promise about current network availability.
    const configuredIndexers = await db.selectFrom("indexers").select(["id", "enabled", "updated_at"]).execute();
    const indexerHealth = await new Observatory(db).summarize(
      configuredIndexers.map(row => row.id),
      { includeStaleTests: true },
    );
    const configuredClients = await db.selectFrom("download_clients as c")
      .leftJoin("download_client_health as h", "h.client_id", "c.id")
      .select(["c.enabled", "c.updated_at", "h.state", "h.last_test_at"]).execute();
    const evidenceDate = (value: string | null | undefined): string | null => {
      const time = value ? Date.parse(value) : NaN;
      return Number.isFinite(time) ? new Date(time).toISOString() : null;
    };
    const summarize = (rows: { enabled: number; state: string; at: string | null; changedAt: string | null }[]) => {
      const enabled = rows.filter(row => row.enabled === 1);
      const timestamps = enabled.flatMap(row => row.at ? [row.at] : []).sort();
      const stale = (row: typeof rows[number]) => row.at !== null && row.changedAt !== null && row.at < row.changedAt;
      return {
        configured: rows.length,
        enabled: enabled.length,
        usable: enabled.filter(row => row.state === "healthy" && row.at !== null && !stale(row)).length,
        untested: enabled.filter(row => !stale(row) && (row.state === "untested" || (row.state === "healthy" && row.at === null))).length,
        failed: enabled.filter(row => !stale(row) && row.state !== "healthy" && row.state !== "untested").length,
        stale: enabled.filter(stale).length,
        lastEvidenceAt: timestamps.at(-1) ?? null,
      };
    };
    const readiness = {
      indexers: summarize(configuredIndexers.map(row => {
        const health = indexerHealth.get(row.id);
        return { enabled: row.enabled, state: health?.state ?? "untested", at: evidenceDate(health?.evidenceAt), changedAt: evidenceDate(row.updated_at) };
      })),
      downloadClients: summarize(configuredClients.map(row => ({ enabled: row.enabled, state: row.state ?? "untested", at: evidenceDate(row.last_test_at), changedAt: evidenceDate(row.updated_at) }))),
    };
    return {
      readiness,
      steps: {
        indexers,
        downloadClients,
        integrations,
        notificationTargets,
        seerrPersonas: { radarr: hasScope("compat:radarr"), sonarr: hasScope("compat:sonarr") },
        libraryItems:
          movies + series + artists + authors + audiobookEditions + periodicals + adultScenes +
          comics + manga + podcasts + creators + games,
      },
      libraryRoots: {
        movie: config.dataDir,
        note: "roots derive from MEDIARR_DATA_DIR unless configured",
      },
    };
  });

  app.get("/system/support-bundle", { schema: { tags: ["ops"] } }, async (req, reply) => {
    requireAdmin(req);
    const bundle = await buildSupportBundle(db, config);
    reply.header("content-disposition", 'attachment; filename="mediarr-support-bundle.json"');
    return bundle;
  });
}

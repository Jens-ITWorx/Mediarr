import { AppError, ErrorCode } from "@mediarr/contracts";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { registerDownloadClientVpnRoutes } from "./downloadClientsVpn.js";
import { SafeHttpClient, type HttpRequester } from "@mediarr/networking";
import type { ObservedJob } from "@mediarr/contracts/list-responses";
import {
  createBody,
  idParams,
  observedQuerySchema,
  postDownloadClientsByIdDisableDuplicateBodySchema,
  getDownloadClientsByIdDisableUnusedParamsSchema,
  postDownloadClientsByIdCredentialsBodySchema,
  postDownloadClientsByIdDisableUnusedBodySchema,
  prepareDelugeReplacementBody,
  updateBody,
} from "@mediarr/contracts/requests/downloadClients";
import { type Db, type DownloadClientsTable, isPostgresDb, nowIso, sql } from "@mediarr/database";
import {
  CAPABILITY_KEYS,
  CAPABILITY_LABEL,
  DelugeAdapter,
  domainCategoryKey,
  qBittorrentTags,
  toClientConfig,
  configuredClientCapabilities,
  type ClientCapabilities,
} from "@mediarr/download-clients";
import { EventLog } from "@mediarr/jobs";
import { sanitizeForEgress } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { hideAdultClientJob, privacyScope } from "../services/adultScope.js";
import {
  readAppliedLimits,
  readBandwidthSchedule,
  saveBandwidthSchedule,
} from "../services/bandwidthSchedule.js";
import { importPathMappings, validateClientPaths } from "../services/clientPathValidation.js";
import {
  readRemoteStreamSettings,
  readRemoteStreamState,
  saveRemoteStreamSettings,
} from "../services/remoteStreamThrottle.js";
import { pathBlockedImports, retryPathBlockedImports } from "../services/pathBlockedImports.js";
import { RemotePathMapper } from "@mediarr/storage";
import { clientDownloadSpace } from "../services/downloadClientSpace.js";
import { reportedClientStorage, saveStorageWarning, storageWarningBody } from "../services/clientReportedStorage.js";
import { currentAdminDatabaseWrite, currentAdminPrepareDelugeReplacement, currentAdminPrepareDelugeVideoLabels, currentAdminPrepareDownloadPaths } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import {
  domainCategoryBody,
  readDomainCategoryMatrix,
  saveDomainCategories,
} from "../services/domainCategories.js";
import { diagnoseDownloadClients, runsInContainer } from "../services/downloadClientFindings.js";
import {
  disableUnusedDownloadClient,
  downloadClientRetirementSnapshot,
} from "../services/downloadClientRetirement.js";
import { recordHealth, throughputSamples } from "../services/downloadObservation.js";
import { MigrationTakeoverService } from "../services/migrationTakeover.js";
import type { Runtime } from "../services/runtime.js";
import { clientDependencies } from "../services/sourceDependencies.js";
import {
  mergeSettings,
  withoutClearedSettings,
  openSettings,
  redactSettings,
  sealColumn,
  sealSettings,
} from "../services/secret-fields.js";

type CreateBody = z.infer<typeof createBody>;
type UpdateBody = z.infer<typeof updateBody>;

function validationError(message: ConstructorParameters<typeof AppError>[1]): AppError {
  return new AppError(ErrorCode.VALIDATION_FAILED, message, 400);
}

function normalizeText(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const REVIEWED_DELUGE_CATEGORIES = { movie: "movies", series: "tv-shows", music: "music" } as const;

function assertSupportedKind(runtime: Runtime, kind: string): void {
  if (!runtime.clientRegistry.kinds().includes(kind)) {
    throw validationError(
      applicationMessage("apiMessage.unsupported_download_client_kind_supported_92242e5f47", { apiValue0: `${kind}`, apiValue1: `${runtime.clientRegistry.kinds().join(", ")}` })
    );
  }
}

function validateEffectiveConfig(input: {
  kind: string;
  enabled: boolean;
  host: string | null;
  port: number | null;
  settings: Record<string, unknown>;
}): void {
  if (input.settings.downloadSpaceMinFreeBytes !== undefined &&
      (typeof input.settings.downloadSpaceMinFreeBytes !== "number" || !Number.isSafeInteger(input.settings.downloadSpaceMinFreeBytes) || input.settings.downloadSpaceMinFreeBytes < 0))
    throw validationError("Download-space warning threshold must be a non-negative safe integer in bytes.");
  if (
    ["qbittorrent", "deluge", "sabnzbd"].includes(input.kind) &&
    input.settings.createMissingCategories != null &&
    typeof input.settings.createMissingCategories !== "boolean"
  )
    throw validationError(applicationMessage("apiMessage.settings_createmissingcategories_must_be_a_3dc90e2a6b"));
  if (input.kind === "qbittorrent") {
    try {
      qBittorrentTags(input.settings.tags);
    } catch (error) {
      throw validationError((error as Error).message);
    }
  }
  if (input.kind === "realdebrid" || input.kind === "getcomics") {
    // a hosted service: no host/port, and the files land in Mediarr's own download directory
    const dir = input.settings.downloadDir;
    if (typeof dir !== "string" || !/^(\/|[A-Za-z]:[\\/])/.test(dir.trim()))
      throw validationError(applicationMessage("apiMessage.settings_downloaddir_must_be_an_a74bc61620"));
    return;
  }
  if (input.kind === "blackhole") {
    for (const key of ["watchDir", "outputDir"] as const) {
      if (typeof input.settings[key] !== "string" || input.settings[key].trim().length === 0) {
        throw validationError(applicationMessage("apiMessage.settings_is_required_for_blackhole_ffbcb54e67", { apiValue0: `${key}` }));
      }
    }
    return;
  }

  if (!input.host) throw validationError(applicationMessage("apiMessage.host_is_required_for_download_d22b270686", { apiValue0: `${input.kind}` }));
  if (input.port == null || input.port < 1 || input.port > 65_535) {
    throw validationError(applicationMessage("apiMessage.port_must_be_between_1_8dc8cfb6f8", { apiValue0: `${input.kind}` }));
  }
  if (
    input.enabled &&
    (!Array.isArray(input.settings.pathMappings) || input.settings.pathMappings.length === 0)
  ) {
    throw validationError(
      applicationMessage("apiMessage.settings_pathmappings_requires_at_least_1850d6d29c")
    );
  }
}

function parseStoredSettings(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function sealOrClear(value: string | null, runtime: Runtime): string | null {
  const normalized = normalizeText(value);
  return normalized === null ? null : sealColumn(normalized, runtime.secretBox);
}

function safeConnectionMessage(error: unknown, config: ReturnType<typeof toClientConfig>): string {
  let message = error instanceof Error ? error.message : "Connection test failed";
  for (const secret of [config.password, config.apiKey]) {
    if (secret) message = message.replaceAll(secret, "[REDACTED]");
  }
  return sanitizeForEgress(message).value.slice(0, 500);
}

function toDto(row: DownloadClientsTable, runtime: Runtime) {
  let capabilities: ClientCapabilities | null;
  try {
    capabilities = configuredClientCapabilities(runtime.clientRegistry.get(row.kind), toClientConfig(row, runtime.secretBox));
  } catch {
    capabilities = null;
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: row.enabled === 1,
    priority: row.priority,
    host: sanitizeForEgress(row.host).value,
    port: row.port,
    useSsl: row.use_ssl === 1,
    urlBase: sanitizeForEgress(row.url_base).value,
    username: row.username,
    category: row.category,
    settings: sanitizeForEgress(redactSettings(parseStoredSettings(row.settings))).value,
    hasPassword: Boolean(row.password),
    hasApiKey: Boolean(row.api_key),
    protocol: capabilities?.protocol ?? null,
    capabilities,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function loadClient(db: Db, id: string): Promise<DownloadClientsTable> {
  const row = await db
    .selectFrom("download_clients")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.download_client_not_found_68eb88ec24", { apiValue0: `${id}` }),
      404
    );
  return row;
}

/**
 * OP056: store the outcome of a read-only path check. Only Mediarr's own evidence row is written
 * (one per client, replaced each time) — never a setting, a path or a file — and only while
 * the EffectBroker grants DB_MUTATE.
 */
async function recordPathCheck(
  db: Db,
  runtime: Runtime,
  clientId: string,
  input: { verdict: "ok" | "problems" | "no_evidence" | "failed"; badFolders: number; badMappings: number }
): Promise<void> {
  const values = {
    verdict: input.verdict,
    bad_folders: input.badFolders,
    bad_mappings: input.badMappings,
    checked_at: nowIso(),
  };
  // Even this evidence row is a database write: under Observe/deny-all the check still answers,
  // but nothing is stored (the badge then keeps showing the previous verdict).
  if (!(await runtime.authorizeDatabaseMutation(db, "downloads.path-check.record"))) return;
  await db
    .insertInto("download_client_path_checks")
    .values({ client_id: clientId, ...values })
    .onConflict((oc) => oc.column("client_id").doUpdateSet(values))
    .execute();
}

export function registerDownloadClientRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  vpnHttp?: HttpRequester,
  downloadRoots: readonly string[] = [],
  allowPrivateHosts: readonly string[] = []
): void {
  registerDownloadClientVpnRoutes(app, db, vpnHttp ?? new SafeHttpClient({ allowPrivateHosts: [] }), () => runtime.secretBox, runtime);
  app.get(
    "/download-clients/:id/disable-unused",
    {
      schema: {
        params: getDownloadClientsByIdDisableUnusedParamsSchema,
        tags: ["download-clients"],
      },
    },
    async (req) => {
      requireAdmin(req);
      return db
        .transaction()
        .execute((trx) => downloadClientRetirementSnapshot(trx, (req.params as { id: string }).id));
    }
  );
  app.post(
    "/download-clients/:id/disable-unused",
    {
      schema: {
        params: getDownloadClientsByIdDisableUnusedParamsSchema,
        body: postDownloadClientsByIdDisableUnusedBodySchema,
        tags: ["download-clients"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      return disableUnusedDownloadClient(
        db,
        (req.params as { id: string }).id,
        (req.body as { expectedRevision: string }).expectedRevision,
        actor.id,
        req.id
      );
    }
  );
  app.post(
    "/download-clients/:id/prepare-deluge-replacement",
    { schema: { params: getDownloadClientsByIdDisableUnusedParamsSchema, body: prepareDelugeReplacementBody, tags: ["download-clients"] } },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const { id: legacyId } = req.params as { id: string };
      const { expectedRevision, host, port, password, directory } = req.body as z.infer<typeof prepareDelugeReplacementBody>;
      const conflict = (message: string): never => { throw new AppError(ErrorCode.CONFLICT, message, 409); };
      const authorize = currentAdminPrepareDelugeReplacement(req, runtime);
      const checkLegacy = async (reader: Db) => {
        const review = await downloadClientRetirementSnapshot(reader, legacyId);
        if (!review.enabled || review.kind !== "deluge" || !review.canDisable || review.revision !== expectedRevision)
          conflict("The legacy Deluge or its retirement review has changed.");
        const clients = await reader.selectFrom("download_clients").select(["id", "host", "port", "enabled", "kind"]).execute();
        if (clients.some(client => (client.host?.toLowerCase() === host && client.port === port) ||
          (client.id !== legacyId && client.kind === "deluge" && client.enabled === 1)))
          conflict("The endpoint must be distinct and the legacy Deluge must be the only enabled Deluge.");
      };
      await checkLegacy(db);
      const secretBox = runtime.secretBox;
      if (!secretBox) throw new AppError(ErrorCode.EFFECT_DENIED, "The dedicated Deluge requires encrypted credential storage.", 503);
      if (!allowPrivateHosts.some(allowed => allowed.toLowerCase().replace(/\.$/, "") === host))
        conflict("The dedicated Deluge host must be explicitly allowed by the deployment.");
      const candidatePath = path.resolve(directory);
      if (candidatePath !== directory || !downloadRoots.some(root => {
        const relative = path.relative(root, directory);
        return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      })) conflict("The dedicated directory must be inside a registered download root.");
      try {
        if (await realpath(directory) !== directory || !(await stat(directory)).isDirectory())
          conflict("The dedicated directory does not resolve to a real local folder.");
        await access(directory, constants.R_OK | constants.X_OK);
      } catch {
        conflict("The dedicated directory must be a real readable local folder.");
      }
      const adapter = runtime.clientRegistry.get("deluge");
      if (!(adapter instanceof DelugeAdapter)) throw new Error("Deluge adapter is unavailable.");
      const id = randomUUID();
      const settings = { pathMappings: [{ remotePrefix: directory, localPrefix: directory }] };
      const candidate = {
        id, name: "Dedicated Deluge", kind: "deluge", host, port, password, category: null, settings,
        useSsl: false, urlBase: null, username: null, apiKey: null,
      };
      const readiness = await adapter.readReplacementReadiness(candidate).catch(() =>
        conflict("The dedicated Deluge could not be authenticated and verified."));
      if (readiness.jobCount !== 0 || readiness.directory !== directory ||
        !Object.values(REVIEWED_DELUGE_CATEGORIES).every(label => readiness.labels.includes(label)))
        conflict("The dedicated Deluge must have an empty queue, matching path and all three reviewed labels.");
      await db.transaction().execute(async trx => {
        await authorize(trx);
        if (isPostgresDb(trx)) {
          await trx.selectFrom("download_clients").select("id").where("id", "=", legacyId)
            .forUpdate().executeTakeFirst();
        }
        await checkLegacy(trx);
        const legacy = await loadClient(trx, legacyId);
        const now = nowIso();
        await trx.insertInto("download_clients").values({
          id, name: candidate.name, kind: candidate.kind, host, port, enabled: 1, priority: legacy.priority,
          use_ssl: 0, url_base: null, username: null, password: secretBox.encrypt(password), api_key: null,
          category: null, settings: sealSettings(settings, runtime.secretBox), created_at: now, updated_at: now,
        }).execute();
        await trx.insertInto("app_settings").values({
          key: domainCategoryKey(id), value: JSON.stringify(REVIEWED_DELUGE_CATEGORIES), updated_at: now,
        }).execute();
        await new EventLog(trx).append("download_client.dedicated.prepared", {
          payload: { clientId: id, legacyId, actorUserId: actor.id }, correlationId: req.id,
        });
      });
      reply.code(201);
      return { id };
    }
  );
  app.post(
    "/download-clients/:id/disable-duplicate",
    {
      schema: {
        params: getDownloadClientsByIdDisableUnusedParamsSchema,
        body: postDownloadClientsByIdDisableDuplicateBodySchema,
        tags: ["download-clients"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const { keepId } = req.body as { keepId: string };
      const conflict = (message: ConstructorParameters<typeof AppError>[1]): never => {
        throw new AppError(ErrorCode.CONFLICT, message, 409);
      };
      await db.transaction().execute(async (trx) => {
        // Fence the control rows in the same order as takeover transitions. Holding the deny-all
        // row also covers an initial Observe deployment with no takeover state recorded yet.
        for (const key of ["migration.takeover.state", "runtime.denyAllSideEffects"]) {
          await trx
            .updateTable("app_settings")
            .set({ value: sql.ref("value") })
            .where("key", "=", key)
            .execute();
        }
        const takeover = await new MigrationTakeoverService(trx).state();
        const denyAll = await trx
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirst();
        // Partial deliberately keeps deny-all enabled, so the global flag alone is insufficient.
        if (takeover.mode !== "observe" || denyAll?.value !== "1")
          conflict(
            applicationMessage("apiMessage.enter_observe_before_disabling_a_5caf754ca0")
          );
        // Lock in deterministic order on PostgreSQL as well as SQLite, preserving all values.
        // Concurrent reciprocal requests must not each disable the other's chosen keeper.
        for (const clientId of [...new Set([id, keepId])].sort()) {
          await trx
            .updateTable("download_clients")
            .set({ enabled: sql.ref("enabled") })
            .where("id", "=", clientId)
            .execute();
        }
        const duplicate = await loadClient(trx, id);
        const keeper = await loadClient(trx, keepId);
        let settingsEqual = false;
        try {
          // Compare all adapter/path settings conservatively. Credentials are separate columns.
          settingsEqual = isDeepStrictEqual(
            JSON.parse(duplicate.settings),
            JSON.parse(keeper.settings)
          );
        } catch {
          /* Malformed stored settings are not proof of equivalent clients. */
        }
        if (
          id === keepId ||
          keeper.enabled !== 1 ||
          duplicate.kind !== "deluge" ||
          keeper.kind !== "deluge" ||
          !duplicate.host ||
          !keeper.host ||
          duplicate.host.trim().toLowerCase() !== keeper.host.trim().toLowerCase() ||
          duplicate.port !== keeper.port ||
          duplicate.use_ssl !== keeper.use_ssl ||
          (duplicate.url_base ?? "").trim() !== (keeper.url_base ?? "").trim() ||
          !settingsEqual
        )
          conflict(
            applicationMessage("apiMessage.choose_a_different_enabled_deluge_23a1c2b79d")
          );
        const activeGrab = await trx
          .selectFrom("grabs")
          .select("id")
          .where("download_client_id", "=", id)
          .where("status", "not in", ["failed", "abandoned", "imported"])
          .executeTakeFirst();
        const ownedTorrent = await trx
          .selectFrom("owned_torrents")
          .select("id")
          .where("client_id", "=", id)
          .executeTakeFirst();
        const activeClaim = await trx
          .selectFrom("ownership_claims")
          .select("id")
          .where("owner_kind", "=", "torrent")
          .where("active", "=", 1)
          .where("owner_ref", "like", `${id}:%`)
          .executeTakeFirst();
        if (activeGrab || ownedTorrent || activeClaim)
          conflict(
            applicationMessage("apiMessage.this_entry_still_has_pending_991ea34df7")
          );
        if (duplicate.enabled !== 1) return;
        await trx
          .updateTable("download_clients")
          .set({ enabled: 0, updated_at: nowIso() })
          .where("id", "=", id)
          .execute();
        // Narrowing-only control: retain identities/history, no adapter call or event fan-out.
        await new EventLog(trx).append("download_client.duplicate.disabled", {
          payload: { clientId: id, keepId, actorUserId: actor.id },
          correlationId: req.id,
        });
      });
      return { disabled: true, keepId };
    }
  );
  app.post(
    "/download-clients/:id/credentials",
    {
      schema: {
        params: getDownloadClientsByIdDisableUnusedParamsSchema,
        body: postDownloadClientsByIdCredentialsBodySchema,
        tags: ["download-clients"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      await loadClient(db, id);
      const body = req.body as {
        username?: string | null;
        password?: string | null;
        apiKey?: string | null;
      };
      if (
        !runtime.secretBox &&
        (typeof body.password === "string" || typeof body.apiKey === "string")
      ) {
        throw new AppError(
          ErrorCode.INTERNAL,
          applicationMessage("apiMessage.credential_encryption_is_unavailable_cbb91de2b0"),
          503
        );
      }
      // Credential repair grants no endpoint, routing, queue or filesystem authority.
      await db.transaction().execute(async (trx) => {
        await trx
          .updateTable("download_clients")
          .set({
            ...(body.username !== undefined ? { username: body.username } : {}),
            ...(body.password !== undefined
              ? {
                  password:
                    body.password === null ? null : sealColumn(body.password, runtime.secretBox),
                }
              : {}),
            ...(body.apiKey !== undefined
              ? {
                  api_key: body.apiKey === null ? null : sealColumn(body.apiKey, runtime.secretBox),
                }
              : {}),
            updated_at: nowIso(),
          })
          .where("id", "=", id)
          .execute();
        // Dedicated transactional audit intentionally does not fan out notifications/jobs.
        await new EventLog(trx).append("download_client.credentials.updated", {
          payload: { clientId: id, actorUserId: actor.id, fields: Object.keys(body).sort() },
          correlationId: req.id,
        });
      });
      return { updated: true };
    }
  );
  /**
   * P0E — the observed queue: every job the enabled clients report (Mediarr-owned, donor-owned or
   * unknown), with counts by client/state/ownership. Bounded and filterable; read from the last
   * observation, never live from the client on request.
   */
  app.get(
    "/download-clients/observed",
    {
      schema: {
        querystring: observedQuerySchema,
        tags: ["download-clients"],
      },
    },
    async (req) => {
      const q = req.query as z.infer<typeof observedQuerySchema>;
      // adult jobs (category `mediarr-adult*` or an adult/private grab) only inside the privacy scope
      const adult = (await privacyScope(req, db)).adult;
      let base = db.selectFrom("download_client_observed_jobs");
      if (!adult)
        base = base.where(
          hideAdultClientJob(
            "download_client_observed_jobs.category",
            "download_client_observed_jobs.grab_id"
          )
        );
      // Disabled entries remain available for explicit history, not the current aggregate queue.
      if (!q.includeGone)
        base = base.where(
          "client_id",
          "in",
          db.selectFrom("download_clients").select("id").where("enabled", "=", 1)
        );
      if (q.clientId) base = base.where("client_id", "=", q.clientId);
      if (q.state !== "all") base = base.where("state", "=", q.state);
      if (q.ownership !== "all") base = base.where("ownership", "=", q.ownership);
      if (!q.includeGone) base = base.where("gone_at", "is", null);
      let listing = base.selectAll();
      listing =
        q.sort === "size"
          ? listing
              .orderBy(sql`case when size_bytes is null or size_bytes < 0 then 1 else 0 end`, "asc")
              .orderBy(sql`case when size_bytes >= 0 then size_bytes else null end`, q.order)
          : listing.orderBy("last_seen_at", q.order);
      const rows = await listing
        .orderBy("name")
        .orderBy("id")
        .limit(q.limit)
        .offset(q.offset)
        .execute();
      const totalRow = await base
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      const live = await db
        .selectFrom("download_client_observed_jobs")
        .select(["client_id", "state", "ownership", (eb) => eb.fn.countAll<number>().as("n")])
        .where("gone_at", "is", null)
        .where(
          "client_id",
          "in",
          db.selectFrom("download_clients").select("id").where("enabled", "=", 1)
        )
        .$if(!adult, (query) =>
          query.where(
            hideAdultClientJob(
              "download_client_observed_jobs.category",
              "download_client_observed_jobs.grab_id"
            )
          )
        )
        .groupBy(["client_id", "state", "ownership"])
        .execute();
      const counts = {
        byClient: {} as Record<string, number>,
        byState: {} as Record<string, number>,
        byOwnership: {} as Record<string, number>,
      };
      for (const r of live) {
        const n = Number(r.n);
        counts.byClient[r.client_id] = (counts.byClient[r.client_id] ?? 0) + n;
        counts.byState[r.state] = (counts.byState[r.state] ?? 0) + n;
        counts.byOwnership[r.ownership] = (counts.byOwnership[r.ownership] ?? 0) + n;
      }
      const health = await db.selectFrom("download_client_health").selectAll().execute();
      return {
        jobs: rows.map((r): ObservedJob => ({
          id: r.id,
          clientId: r.client_id,
          externalId: r.external_id,
          name: r.name,
          state: r.state,
          progress: r.progress,
          sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
          downloadedBytes: r.downloaded_bytes == null ? null : Number(r.downloaded_bytes),
          uploadedBytes: r.uploaded_bytes == null ? null : Number(r.uploaded_bytes),
          ratio: r.ratio,
          seeding: r.seeding === 1,
          category: r.category,
          tags: r.tags ? (JSON.parse(r.tags) as string[]) : [],
          savePath: r.save_path,
          contentPath: r.content_path,
          errorMessage: r.error_message,
          ownership: r.ownership,
          grabId: r.grab_id,
          firstSeenAt: r.first_seen_at,
          lastSeenAt: r.last_seen_at,
          goneAt: r.gone_at,
        })),
        total: Number(totalRow.n),
        counts,
        observedAt: health.reduce<string | null>(
          (latest, h) =>
            h.last_test_at && (!latest || h.last_test_at > latest) ? h.last_test_at : latest,
          null
        ),
      };
    }
  );

  /**
   * FE078: the import resolver for one client, exactly as the import uses it (current mappings,
   * realpath containment). A blocked grab is "reachable" again when this resolves its folder.
   */
  const outputResolver = async (clientId: string, reportedPath: string) => {
    const row = await db.selectFrom("download_clients").selectAll().where("id", "=", clientId).executeTakeFirst();
    if (!row) return null;
    const config = toClientConfig(row, runtime.secretBox);
    return new RemotePathMapper(importPathMappings(row.kind, config.settings)).resolveContained(reportedPath);
  };

  /** FE078: retry the imports of this client that stopped on an unmapped folder and resolve now. */
  app.post(
    "/download-clients/:id/retry-imports",
    { schema: { params: idParams, tags: ["download-clients"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      await loadClient(db, id);
      const hidePrivate = !(await privacyScope(req, db)).adult;
      return retryPathBlockedImports(
        db,
        outputResolver,
        (grabId, idempotencyKey) =>
          runtime.engine.enqueue("import.grab", { grabId }, { idempotencyKey, correlationId: req.id }),
        { clientId: id, hidePrivate }
      );
    }
  );

  /** P0E — run one observation pass now (durable EXTERNAL_READ job); the scheduler runs it periodically. */
  app.post("/download-clients/observe", { schema: { tags: ["download-clients"] } }, async (req) => {
    requireAdmin(req);
    const jobId = await runtime.engine.enqueue("downloads.observe", null, {
      idempotencyKey: "downloads.observe:manual",
      correlationId: req.id,
    });
    return { jobId };
  });

  app.get("/download-clients", { schema: { tags: ["download-clients"] } }, async (req) => {
    requireAdmin(req);
    const readScope = await currentAdminReadScope(req, db);
    const hidePrivate = !(await privacyScope(req, db)).adult;
    const rows = await db
      .selectFrom("download_clients")
      .selectAll()
      .orderBy("priority", "desc")
      .orderBy("name", "asc")
      .execute();
    const supportedKinds = runtime.clientRegistry.kinds().map((kind) => {
      const adapter = runtime.clientRegistry.get(kind);
      return { kind, protocol: adapter.capabilities.protocol, capabilities: adapter.capabilities };
    });
    const healthRows = await db.selectFrom("download_client_health").selectAll().execute();
    const healthById = new Map(healthRows.map((h) => [h.client_id, h]));
    const pathChecks = new Map(
      (await db.selectFrom("download_client_path_checks").selectAll().execute()).map((c) => [c.client_id, c])
    );
    // VI011: the last 15 minutes of reported total speed, for the client strip's sparkline
    const throughput = await throughputSamples(db, rows.map((row) => row.id));
    // Configuration findings are derived from stored configuration and runtime context, then shown
    // on the owning client row for safe operator review.
    const inContainer = runsInContainer();
    const findings = diagnoseDownloadClients(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        enabled: r.enabled === 1,
        host: r.host,
        port: r.port,
        useSsl: r.use_ssl === 1,
        urlBase: r.url_base,
      })),
      {
        inContainer,
        testedIds: new Set(healthRows.filter((h) => h.last_test_at).map((h) => h.client_id)),
      }
    );
    const result = {
      supportedKinds,
      inContainer,
      clients: await Promise.all(
        rows.map(async (row) => {
          const health = healthById.get(row.id);
          return {
            ...toDto(row, runtime),
            findings: findings.get(row.id) ?? [],
            // P0E: health is evidence from the last test/observation, never assumed from configuration
            health: health
              ? {
                  state: health.state,
                  version: health.version,
                  lastTestAt: health.last_test_at,
                  lastOkAt: health.last_ok_at,
                  lastError: health.last_error,
                  jobCount: health.job_count,
                  // FE072: only when the client's own API reports when the paid account ends
                  accountExpiresAt: health.account_expires_at ?? null,
                }
              : {
                  state: "untested" as const,
                  version: null,
                  lastTestAt: null,
                  lastOkAt: null,
                  lastError: null,
                  jobCount: null,
                  accountExpiresAt: null,
                },
            // OP056: the verdict of the last path check; null = never checked
            lastPathCheck: (() => {
              const check = pathChecks.get(row.id);
              return check
                ? {
                    verdict: check.verdict,
                    badFolders: check.bad_folders,
                    badMappings: check.bad_mappings,
                    checkedAt: check.checked_at,
                  }
                : null;
            })(),
            throughput: throughput.get(row.id) ?? [],
            // OP054: free space of the download folder as Mediarr sees it (null view = unknown)
            downloadSpace: await clientDownloadSpace(row.kind, row.settings),
            reportedStorage: reportedClientStorage(row, health, runtime.secretBox,
              runtime.clientRegistry.kinds().includes(row.kind) && !!runtime.clientRegistry.get(row.kind).getStorage),
            // FE078: imports that stopped on an unmapped folder, and how many resolve now
            pathBlockedImports: await pathBlockedImports(db, outputResolver, {
              clientId: row.id,
              hidePrivate,
            }).then(({ total, reachable }) => ({ total, reachable })),
          };
        })
      ),
      /**
       * The canonical capability list with its display copy (§13/§16). Shipping it from the server
       * keeps ONE definition of what a capability is called: the UI renders whatever the adapters
       * declare, so a capability added to the model appears in the matrix without a UI change, and
       * cannot be described differently in two places.
       */
      capabilityCatalog: CAPABILITY_KEYS.map((key) => ({ key, label: CAPABILITY_LABEL[key] })),
    };
    if ((await currentAdminReadScope(req, db)).key !== readScope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current client read scope changed.", 403);
    return result;
  });

  app.put("/download-clients/:id/storage-warning", { schema: { params: idParams, body: storageWarningBody, tags: ["download-clients"] } }, async req => {
    requireAdmin(req);
    return saveStorageWarning(db, (req.params as { id: string }).id, storageWarningBody.parse(req.body), runtime.secretBox,
      currentAdminDatabaseWrite(req, runtime, "download-client.storage-warning.configure"));
  });

  app.post(
    "/download-clients",
    { schema: { body: createBody, tags: ["download-clients"] } },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as CreateBody;
      assertSupportedKind(runtime, body.kind);
      const host = normalizeText(body.host);
      const port = body.port ?? null;
      validateEffectiveConfig({
        kind: body.kind,
        enabled: body.enabled,
        host,
        port,
        settings: body.settings,
      });

      const id = randomUUID();
      const timestamp = nowIso();
      const authorize = currentAdminDatabaseWrite(req, runtime, "download-client.configure");
      await db.transaction().execute(async trx => {
      await authorize(trx);
      await trx
        .insertInto("download_clients")
        .values({
          id,
          name: body.name,
          kind: body.kind,
          enabled: body.enabled ? 1 : 0,
          priority: body.priority,
          host,
          port,
          use_ssl: body.useSsl ? 1 : 0,
          url_base: normalizeText(body.urlBase),
          username: normalizeText(body.username),
          password: sealOrClear(body.password ?? null, runtime),
          api_key: sealOrClear(body.apiKey ?? null, runtime),
          category: normalizeText(body.category),
          settings: sealSettings(body.settings, runtime.secretBox),
          created_at: timestamp,
          updated_at: timestamp,
        })
        .execute();
      });
      reply.code(201);
      return { id };
    }
  );

  // ST005: what depends on this client before it is disabled or deleted (read-only).
  app.get("/download-clients/:id/dependencies", { schema: { params: idParams, tags: ["download-clients"] } }, async (req) => {
    requireAdmin(req);
    const { id } = req.params as { id: string };
    const protocolOf = (kind: string, client: DownloadClientsTable): string | null => {
      try {
        return configuredClientCapabilities(runtime.clientRegistry.get(kind), toClientConfig(client, runtime.secretBox)).protocol;
      } catch {
        return null;
      }
    };
    const result = await clientDependencies(db, id, protocolOf);
    if (!result) throw new AppError(ErrorCode.NOT_FOUND, "Download client not found", 404);
    return result;
  });

  app.put(
    "/download-clients/:id",
    {
      schema: { params: idParams, body: updateBody, tags: ["download-clients"] },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      const body = req.body as UpdateBody;
      const existing = await loadClient(db, id);
      const kind = body.kind ?? existing.kind;
      const enabled = body.enabled ?? existing.enabled === 1;
      assertSupportedKind(runtime, kind);

      const host = body.host !== undefined ? normalizeText(body.host) : existing.host;
      const port = body.port !== undefined ? body.port : existing.port;
      const storedSettings = openSettings(existing.settings, runtime.secretBox);
      const settings =
        body.settings === undefined
          ? storedSettings
          : withoutClearedSettings({ ...storedSettings, ...mergeSettings(storedSettings, body.settings) }, body.settings);
      validateEffectiveConfig({ kind, enabled, host, port, settings });

      const authorize = currentAdminDatabaseWrite(req, runtime, "download-client.configure");
      await db.transaction().execute(async trx => {
      await authorize(trx);
      const saved = await trx
        .updateTable("download_clients")
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.kind !== undefined ? { kind } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled ? 1 : 0 } : {}),
          ...(body.priority !== undefined ? { priority: body.priority } : {}),
          ...(body.host !== undefined ? { host } : {}),
          ...(body.port !== undefined ? { port } : {}),
          ...(body.useSsl !== undefined ? { use_ssl: body.useSsl ? 1 : 0 } : {}),
          ...(body.urlBase !== undefined ? { url_base: normalizeText(body.urlBase) } : {}),
          ...(body.username !== undefined ? { username: normalizeText(body.username) } : {}),
          ...(body.password !== undefined ? { password: sealOrClear(body.password, runtime) } : {}),
          ...(body.apiKey !== undefined ? { api_key: sealOrClear(body.apiKey, runtime) } : {}),
          ...(body.category !== undefined ? { category: normalizeText(body.category) } : {}),
          ...(body.settings !== undefined
            ? { settings: sealSettings(settings, runtime.secretBox) }
            : {}),
          updated_at: nowIso(),
        })
        .where("id", "=", id)
        .where("updated_at", "=", existing.updated_at)
        .where("settings", "=", existing.settings)
        .executeTakeFirst();
      if (saved.numUpdatedRows !== 1n) throw new AppError(ErrorCode.CONFLICT, "Client configuration changed; refresh before saving.", 409);
      });
      return { ok: true as const };
    }
  );

  app.delete(
    "/download-clients/:id",
    { schema: { params: idParams, tags: ["download-clients"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      await loadClient(db, id);
      await db.deleteFrom("download_clients").where("id", "=", id).execute();
      return { ok: true as const };
    }
  );

  /** ST055: category per domain × client, read as one table and saved per client. */
  app.get("/download-clients/domain-categories", { schema: { tags: ["download-clients"] } }, async (req) => {
    requireAdmin(req);
    return readDomainCategoryMatrix(db);
  });
  app.put(
    "/download-clients/:id/domain-categories",
    { schema: { params: idParams, body: domainCategoryBody, tags: ["download-clients"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      await loadClient(db, id);
      const body = req.body as z.infer<typeof domainCategoryBody>;
      const categories = await saveDomainCategories(
        db,
        id,
        body,
        async (trx) => {
          const observing = await trx.selectFrom("app_settings").select("value")
            .where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
          if (observing?.value === "1") {
            await currentAdminPrepareDelugeVideoLabels(req, runtime)(trx);
            const selected = trx.selectFrom("download_clients").select(["kind", "enabled"]).where("id", "=", id);
            const client = await (isPostgresDb(trx) ? selected.forUpdate() : selected).executeTakeFirst();
            const entries = Object.entries(body.categories);
            if (client?.kind !== "deluge" || client.enabled !== 1 || entries.length === 0 ||
                entries.some(([domain, value]) => REVIEWED_DELUGE_CATEGORIES[domain as keyof typeof REVIEWED_DELUGE_CATEGORIES] !== value)) {
              throw new AppError(ErrorCode.EFFECT_DENIED, "Only the reviewed Deluge movie, series and music labels can be prepared in Observe.", 503);
            }
            await new EventLog(trx).append("download_client.video_labels.prepared", {
              correlationId: req.id, payload: { clientId: id, categories: body.categories },
            });
            return;
          }
          if (!(await runtime.authorizeDatabaseMutation(trx, "download-client.domain-categories")))
            throw new AppError(
              ErrorCode.EFFECT_DENIED,
              applicationMessage("apiMessage.download_client_changes_are_disabled_eb8d778d95"),
              503
            );
        }
      );
      return { categories };
    }
  );

  /** Bandwidth windows (master TODO 163): read and save; the clients.bandwidth job applies them. */
  app.get(
    "/download-clients/:id/bandwidth",
    { schema: { params: idParams, tags: ["download-clients"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      const row = await loadClient(db, id);
      const adapter = runtime.clientRegistry.get(row.kind);
      return {
        supported: adapter.capabilities.supportsTransferLimits,
        schedule: await readBandwidthSchedule(db, id),
        applied: await readAppliedLimits(db, id),
      };
    }
  );
  app.put(
    "/download-clients/:id/bandwidth",
    { schema: { params: idParams, tags: ["download-clients"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      const row = await loadClient(db, id);
      if (!runtime.clientRegistry.get(row.kind).capabilities.supportsTransferLimits)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.this_download_client_does_not_42f3d815ee"),
          400
        );
      const schedule = await saveBandwidthSchedule(db, id, req.body, async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "download-client.bandwidth")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.download_client_changes_are_disabled_eb8d778d95"),
            503
          );
      });
      // Apply promptly; the job pushes limits only through the external-change gate.
      await runtime.engine.enqueue("clients.bandwidth", null, {
        idempotencyKey: "clients-bandwidth-now",
      });
      return { schedule };
    }
  );

  /**
   * FE010: slow downloads while someone streams from outside the home (opt-in, off by default).
   * Saving goes through the settings mutation gate; the clients.remote-stream job only reads the
   * media servers, and the lower limit reaches clients through the guarded clients.bandwidth job.
   */
  app.get("/download-clients/remote-stream-throttle", { schema: { tags: ["download-clients"] } }, async (req) => {
    requireAdmin(req);
    const supported = (
      await db.selectFrom("download_clients").select("kind").where("enabled", "=", 1).execute()
    ).filter((row) => {
      try {
        return runtime.clientRegistry.get(row.kind).capabilities.supportsTransferLimits;
      } catch {
        return false;
      }
    }).length;
    const servers = await db
      .selectFrom("integrations")
      .select("id")
      .where("kind", "in", ["plex", "jellyfin", "emby"])
      .where("enabled", "=", 1)
      .execute();
    return {
      settings: await readRemoteStreamSettings(db),
      state: await readRemoteStreamState(db),
      supportedClients: supported,
      mediaServers: servers.length,
    };
  });
  app.put("/download-clients/remote-stream-throttle", { schema: { tags: ["download-clients"] } }, async (req) => {
    requireAdmin(req);
    const settings = await saveRemoteStreamSettings(db, req.body, async (trx) => {
      if (!(await runtime.authorizeDatabaseMutation(trx, "download-client.remote-stream")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.download_client_changes_are_disabled_eb8d778d95"),
          503
        );
    });
    await runtime.engine.enqueue("clients.remote-stream", null, {
      idempotencyKey: "clients-remote-stream-now",
    });
    return { settings };
  });

  /** Read-only check of path mappings against the folders the client reports (master TODO 87). */
  app.get(
    "/download-clients/:id/path-validation",
    { schema: { params: idParams, tags: ["download-clients"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      const row = await loadClient(db, id);
      assertSupportedKind(runtime, row.kind);
      const config = toClientConfig(row, runtime.secretBox);
      try {
        const result = await validateClientPaths(runtime.clientRegistry.get(row.kind), config);
        // OP056: keep the verdict as evidence so the Downloads page can show the last check
        await recordPathCheck(db, runtime, id, {
          verdict: result.verdict,
          badFolders: result.observed.filter((folder) => folder.check !== "ok").length,
          badMappings: result.mappings.filter((mapping) => mapping.local !== "ok").length,
        });
        return result;
      } catch (error) {
        await recordPathCheck(db, runtime, id, { verdict: "failed", badFolders: 0, badMappings: 0 });
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.the_client_could_not_be_d2d2afc7cb", {
            apiValue0: `${safeConnectionMessage(error, config)}`,
          }),
          409
        );
      }
    }
  );

  app.post(
    "/download-clients/:id/prepare-path-mappings",
    { schema: { params: idParams, tags: ["download-clients"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      const authorize = currentAdminPrepareDownloadPaths(req, runtime);
      async function checkObserve(trx: Db) {
        await trx.updateTable("app_settings").set({ value: sql.ref("value") })
          .where("key", "=", "migration.takeover.state").execute();
        await authorize(trx);
        const takeover = await new MigrationTakeoverService(trx).state();
        const setting = await trx.selectFrom("app_settings").select("value")
          .where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
        if (takeover.mode !== "observe" || setting?.value !== "1")
          throw new AppError(ErrorCode.EFFECT_DENIED, "Preparing download paths requires Observe.", 503);
      }

      const row = await db.transaction().execute(async trx => {
        await checkObserve(trx);
        return loadClient(trx, id);
      });
      if (row.kind !== "deluge" || row.enabled !== 1 || downloadRoots.length === 0)
        throw new AppError(ErrorCode.CONFLICT, "Choose an enabled Deluge client with configured download roots.", 409);
      const pathMappings = downloadRoots.map(root => ({ remotePrefix: root, localPrefix: root }));
      const stored = JSON.parse(row.settings) as Record<string, unknown>;
      const changed = !isDeepStrictEqual(stored.pathMappings, pathMappings);
      if (changed && stored.pathMappings !== undefined &&
        (!Array.isArray(stored.pathMappings) || stored.pathMappings.length !== 0))
        throw new AppError(ErrorCode.CONFLICT, "Existing download mappings require the normal editor.", 409);

      const config = toClientConfig(row, runtime.secretBox);
      const result = await validateClientPaths(
        runtime.clientRegistry.get("deluge"),
        { ...config, category: null, settings: { ...config.settings, pathMappings } },
        { requireComplete: true }
      ).catch(() => { throw new AppError(ErrorCode.CONFLICT, "Deluge did not provide a complete reachable queue.", 409); });
      if (result.verdict !== "ok")
        throw new AppError(ErrorCode.CONFLICT, result.summary, 409);
      await db.transaction().execute(async trx => {
        await checkObserve(trx);
        const current = await loadClient(trx, id);
        if (!isDeepStrictEqual(current, row))
          throw new AppError(ErrorCode.CONFLICT, "The Deluge client changed. Verify the paths again.", 409);
        if (!changed) return;
        const saved = await trx.updateTable("download_clients")
          .set({ settings: JSON.stringify({ ...stored, pathMappings }), updated_at: nowIso() })
          .where("id", "=", id).where("updated_at", "=", row.updated_at).where("settings", "=", row.settings)
          .executeTakeFirst();
        if (saved.numUpdatedRows !== 1n)
          throw new AppError(ErrorCode.CONFLICT, "The Deluge client changed. Verify the paths again.", 409);
        await new EventLog(trx).append("download_client.identity_paths.prepared", {
          correlationId: req.id, payload: { clientId: id, actorUserId: actor.id, mappings: pathMappings.length },
        });
      });
      return { changed, mappings: result.mappings, jobsInspected: result.jobsInspected,
        verifiedFolders: result.observed.length };
    }
  );

  app.post(
    "/download-clients/:id/test",
    { schema: { params: idParams, tags: ["download-clients"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as z.infer<typeof idParams>;
      const row = await loadClient(db, id);
      assertSupportedKind(runtime, row.kind);
      const config = toClientConfig(row, runtime.secretBox);
      const now = nowIso();
      const startedAt = performance.now();
      try {
        const result = await runtime.clientRegistry.get(row.kind).testConnection(config);
        const latencyMs = Math.round(performance.now() - startedAt);
        // P0E: a manual test is evidence too — persist it so the list's health state is truthful
        await recordHealth(db, id, {
          state: result.ok ? "healthy" : "failed",
          error: result.ok ? null : (result.message ?? "connection test failed"),
          version: result.version ?? null,
          jobCount: null,
          ok: result.ok,
          now,
          accountExpiresAt: result.accountExpiresAt ?? null,
        });
        // TODO 181: a real test reports what it measured — round-trip latency and the reported version
        return { ...result, latencyMs, testedAt: now };
      } catch (error) {
        const message = safeConnectionMessage(error, config);
        req.log.warn({ clientId: id, message }, "download client test failed");
        await recordHealth(db, id, {
          state: "failed",
          error: message,
          version: null,
          jobCount: null,
          ok: false,
          now,
        });
        return {
          ok: false as const,
          message,
        };
      }
    }
  );
}

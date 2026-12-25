import type { AppConfig, SecretBox } from "@mediarr/config";
import { deliverToNotificationTarget } from "../services/notificationTargetDelivery.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  mediaServerConnectionPreviewBody,
  postWebhooksBySourceParamsSchema,
  postIntegrationsBodySchema,
  postIntegrationsByIdMediaServerDriftRefreshBodySchema,
  postNotificationsTargetsBodySchema,
  putIntegrationsByIdBodySchema,
  postIntegrationsByIdRefreshBodySchema,
  getIntegrationsByIdMediaServerDriftQuerySchema,
  postIntegrationsBodySchema_e4a2,
  postIntegrationsBodySchema_e78d,
  putIntegrationsByIdParamsSchema,
  putNotificationsTargetsByIdBodySchema,
  webhookPayloadSchema,
} from "@mediarr/contracts/requests/integrations";
import type { Db, IntegrationKind, IntegrationsTable, NotificationKind } from "@mediarr/database";
import { nowIso, recordConnectionCheck } from "@mediarr/database";
import {
  AudiobookshelfPublisher,
  ReadingProgressClient,
  ReaderLibraryRefreshClient,
  CalibreHandoffClient,
  NavidromePlayCountClient,
  LastFmListeningClient,
  MediaServerClient,
  PLEX_LINK_PAGE,
  checkPlexPin,
  createPlexPin,
  SeerrClient,
  TdarrClient,
  CrossSeedClient,
  RommClient,
  compactNotificationMessage,
  notificationMessageFormat,
  notificationPreview,
  isMediaServerPublisher,
  type AbsPathMapping,
  type IntegrationHealth,
  type NotificationMessage,
} from "@mediarr/integrations";
import { SafeHttpClient, sanitizeForEgress } from "@mediarr/networking";
import { SlskdClient } from "@mediarr/soulseek";
import {
  NOTIFICATION_PAUSE_AFTER_FAILURES,
  previewEventMessages,
  resourceLink,
  resourcePath,
} from "@mediarr/notifications";
import { titleFirstPushTitle } from "../services/webPush.js";
import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { isAdultRootId, privacyScope } from "../services/adultScope.js";
import {
  integrationStatus,
  parseStoredHealth,
  recordIntegrationHealth,
} from "../services/integrationStatus.js";
import {
  mediaServerDrift,
  recordMediaServerPlayStates,
  toMediarrPath,
  type MediaServerPathMapping,
} from "../services/mediaServerDrift.js";
import { listTranscodeProblems, recordTranscodeObservations, transcodeCauses } from "../services/transcodeProblems.js";
import { localTdarrSavings, parseTdarrStatistics } from "../services/tdarrSavings.js";
import { recentCrossSeedNotifications } from "../services/crossSeed.js";
import { searchTranscripts } from "../services/transcriptSearch.js";
import {
  mediaServerRootCoverage,
  suggestPathMappings,
  scopeLiveSession,
  type CoverageRoot,
} from "../services/mediaServerCoverage.js";
import {
  MEDIA_SERVER_REFRESH_OP,
  enqueueMediaServerRefresh,
  reviewMediaServerRefresh,
} from "../services/mediaServerRefreshRepair.js";
import type { Runtime } from "../services/runtime.js";
import { readMediaServerScans, timedScan } from "../services/mediaServerScans.js";
import { readRommHandoffs } from "../services/rommHandoff.js";
import { mediaServerTitleEvidence } from "../services/mediaServerTitleEvidence.js";
import {
  NOTIFICATION_SECRET_KEY_RE,
  mergeSettings,
  openSettings,
  redactSettings,
  sealSettings,
} from "../services/secret-fields.js";
import { validateToken } from "../services/tokens.js";
import { markPreparedAccountUsed, preparedAccount } from "../services/preparedAccounts.js";
import { calibreClient } from "../services/calibreHandoff.js";
import {
  normalizeNotificationPublicUrl,
  notificationLinkBase,
  readNotificationPublicUrl,
  writeNotificationPublicUrl,
} from "../services/notificationPublicUrl.js";

interface WebhookRateWindow {
  windowStartedAt: number;
  count: number;
  lastSeenAt: number;
}
const WEBHOOK_HITS = new Map<string, WebhookRateWindow>();
const MAX_WEBHOOK_RATE_KEYS = 1024;

function webhookRateLimited(tokenId: string, limit = 30, windowMs = 60_000): boolean {
  const now = Date.now();
  const current = WEBHOOK_HITS.get(tokenId);
  if (current && now - current.windowStartedAt < windowMs) {
    current.lastSeenAt = now;
    if (current.count >= limit) return true;
    current.count++;
    return false;
  }

  if (!current && WEBHOOK_HITS.size >= MAX_WEBHOOK_RATE_KEYS) {
    for (const [key, entry] of WEBHOOK_HITS) {
      if (now - entry.lastSeenAt >= windowMs * 2) WEBHOOK_HITS.delete(key);
    }
    if (WEBHOOK_HITS.size >= MAX_WEBHOOK_RATE_KEYS) {
      const oldest = WEBHOOK_HITS.keys().next().value as string | undefined;
      if (oldest) WEBHOOK_HITS.delete(oldest);
    }
  }
  WEBHOOK_HITS.set(tokenId, { windowStartedAt: now, count: 1, lastSeenAt: now });
  return false;
}

const INTEGRATION_KINDS = [
  "seerr",
  "tdarr",
  "plex",
  "jellyfin",
  "emby",
  "audiobookshelf",
  "slskd",
  "kavita",
  "komga",
  "navidrome",
  "lastfm",
  "cross-seed",
  "romm",
  "booklore",
  "calibre",
] as const;
const guardedReaderConfig = (kind: string) => ["kavita", "komga", "navidrome", "lastfm"].includes(kind);
export const integrationConfigurationRevision = (row: IntegrationsTable) => createHash("sha256")
  .update(JSON.stringify([row.id, row.kind, row.name, row.enabled, row.settings, row.updated_at])).digest("hex");
const NOTIFICATION_KINDS = [
  "webhook",
  "discord",
  "slack",
  "telegram",
  "pushover",
  "gotify",
  "ntfy",
  "smtp",
  "arr-webhook",
  "notifiarr",
  "apprise",
  "custom-script",
  "pushbullet",
  "join",
  "signal",
] as const;

export function buildIntegrationClient(
  http: SafeHttpClient,
  row: Pick<IntegrationsTable, "kind" | "settings">,
  cipher?: SecretBox
): SeerrClient | TdarrClient | CrossSeedClient | RommClient | MediaServerClient | AudiobookshelfPublisher | ReadingProgressClient | ReaderLibraryRefreshClient | CalibreHandoffClient | NavidromePlayCountClient | LastFmListeningClient {
  const settings = openSettings(row.settings, cipher) as Record<string, string> & {
    pathMappings?: AbsPathMapping[];
  };
  switch (row.kind) {
    case "lastfm":
      return new LastFmListeningClient(http, { apiKey: settings.apiKey ?? "", username: settings.username ?? "" });
    case "navidrome": {
      const mode = settings.authMode ?? "apiKey";
      if (mode !== "apiKey" && mode !== "password") throw new AppError(ErrorCode.VALIDATION_FAILED, "Choose the configured Navidrome authentication mode", 400);
      return new NavidromePlayCountClient(http, { url: settings.url ?? "", apiKey: settings.apiKey ?? "", userId: settings.userId ?? "", clientName: settings.clientName ?? "", authMode: mode,
        ...(settings.password ? { password: settings.password } : {}), ...(settings.playerId ? { playerId: settings.playerId } : {}),
      });
    }
    case "kavita":
    case "komga":
      return new ReadingProgressClient(row.kind, http, {
        url: settings.url ?? "", apiKey: settings.apiKey ?? "", userId: settings.userId ?? "",
      });
    case "booklore":
      // BookLore is a library-refresh target only: its token is the reader server's bearer token
      return new ReaderLibraryRefreshClient("booklore", http, { url: settings.url ?? "", apiKey: settings.apiKey ?? "" });
    case "calibre":
      // Calibre is an ebook handoff target only (Content Server, HTTP Basic auth)
      return calibreClient(http, settings);
    case "audiobookshelf":
      return new AudiobookshelfPublisher(http, {
        url: settings.url ?? "",
        apiKey: settings.apiKey ?? "",
        ...(Array.isArray(settings.pathMappings) ? { pathMappings: settings.pathMappings } : {}),
      });
    case "seerr":
      return new SeerrClient(http, { url: settings.url ?? "", apiKey: settings.apiKey ?? "" });
    case "tdarr":
      return new TdarrClient(http, {
        url: settings.url ?? "",
        ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
        ...(settings.libraryId ? { libraryId: settings.libraryId } : {}),
      });
    case "cross-seed":
      return new CrossSeedClient(http, {
        url: settings.url ?? "",
        ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
      });
    case "romm":
      return new RommClient(http, {
        url: settings.url ?? "",
        ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
        ...(settings.username ? { username: settings.username } : {}),
        ...(settings.password ? { password: settings.password } : {}),
      });
    case "plex":
    case "jellyfin":
    case "emby":
      return new MediaServerClient(http, row.kind, {
        url: settings.url ?? "",
        token: settings.token ?? "",
        ...(typeof settings.userId === "string" && settings.userId
          ? { userId: settings.userId }
          : {}),
      });
    case "slskd":
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.slskd_is_a_soulseek_acquisition_ed3d8261a1"),
        400
      );
  }
}

function buildSlskdClient(
  http: SafeHttpClient,
  row: Pick<IntegrationsTable, "settings">,
  cipher?: SecretBox
): SlskdClient {
  const settings = openSettings(row.settings, cipher) as { url?: string; apiKey?: string };
  return new SlskdClient(http, {
    baseUrl: settings.url ?? "",
    getApiKey: async () => settings.apiKey ?? null,
  });
}

/**
 * ST084: the newest real event routed to this target, preferring a completed import (the message
 * with poster and link an operator wants to see). Privacy-scoped incidents are never replayed.
 */
export async function latestRealIncident(db: Db, targetId: string): Promise<string | null> {
  const base = () =>
    db
      .selectFrom("notification_incidents")
      .select(["id"])
      .where("target_id", "=", targetId)
      .where("privacy_scope", "is", null)
      .orderBy("last_seen_at", "desc")
      .limit(1);
  const imported = await base().where("event_class", "=", "IMPORT_COMPLETED").executeTakeFirst();
  if (imported) return imported.id;
  return (await base().executeTakeFirst())?.id ?? null;
}

export function registerIntegrationRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: Pick<AppConfig, "allowPrivateHosts"> & Partial<Pick<AppConfig, "publicUrl">>
): void {
  const http = new SafeHttpClient({ allowPrivateHosts: config.allowPrivateHosts ?? [] });
  const cipher = runtime.secretBox;
  /** The key prepared on the server for this address; it never crosses the browser. */
  const requestedAccount = async (kind: string, body: { preparedAccount?: true }, url: unknown) => {
    if (!body.preparedAccount) return null;
    const account = kind === "slskd" && typeof url === "string" && /^https?:\/\//.test(url)
      ? await preparedAccount("slskd", url) : null;
    if (!account)
      throw new AppError(ErrorCode.CONFLICT, "No key is prepared on the server for this address, or it expired.", 409);
    return account;
  };
  // the adult library root is never compared with or recorded from a media server
  const adultRootPaths = () =>
    runtime.workbench
      .roots()
      .filter((root) => isAdultRootId(root.id))
      .map((root) => root.path);

  const statusDto = (row: Parameters<typeof integrationStatus>[0]) => {
    const status = integrationStatus(row);
    // This server-owned enum describes authentication, it is never a credential.
    const auth = ["ok", "rejected", "unknown"].includes(status.auth) ? status.auth : "unknown";
    return { ...sanitizeForEgress(status).value, auth };
  };

  const integrationDto = (row: IntegrationsTable) => ({
    id: row.id,
    kind: row.kind,
    name: row.name,
    settings: sanitizeForEgress(redactSettings(JSON.parse(row.settings) as Record<string, unknown>))
      .value,
    enabled: row.enabled === 1,
    ...(guardedReaderConfig(row.kind) ? { revision: integrationConfigurationRevision(row) } : {}),
    lastHealth: row.last_health
      ? sanitizeForEgress(JSON.parse(row.last_health) as IntegrationHealth).value
      : null,
    lastHealthAt: row.last_health_at,
    status: statusDto(row),
  });

  async function loadIntegration(id: string): Promise<IntegrationsTable> {
    const row = await db
      .selectFrom("integrations")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.integration_not_found_d800a7382e", { apiValue0: `${id}` }),
        404
      );
    return row;
  }

  app.get("/integrations", { schema: { tags: ["integrations"] } }, async req => {
    const scope = await currentAdminReadScope(req, db);
    const rows = await db.selectFrom("integrations").selectAll().orderBy("name").execute();
    const scans = await readMediaServerScans(db);
    const handoffs = await readRommHandoffs(db);
    const result = {
      integrations: rows.map((row) => ({
        ...integrationDto(row),
        // ST079: the last scan Mediarr requested from this media server (null = none recorded)
        lastScan: scans.get(row.id) ?? null,
        // RomM: the last platform rescan Mediarr asked for and RomM's answer (null = none yet)
        ...(row.kind === "romm" ? { lastHandoff: handoffs.get(row.id) ?? null } : {}),
      })),
    };
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current integration configuration scope changed", 403);
    return result;
  });

  app.post("/integrations/media-server/preview", {
    schema: { body: mediaServerConnectionPreviewBody, tags: ["integrations"] },
  }, async (req, reply) => {
    reply.header("cache-control", "private, no-store");
    const scope = await currentAdminReadScope(req, db);
    const { kind, url, token, pathMapping } = req.body as z.infer<typeof mediaServerConnectionPreviewBody>;
    const client = new MediaServerClient(http, kind, { url, token });
    let libraries;
    try {
      libraries = await client.libraries({ verifyResponse: true });
    } catch {
      throw new AppError(ErrorCode.INTERNAL, "Could not read the media server libraries with the supplied connection.", 502);
    }
    const roots = await db.selectFrom("root_folders").select(["path", "domain", "label"])
      .where("domain", "in", ["movie", "series", "anime", "music"]).orderBy("path").execute();
    const mappings = pathMapping ? [pathMapping] : [];
    const report = mediaServerRootCoverage(roots, libraries, mappings);
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current integration configuration scope changed", 403);
    return {
      roots: report.roots.map(({ path, domain, label, state, libraries: matches }) => {
        const wrong = new Set(matches.filter((library) => library.kindMismatch).map((library) => library.id));
        const coverage = wrong.size === 0 ? state : wrong.size === matches.length ? "wrong-kind"
          : mediaServerRootCoverage([{ path, domain, label }], libraries.filter((library) => !wrong.has(library.id)), mappings).roots[0]!.state;
        return { path, domain, label, state: coverage };
      }),
    };
  });

  app.post(
    "/integrations",
    {
      schema: {
        body: z.object({
          kind: z.enum(INTEGRATION_KINDS),
          name: postIntegrationsBodySchema,
          settings: postIntegrationsBodySchema_e78d,
          enabled: postIntegrationsBodySchema_e4a2,
          preparedAccount: z.literal(true).optional(),
        }),
        tags: ["integrations"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        kind: IntegrationKind;
        name: string;
        settings: Record<string, unknown>;
        enabled: boolean;
        preparedAccount?: true;
      };
      const account = await requestedAccount(body.kind, body, body.settings.url);
      if (account) body.settings = { ...body.settings, ...account.settings };
      const id = randomUUID();
      if (guardedReaderConfig(body.kind)) {
        const authorize = currentAdminDatabaseWrite(req, runtime, "reader.integration.create");
        const revision = await db.transaction().execute(async trx => {
          await authorize(trx); const at = nowIso();
          await trx.insertInto("integrations").values({ id, kind: body.kind, name: body.name, settings: sealSettings(body.settings, cipher), enabled: body.enabled ? 1 : 0, last_health: null, last_health_at: null, created_at: at, updated_at: at }).execute();
          await authorize(trx);
          return integrationConfigurationRevision(await trx.selectFrom("integrations").selectAll().where("id", "=", id).executeTakeFirstOrThrow());
        });
        return reply.code(201).send({ id, revision });
      }
      const authorize = currentAdminDatabaseWrite(req, runtime, "integration.create");
      await db.transaction().execute(async trx => {
        await authorize(trx);
        await trx
        .insertInto("integrations")
        .values({
          id,
          kind: body.kind,
          name: body.name,
          settings: sealSettings(body.settings, cipher),
          enabled: body.enabled ? 1 : 0,
          last_health: null,
          last_health_at: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
        await authorize(trx);
      });
      if (account) await markPreparedAccountUsed(account);
      reply.code(201);
      return { id };
    }
  );

  app.put(
    "/integrations/:id",
    {
      schema: {
        params: putIntegrationsByIdParamsSchema,
        body: putIntegrationsByIdBodySchema,
        tags: ["integrations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as {
        name?: string;
        settings?: Record<string, unknown>;
        enabled?: boolean;
        expectedRevision?: string;
        preparedAccount?: true;
      };
      const row = await loadIntegration(id);
      const account = await requestedAccount(row.kind, body, body.settings?.url);
      if (account) body.settings = { ...body.settings, ...account.settings };
      if (guardedReaderConfig(row.kind)) {
        const authorize = currentAdminDatabaseWrite(req, runtime, "reader.integration.edit");
        const revision = await db.transaction().execute(async trx => {
          await authorize(trx);
          const current = await trx.selectFrom("integrations").selectAll().where("id", "=", id).executeTakeFirst();
          if (!current || current.kind !== row.kind || !body.expectedRevision || body.expectedRevision !== integrationConfigurationRevision(current))
            throw new AppError(ErrorCode.CONFLICT, "Reader connection changed; reload its current configuration before saving", 409);
          await trx.updateTable("integrations").set({
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.settings !== undefined ? { settings: sealSettings(mergeSettings(openSettings(current.settings, cipher), body.settings), cipher) } : {}),
            ...(body.enabled !== undefined ? { enabled: body.enabled ? 1 : 0 } : {}), updated_at: nowIso(),
          }).where("id", "=", id).execute();
          await authorize(trx);
          return integrationConfigurationRevision(await trx.selectFrom("integrations").selectAll().where("id", "=", id).executeTakeFirstOrThrow());
        });
        return { ok: true as const, revision };
      }
      const authorize = currentAdminDatabaseWrite(req, runtime, "integration.edit");
      await db.transaction().execute(async trx => {
        await authorize(trx);
        const latest = await trx.selectFrom("integrations").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
        if (latest.kind !== row.kind) throw new AppError(ErrorCode.CONFLICT, "Integration configuration changed; reload before editing", 409);
        const storedSettings = openSettings(latest.settings, cipher);
        if (latest.kind === "plex" && body.settings) for (const key of ["userId", "mediarrMusicAccountRevision"]) {
          if (Object.hasOwn(body.settings, key) && body.settings[key] !== storedSettings[key])
            throw new AppError(ErrorCode.VALIDATION_FAILED, "Use the separate music account review to change its binding", 400);
        }

        const updated = await trx
        .updateTable("integrations")
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.settings !== undefined
            ? {
                settings: sealSettings(
                  {
                    ...mergeSettings(storedSettings, body.settings),
                    ...(latest.kind === "plex" ? { userId: storedSettings.userId ?? null, mediarrMusicAccountRevision: storedSettings.mediarrMusicAccountRevision ?? null } : {}),
                  },
                  cipher
                ),
              }
            : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled ? 1 : 0 } : {}),
          updated_at: nowIso(),
        })
        .where("id", "=", id)
        .where("settings", "=", latest.settings)
        .where("updated_at", "=", latest.updated_at)
        .executeTakeFirstOrThrow();
        if (updated.numUpdatedRows !== 1n) throw new AppError(ErrorCode.CONFLICT, "Integration configuration changed; reload before editing", 409);
        await authorize(trx);
      });
      if (account) await markPreparedAccountUsed(account);
      return { ok: true as const };
    }
  );

  // ST080 (owner decision 2026-11-11): link a Plex integration with a code entered at plex.tv/link.
  // The account token goes straight into the integration's sealed settings and never reaches the
  // browser. Pending PINs live in memory for at most 15 minutes; plex.tv is contacted only here.
  const plexPins = new Map<number, { integrationId: string; expires: number }>();
  const PLEX_PIN_MS = 15 * 60_000;
  const plexClientIdentifier = async (): Promise<string> => {
    const key = "plex.clientIdentifier";
    const row = await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
    if (row?.value) return row.value;
    const value = randomUUID();
    await db
      .insertInto("app_settings")
      .values({ key, value, updated_at: nowIso() })
      .onConflict((conflict) => conflict.column("key").doNothing())
      .execute();
    return (await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirstOrThrow()).value;
  };
  const plexIntegration = async (id: string) => {
    const row = await loadIntegration(id);
    if (row.kind !== "plex")
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Only a Plex integration can be linked with a code.", 400, {
        reason: "PLEX_LINK_WRONG_KIND",
      });
    return row;
  };

  app.post(
    "/integrations/:id/plex-link",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["integrations"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await plexIntegration(id);
      const pin = await createPlexPin(http, await plexClientIdentifier());
      const now = Date.now();
      for (const [key, entry] of plexPins) if (entry.expires <= now) plexPins.delete(key);
      plexPins.set(pin.id, { integrationId: id, expires: now + PLEX_PIN_MS });
      return { pinId: pin.id, code: pin.code, linkUrl: PLEX_LINK_PAGE, expiresAt: new Date(now + PLEX_PIN_MS).toISOString() };
    }
  );

  app.post(
    "/integrations/:id/plex-link/:pinId/check",
    {
      schema: {
        params: z.object({ id: z.string().min(1).max(128), pinId: z.coerce.number().int().positive() }),
        tags: ["integrations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id, pinId } = req.params as { id: string; pinId: number };
      const pending = plexPins.get(pinId);
      if (!pending || pending.integrationId !== id || pending.expires <= Date.now()) {
        plexPins.delete(pinId);
        throw new AppError(ErrorCode.NOT_FOUND, "This Plex code expired. Start the link again.", 404, {
          reason: "PLEX_LINK_EXPIRED",
        });
      }
      const row = await plexIntegration(id);
      const token = await checkPlexPin(http, await plexClientIdentifier(), pinId);
      if (!token) return { linked: false as const };
      plexPins.delete(pinId);
      const authorize = currentAdminDatabaseWrite(req, runtime, "plex.link.edit");
      await db.transaction().execute(async trx => {
        await authorize(trx);
        const current = await trx.selectFrom("integrations").selectAll().where("id", "=", id).executeTakeFirst();
        if (!current || current.kind !== "plex" || integrationConfigurationRevision(current) !== integrationConfigurationRevision(row))
          throw new AppError(ErrorCode.CONFLICT, "Plex connection changed; restart the link", 409);
        const updated = await trx.updateTable("integrations").set({
          settings: sealSettings({ ...openSettings(current.settings, cipher), token, mediarrMusicAccountRevision: randomUUID() }, cipher),
          updated_at: nowIso(),
        }).where("id", "=", id).where("settings", "=", current.settings).where("updated_at", "=", current.updated_at).executeTakeFirstOrThrow();
        if (updated.numUpdatedRows !== 1n) throw new AppError(ErrorCode.CONFLICT, "Plex connection changed; restart the link", 409);
        await authorize(trx);
      });
      req.log.warn({ integrationId: id }, "Plex integration linked through plex.tv");
      return { linked: true as const };
    }
  );

  app.delete(
    "/integrations/:id",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["integrations"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await loadIntegration(id);
      await db.deleteFrom("integrations").where("id", "=", id).execute();
      return { ok: true as const };
    }
  );

  /**
   * Media-server drift and metadata conflicts for Movies or Series episodes (TODO 339): read-only
   * comparison of the files Mediarr owns with what one Plex/Jellyfin/Emby server lists. Admin-only (it uses the
   * server's token); optional `pathMappings` in the integration settings translate server paths.
   */
  app.get(
    "/integrations/:id/media-server-drift",
    {
      schema: {
        params: putIntegrationsByIdParamsSchema,
        querystring: getIntegrationsByIdMediaServerDriftQuerySchema,
        tags: ["integrations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { kind } = req.query as { kind: "movie" | "episode" };
      const row = await loadIntegration(id);
      const client = buildIntegrationClient(http, row, cipher);
      if (!(client instanceof MediaServerClient))
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.drift_checks_need_a_plex_6513e32f9e"),
          400
        );
      const settings = openSettings(row.settings, cipher) as { pathMappings?: unknown };
      const mappings = Array.isArray(settings.pathMappings)
        ? settings.pathMappings.filter(
            (m): m is MediaServerPathMapping =>
              typeof (m as MediaServerPathMapping)?.mediarrPath === "string" &&
              typeof (m as MediaServerPathMapping)?.serverPath === "string"
          )
        : [];
      try {
        return await mediaServerDrift(
          db,
          kind,
          (cursor) => client.itemsPage(kind, cursor),
          mappings,
          { privateRoots: adultRootPaths() }
        );
      } catch (error) {
        // the upstream error text is not echoed: it may carry the server URL
        const status = (error as { statusCode?: unknown }).statusCode;
        throw new AppError(
          ErrorCode.INTERNAL,
          applicationMessage("apiMessage.the_media_server_could_not_a3052df6f4", {
            apiValue0: `${typeof status === "number" ? ` (HTTP ${status})` : ""}`,
          }),
          502
        );
      }
    }
  );

  const mediaServerFor = async (id: string) => {
    const row = await loadIntegration(id);
    const client = buildIntegrationClient(http, row, cipher);
    if (!(client instanceof MediaServerClient))
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.drift_checks_need_a_plex_6513e32f9e"),
        400
      );
    const settings = openSettings(row.settings, cipher) as { pathMappings?: unknown };
    const mappings = Array.isArray(settings.pathMappings)
      ? settings.pathMappings.filter(
          (m): m is MediaServerPathMapping =>
            typeof (m as MediaServerPathMapping)?.mediarrPath === "string" &&
            typeof (m as MediaServerPathMapping)?.serverPath === "string"
        )
      : [];
    return { client, mappings };
  };
  // Exact canonical title evidence only. This read is available in Observe mode too.
  app.get("/integrations/:id/title-evidence", {
    schema: { params: putIntegrationsByIdParamsSchema, querystring: z.object({ kind: z.enum(["movie", "series"]), identityId: z.string().uuid() }), tags: ["integrations"] },
  }, async (req, reply) => {
    requireAdmin(req);
    const scope = await currentAdminReadScope(req, db);
    const { id } = req.params as { id: string };
    const { kind, identityId } = req.query as { kind: "movie" | "series"; identityId: string };
    const row = await loadIntegration(id);
    if (!row.enabled) return { status: "unknown", reason: "unavailable", checkedAt: nowIso(), matchedFiles: 0, totalFiles: null, href: null };
    const { client, mappings } = await mediaServerFor(id);
    const configured = (openSettings(row.settings, cipher) as { pathMappings?: unknown }).pathMappings;
    if (configured !== undefined && (!Array.isArray(configured) || configured.length !== mappings.length))
      return { status: "unknown", reason: "mapping", checkedAt: nowIso(), matchedFiles: 0, totalFiles: null, href: null };
    reply.header("cache-control", "private, no-store");
    const evidence = await mediaServerTitleEvidence(db, kind, identityId, {
      itemsPage: cursor => client.itemsPage(kind === "movie" ? "movie" : "episode", cursor),
      itemWebLink: itemId => client.itemWebLink(itemId),
    }, mappings, { privateRoots: adultRootPaths() });
    const current = await loadIntegration(id);
    if ((await currentAdminReadScope(req, db)).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current media-server evidence scope changed.", 403);
    return current.enabled && current.settings === row.settings && current.kind === row.kind ? evidence
      : { status: "unknown", reason: "changed", checkedAt: nowIso(), matchedFiles: 0, totalFiles: null, href: null };
  });
  const upstreamFailure = (error: unknown) => {
    // the upstream error text is not echoed: it may carry the server URL
    const status = (error as { statusCode?: unknown }).statusCode;
    return new AppError(
      ErrorCode.INTERNAL,
      applicationMessage("apiMessage.the_media_server_could_not_a3052df6f4", {
        apiValue0: `${typeof status === "number" ? ` (HTTP ${status})` : ""}`,
      }),
      502
    );
  };

  /**
   * ST078: which server library covers each Mediarr root folder (read-only). Roots outside the
   * caller's privacy scope are left out; path mappings are changed only through the guarded
   * integration update route.
   */
  app.get(
    "/integrations/:id/root-coverage",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["integrations"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { client, mappings } = await mediaServerFor(id);
      const adult = (await privacyScope(req, db)).adult;
      const registered = runtime.workbench
        .roots()
        .filter((root) => root.kind === "library" && (adult || !isAdultRootId(root.id)));
      const hidden = new Set(adultRootPaths());
      const folders = await db.selectFrom("root_folders").select(["path", "domain", "label"]).execute();
      const roots = new Map<string, CoverageRoot>();
      for (const root of registered)
        roots.set(root.path, { path: root.path, domain: root.domain ?? null, label: null });
      for (const folder of folders) {
        if (!adult && [...hidden].some((path) => folder.path === path || folder.path.startsWith(`${path}/`)))
          continue;
        roots.set(folder.path, { path: folder.path, domain: folder.domain, label: folder.label });
      }
      let libraries;
      try {
        libraries = await client.libraries();
      } catch (error) {
        throw upstreamFailure(error);
      }
      const report = mediaServerRootCoverage([...roots.values()], libraries, mappings);
      return sanitizeForEgress({
        kind: client.kind,
        mappings: mappings.length,
        ...report,
        // FE081: proposed mappings for unlinked roots; applied only through the guarded settings route
        suggestions: suggestPathMappings(report, libraries),
      }).value;
    }
  );

  /**
   * FE049: who is watching now and why it transcodes, exactly as the server reports it
   * (read-only). Outside the adult privacy scope a session on an adult or unknown file is
   * listed without its title.
   */
  app.get(
    "/integrations/:id/live-sessions",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["integrations"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { client, mappings } = await mediaServerFor(id);
      const adultInScope = (await privacyScope(req, db)).adult;
      let sessions;
      try {
        sessions = await client.liveSessions();
      } catch (error) {
        throw upstreamFailure(error);
      }
      // FE051: keep the transcodes the server reported so files that keep transcoding stand out.
      // A database write inside a read, so it goes through the central authorization; under
      // Observe nothing is kept and the view still answers.
      const transcodes = sessions.filter((session) => session.decision === "transcode" && session.path);
      let transcodesRecorded: boolean | null = null;
      if (transcodes.length > 0) {
        transcodesRecorded = false;
        if (await runtime.authorizeDatabaseMutation(db, "integrations.transcode-observations")) {
          await recordTranscodeObservations(
            db,
            id,
            transcodes.map((session) => ({
              localPath: toMediarrPath(session.path!, mappings).replace(/\\/g, "/"),
              title: session.grandparentTitle ? `${session.grandparentTitle} â€” ${session.title ?? ""}`.trim() : session.title,
              causes: transcodeCauses(session),
              videoFrom: session.video?.from ?? null,
              audioFrom: session.audio?.from ?? null,
            }))
          ).catch(() => 0);
          transcodesRecorded = true;
        }
      }
      return sanitizeForEgress({
        kind: client.kind,
        checkedAt: nowIso(),
        transcodesRecorded,
        sessions: sessions.map((session) =>
          scopeLiveSession(session, { adultInScope, adultRoots: adultRootPaths(), mappings })
        ),
      }).value;
    }
  );

  /**
   * FE090: where the Audiobookshelf user (the API key's owner) is in one audiobook edition. Uses
   * the item id Mediarr's own publication recorded; Audiobookshelf is only read and stays the
   * product that plays and keeps progress. Answers honestly when the edition was never published.
   */
  const absProgressQuery = z.object({ editionId: z.string().uuid() }).strict();
  app.get(
    "/integrations/audiobookshelf/progress",
    { schema: { querystring: absProgressQuery, tags: ["integrations"] } },
    async (req) => {
      requireAdmin(req);
      const { editionId } = absProgressQuery.parse(req.query);
      const published = await db
        .selectFrom("events")
        .select(["payload", "occurred_at"])
        .where("type", "=", "audiobook.published")
        .where("resource_ref", "=", `audiobook-edition:${editionId}`)
        .orderBy("occurred_at", "desc")
        .limit(1)
        .executeTakeFirst();
      let itemId: string | null = null;
      try {
        const payload = JSON.parse(published?.payload ?? "null") as { itemId?: unknown } | null;
        itemId = typeof payload?.itemId === "string" && payload.itemId ? payload.itemId : null;
      } catch {
        itemId = null;
      }
      if (!itemId) return { state: "not-published" as const, progress: null };
      const rows = await db
        .selectFrom("integrations")
        .select(["id", "name", "kind", "settings"])
        .where("kind", "=", "audiobookshelf")
        .where("enabled", "=", 1)
        .orderBy("name")
        .execute();
      if (rows.length === 0) return { state: "no-connection" as const, progress: null };
      let lastError: string | null = null;
      for (const row of rows) {
        const client = buildIntegrationClient(http, row, cipher);
        if (!(client instanceof AudiobookshelfPublisher)) continue;
        try {
          const progress = await client.progress(itemId);
          return sanitizeForEgress({
            state: progress ? ("found" as const) : ("not-started" as const),
            connection: row.name,
            progress,
          }).value;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
      return sanitizeForEgress({ state: "unreachable" as const, progress: null, error: lastError }).value;
    }
  );

  /**
   * FE110: search the podcast transcripts the speech-to-text service already produced for a word
   * or phrase; answers the episodes and the moments (cue start times). Read-only.
   */
  const transcriptSearchQuery = z.object({ q: z.string().min(1).max(100) }).strict();
  app.get(
    "/integrations/transcription/search",
    { schema: { querystring: transcriptSearchQuery, tags: ["integrations"] } },
    async (req) => {
      requireAdmin(req);
      const { q } = transcriptSearchQuery.parse(req.query);
      return searchTranscripts(db, q);
    }
  );

  /**
   * FE104: how much smaller the imported Tdarr versions are than their source (Mediarr's own
   * records), plus the space-saved figure Tdarr itself reports. Read-only on both sides.
   */
  app.get("/integrations/tdarr/savings", { schema: { tags: ["integrations"] } }, async (req) => {
    requireAdmin(req);
    const adult = (await privacyScope(req, db)).adult;
    const local = await localTdarrSavings(db, adult);
    const rows = await db
      .selectFrom("integrations")
      .select(["id", "name", "kind", "settings"])
      .where("kind", "=", "tdarr")
      .where("enabled", "=", 1)
      .orderBy("name")
      .execute();
    const tdarr = [];
    for (const row of rows) {
      const client = buildIntegrationClient(http, row, cipher);
      if (!(client instanceof TdarrClient)) continue;
      try {
        tdarr.push({ connection: row.name, ...parseTdarrStatistics(await client.statistics()), error: null });
      } catch (error) {
        tdarr.push({ connection: row.name, savedGb: null, transcodes: null, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return sanitizeForEgress({ ...local, tdarr }).value;
  });

  /**
   * FE051: files the media servers reported transcoding on two or more evenings, with the causes
   * the server named and the Mediarr title that owns the file. Read-only; paths never leave the
   * server and files under adult roots are left out outside the adult privacy scope.
   */
  app.get("/integrations/transcode-problems", { schema: { tags: ["integrations"] } }, async (req) => {
    requireAdmin(req);
    const adult = (await privacyScope(req, db)).adult;
    return listTranscodeProblems(db, { adult, adultRoots: adultRootPaths() });
  });

  /**
   * Watched state (TODO 334): read the server's played state for Movie or episode files and record
   * it per Mediarr file. The server is only read; the stored evidence lets a retention policy keep
   * unwatched copies. Plex reports it for the token's account, Jellyfin/Emby for the configured user.
   */
  app.post(
    "/integrations/:id/play-state",
    {
      schema: {
        params: putIntegrationsByIdParamsSchema,
        querystring: getIntegrationsByIdMediaServerDriftQuerySchema,
        tags: ["integrations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { kind } = req.query as { kind: "movie" | "episode" };
      const row = await loadIntegration(id);
      const client = buildIntegrationClient(http, row, cipher);
      if (!(client instanceof MediaServerClient) || row.enabled !== 1)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.watched_state_needs_an_enabled_93313449c7"),
          400
        );
      const mutation = await runtime.mutationGuard.authorize(
        "integrations.mediaserver.play-state",
        "mutate"
      );
      if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      const settings = openSettings(row.settings, cipher) as { pathMappings?: unknown };
      const mappings = Array.isArray(settings.pathMappings)
        ? settings.pathMappings.filter(
            (m): m is MediaServerPathMapping =>
              typeof (m as MediaServerPathMapping)?.mediarrPath === "string" &&
              typeof (m as MediaServerPathMapping)?.serverPath === "string"
          )
        : [];
      try {
        return await recordMediaServerPlayStates(
          db,
          id,
          kind,
          (cursor) => client.itemsPage(kind, cursor, 200, true),
          mappings,
          { privateRoots: adultRootPaths() }
        );
      } catch (error) {
        if (error instanceof AppError) throw error;
        const status = (error as { statusCode?: unknown }).statusCode;
        throw new AppError(
          ErrorCode.INTERNAL,
          applicationMessage("apiMessage.the_media_server_could_not_a3052df6f4", {
            apiValue0: `${typeof status === "number" ? ` (HTTP ${status})` : ""}`,
          }),
          502
        );
      }
    }
  );

  /**
   * Repair for the "not listed by the media server" drift class (TODO 340): ask the server to
   * rescan specific Mediarr files through the same durable, guarded outbox the post-import refresh
   * uses. Only present library files are accepted, and only for a server that sees Mediarr's own
   * paths (a mapped server would be sent paths it cannot resolve).
   */
  app.post(
    "/integrations/:id/media-server-drift/refresh",
    {
      schema: {
        params: putIntegrationsByIdParamsSchema,
        body: postIntegrationsByIdMediaServerDriftRefreshBodySchema,
        tags: ["integrations"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { paths } = req.body as { paths: string[] };
      // The same read-only evidence and effect the generic Integrity repair executor uses for the
      // `media-server.not-listed` finding class.
      // Outside the adult scope an adult file answers exactly like a file that is not present.
      const inScope = (await privacyScope(req, db)).adult;
      const evidence = await reviewMediaServerRefresh(
        db,
        cipher,
        id,
        paths,
        inScope ? {} : { hideAdult: { adultRoots: adultRootPaths() } }
      );
      const mutation = await runtime.mutationGuard.authorize(MEDIA_SERVER_REFRESH_OP, "mutate");
      if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      await enqueueMediaServerRefresh(runtime.outbox, id, evidence.paths);
      reply.code(202);
      return { queued: evidence.paths.length };
    }
  );

  app.post(
    "/integrations/:id/test",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["integrations"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const row = await loadIntegration(id);
      const readerScope = guardedReaderConfig(row.kind) ? await currentAdminReadScope(req, db) : null;
      let health: IntegrationHealth;
      const started = performance.now();
      if (row.kind === "slskd") {
        const capabilities = await buildSlskdClient(http, row, cipher).capabilities();
        health = {
          ok: capabilities.reachable,
          checkedAt: nowIso(),
          ...(capabilities.version ? { version: capabilities.version } : {}),
          detail: capabilities.reachable
            ? capabilities.supportsDownloads
              ? "Search, isolated downloads, progress and cancellation are available."
              : "slskd is reachable, but isolated download batches require version 0.26.0 or newer."
            : "slskd is unreachable",
        };
      } else {
        health = sanitizeForEgress(await buildIntegrationClient(http, row, cipher).test()).value;
      }
      const stored = recordIntegrationHealth(
        parseStoredHealth(row.last_health),
        health,
        performance.now() - started
      );
      if (readerScope) {
        const authorize = currentAdminDatabaseWrite(req, runtime, "reader.integration.test-observation");
        await db.transaction().execute(async trx => {
          await authorize(trx);
          const latest = await trx.selectFrom("integrations").selectAll().where("id", "=", id).executeTakeFirst();
          if (!latest || integrationConfigurationRevision(latest) !== integrationConfigurationRevision(row)) throw new AppError(ErrorCode.CONFLICT, "Reader configuration changed during its connection test; test the current connection again", 409);
          if ((await currentAdminReadScope(req, trx)).key !== readerScope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current reader configuration scope changed", 403);
          await trx.updateTable("integrations").set({ last_health: JSON.stringify(stored), last_health_at: nowIso() }).where("id", "=", id).execute();
          await recordConnectionCheck(trx, "integration", id, health.ok);
          await authorize(trx);
        });
        if ((await currentAdminReadScope(req, db)).key !== readerScope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current reader configuration scope changed", 403);
        return { ...health, status: statusDto({ ...row, last_health: JSON.stringify(stored) }) };
      }
      await db
        .updateTable("integrations")
        .set({ last_health: JSON.stringify(stored), last_health_at: nowIso() })
        .where("id", "=", id)
        .execute();
      // FE075: hourly health history for the 30-day strip on System
      await recordConnectionCheck(db, "integration", id, health.ok);
      return {
        ...health,
        status: statusDto({ ...row, last_health: JSON.stringify(stored) }),
      };
    }
  );

  app.get(
    "/integrations/:id/detail",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["integrations"] } },
    async (req, reply) => {
      const scope = await currentAdminReadScope(req, db);
      const { id } = req.params as { id: string };
      const row = await loadIntegration(id);
      const result = await (async () => {
        if (row.kind === "slskd") return { capabilities: await buildSlskdClient(http, row, cipher).capabilities() };
        const client = buildIntegrationClient(http, row, cipher);
        if (client instanceof MediaServerClient) return { libraries: await client.libraries() };
        if (client instanceof AudiobookshelfPublisher) return { libraries: await client.libraries() };
        if (client instanceof TdarrClient) return { nodes: await client.nodes() };
        if (client instanceof CrossSeedClient) return { notifications: await recentCrossSeedNotifications(db, row.id) };
        if (client instanceof SeerrClient) return { recentRequests: await client.recentRequests(10) };
        if (client instanceof ReaderLibraryRefreshClient) return { libraries: await client.libraries() };
        if (client instanceof CalibreHandoffClient) return { libraries: await client.libraries() };
        return {};
      })();
      if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current integration detail permission changed", 403);
      if (integrationConfigurationRevision(await loadIntegration(id)) !== integrationConfigurationRevision(row)) throw new AppError(ErrorCode.CONFLICT, "The integration changed while its details were being read", 409);
      reply.header("Cache-Control", "private, no-store").header("Vary", "Cookie"); return result;
    }
  );

  /**
   * RomM (optional): hand the registered game platforms to one RomM connection now. Queues the same
   * gated job a games scan queues; RomM rescans only platforms it already knows.
   */
  app.post(
    "/integrations/:id/romm/handoff",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["integrations"] } },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const row = await loadIntegration(id);
      if (row.kind !== "romm" || row.enabled !== 1)
        throw new AppError(ErrorCode.VALIDATION_FAILED, "Choose an enabled RomM connection", 400);
      const platforms = (
        await db
          .selectFrom("game_platforms as p")
          .select("p.name")
          .where("p.name", "!=", "PC")
          .where((eb) => eb.exists(eb.selectFrom("games as g").select("g.identity_id").whereRef("g.platform_id", "=", "p.id")))
          .orderBy("p.name")
          .execute()
      ).map((platform) => platform.name);
      if (!platforms.length)
        throw new AppError(ErrorCode.VALIDATION_FAILED, "No games are registered in a platform folder yet", 400);
      const jobId = await runtime.engine.enqueue(
        "romm.scan",
        { integrationId: id, platforms },
        { correlationId: req.id }
      );
      reply.code(202);
      return { jobId, platforms };
    }
  );

  app.post(
    "/integrations/:id/refresh",
    {
      schema: {
        params: putIntegrationsByIdParamsSchema,
        body: postIntegrationsByIdRefreshBodySchema,
        tags: ["integrations"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { paths } = req.body as { paths: string[] };
      const row = await loadIntegration(id);
      const client = buildIntegrationClient(http, row, cipher);
      if (client instanceof MediaServerClient) {
        if (paths.length === 0) {
          // ST079: a full refresh is recorded so the card can warn that it was used
          await timedScan(db, id, "full", () => client.refreshAll(), () => null);
          return { refreshed: "all" };
        }
      }
      if (client instanceof TdarrClient) {
        await client.requestScan(paths);
        return { scanned: paths.length };
      }
      // Every media server (Plex/Jellyfin/Emby/Audiobookshelf) publishes through the one contract.
      if (isMediaServerPublisher(client)) {
        const results = [];
        for (const p of paths)
          results.push(
            client instanceof MediaServerClient
              ? await timedScan(db, id, "targeted", () => client.publishPath(p), (r) => r.target)
              : await client.publishPath(p)
          );
        return {
          refreshed: paths.length,
          published: results.filter((result) => result.published).length,
          results,
        };
      }
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.does_not_support_refresh_ea01667743", {
          apiValue0: `${row.kind}`,
        }),
        400
      );
    }
  );

  // ST124: the address links in messages point at. Only notification links use it.
  app.get("/notifications/public-url", { schema: { tags: ["notifications"] } }, async (req) => {
    requireAdmin(req);
    return {
      value: await readNotificationPublicUrl(db),
      deploymentPublicUrl: config.publicUrl ?? null,
    };
  });

  app.put(
    "/notifications/public-url",
    {
      schema: {
        body: z.object({ value: z.string().max(2048).nullable() }).strict(),
        tags: ["notifications"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const raw = (req.body as { value: string | null }).value;
      const trimmed = raw?.trim() ?? "";
      const value = trimmed === "" ? null : normalizeNotificationPublicUrl(trimmed);
      if (trimmed !== "" && value === null)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          "Use an http(s) address without user name, password, query or fragment.",
          400,
          { reason: "NOTIFICATION_PUBLIC_URL_INVALID" }
        );
      await writeNotificationPublicUrl(db, value);
      return { value, deploymentPublicUrl: config.publicUrl ?? null };
    }
  );

  app.get("/notifications/targets", { schema: { tags: ["notifications"] } }, async (req) => {
    // Topics, chat ids, mail hosts and phone numbers are configuration: admins only, like the siblings.
    await currentAdminReadScope(req, db);
    const rows = await db.selectFrom("notification_targets").selectAll().orderBy("name").execute();
    return {
      targets: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        name: r.name,
        settings: sanitizeForEgress(
          redactSettings(
            JSON.parse(r.settings) as Record<string, unknown>,
            NOTIFICATION_SECRET_KEY_RE
          )
        ).value,
        events: JSON.parse(r.events) as string[],
        enabled: r.enabled === 1,
        health: (r.health ?? "unknown") as "unknown" | "healthy" | "degraded" | "failing",
        lastSuccessAt: r.last_success_at,
        lastFailureAt: r.last_failure_at,
        lastError: sanitizeForEgress(r.last_error).value,
        consecutiveFailures: Number(r.consecutive_failures ?? 0),
        // ST087: a target pauses itself after this many failures in a row
        pausedAt: r.paused_at ?? null,
        pauseAfterFailures: NOTIFICATION_PAUSE_AFTER_FAILURES,
        // ST089: compact (title + one line) or extended (the full message)
        messageFormat: notificationMessageFormat(r.message_format),
      })),
    };
  });

  /** ST087: resume a target that paused itself after repeated delivery failures. */
  app.post(
    "/notifications/targets/:id/resume",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["notifications"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      if (!(await runtime.notificationRouter.resumeTarget(id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.target_not_found_762b8c1351", { apiValue0: `${id}` }),
          404
        );
      // the "not delivering" incident belongs to the failure streak that just ended
      await runtime.attention.recover(`notification-target-unhealthy:${id}`);
      await runtime.events.append("notifications.targets.changed", { payload: { id } });
      return { ok: true as const };
    }
  );

  app.post(
    "/notifications/targets",
    {
      schema: {
        body: z.object({
          kind: z.enum(NOTIFICATION_KINDS),
          name: postIntegrationsBodySchema,
          settings: postIntegrationsBodySchema_e78d,
          events: postNotificationsTargetsBodySchema,
          enabled: postIntegrationsBodySchema_e4a2,
        }),
        tags: ["notifications"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        kind: NotificationKind;
        name: string;
        settings: Record<string, unknown>;
        events: string[];
        enabled: boolean;
      };
      const id = randomUUID();
      await db
        .insertInto("notification_targets")
        .values({
          id,
          kind: body.kind,
          name: body.name,
          settings: sealSettings(body.settings, cipher, NOTIFICATION_SECRET_KEY_RE),
          events: JSON.stringify(body.events),
          enabled: body.enabled ? 1 : 0,
          created_at: nowIso(),
          updated_at: nowIso(),
          health: "unknown",
          last_success_at: null,
          last_failure_at: null,
          last_error: null,
          consecutive_failures: 0,
        })
        .execute();

      await db
        .insertInto("notification_rules")
        .values({
          id: randomUUID(),
          target_id: id,
          name: "Default",
          enabled: 1,
          priority: 100,
          event_classes: "[]",
          min_severity: "info",
          domains: "[]",
          user_id: null,
          quiet_hours: null,
          quiet_hours_bypass_critical: 1,
          group_window_seconds: 300,
          digest: 0,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      await runtime.events.append("notifications.targets.changed", { payload: { id } });
      reply.code(201);
      return { id };
    }
  );

  app.put(
    "/notifications/targets/:id",
    {
      schema: {
        params: putIntegrationsByIdParamsSchema,
        body: putNotificationsTargetsByIdBodySchema,
        tags: ["notifications"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as {
        name?: string;
        settings?: Record<string, unknown>;
        events?: string[];
        enabled?: boolean;
      };
      const row = await db
        .selectFrom("notification_targets")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.target_not_found_762b8c1351", { apiValue0: `${id}` }),
          404
        );
      await db
        .updateTable("notification_targets")
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.settings !== undefined
            ? {
                settings: sealSettings(
                  mergeSettings(openSettings(row.settings, cipher), body.settings),
                  cipher,
                  NOTIFICATION_SECRET_KEY_RE
                ),
              }
            : {}),
          ...(body.events !== undefined ? { events: JSON.stringify(body.events) } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled ? 1 : 0 } : {}),
          updated_at: nowIso(),
        })
        .where("id", "=", id)
        .execute();
      await runtime.events.append("notifications.targets.changed", { payload: { id } });
      return { ok: true as const };
    }
  );

  /** ST089: choose compact or extended messages for one target. */
  app.put(
    "/notifications/targets/:id/format",
    {
      schema: {
        params: putIntegrationsByIdParamsSchema,
        body: z.object({ format: z.enum(["compact", "extended"]) }).strict(),
        tags: ["notifications"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { format } = req.body as { format: "compact" | "extended" };
      const result = await db
        .updateTable("notification_targets")
        .set({ message_format: format, updated_at: nowIso() })
        .where("id", "=", id)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) === 0)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.target_not_found_762b8c1351", { apiValue0: `${id}` }),
          404
        );
      await runtime.events.append("notifications.targets.changed", { payload: { id } });
      return { ok: true as const, format };
    }
  );

  app.delete(
    "/notifications/targets/:id",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["notifications"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await db.deleteFrom("notification_targets").where("id", "=", id).execute();
      await runtime.events.append("notifications.targets.changed", { payload: { id } });
      return { ok: true as const };
    }
  );

  /**
   * ST083: how each event would arrive on this target, built from the real taxonomy and the
   * provider's own field mapping. Read only: nothing is sent and no settings leave the server.
   */
  app.get(
    "/notifications/targets/:id/preview",
    { schema: { params: putIntegrationsByIdParamsSchema, tags: ["notifications"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const row = await db
        .selectFrom("notification_targets")
        .select(["id", "kind", "message_format"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.target_not_found_762b8c1351", { apiValue0: `${id}` }),
          404
        );
      const publicUrl = await notificationLinkBase(db, config.publicUrl);
      const compact = notificationMessageFormat(row.message_format) === "compact";
      const previews = previewEventMessages(publicUrl)
        .map((sample) => (compact ? { ...sample, message: compactNotificationMessage(sample.message) } : sample))
        .map((sample) => ({
        eventClass: sample.eventClass,
        label: sample.label,
        preview:
          row.kind === "webpush"
            ? {
                format: "push" as const,
                title: titleFirstPushTitle("Example Movie (2024)", sample.message.title),
                text: sample.message.body,
                link: resourcePath(sample.message.resourceRef),
              }
            : notificationPreview(row.kind, sample.message),
      }));
      return { kind: row.kind, publicUrlConfigured: publicUrl !== null, previews };
    }
  );

  app.post(
    "/notifications/targets/:id/test",
    {
      schema: {
        params: putIntegrationsByIdParamsSchema,
        // ST084: "latest" replays the newest real event this target received
        querystring: z.object({ source: z.enum(["synthetic", "latest"]).optional() }),
        tags: ["notifications"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const source = (req.query as { source?: "synthetic" | "latest" }).source ?? "synthetic";
      const row = await db
        .selectFrom("notification_targets")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.target_not_found_762b8c1351", { apiValue0: `${id}` }),
          404
        );
      const grant = await runtime.effectBroker.authorize("EXTERNAL_MUTATION", "notifications.test");
      if (!grant.granted) {
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          grant.reason ?? "external delivery is suppressed in the current runtime mode",
          503
        );
      }
      const kind = row.kind;
      if (kind === "webpush") {
        // Web Push is addressed to people: the target test pushes to the caller's own devices.
        const summary = await runtime.webPush.sendTest(req.sessionUser!.id);
        if (summary.sent > 0) await runtime.notificationRouter.recordDelivery(id, { ok: true });
        return summary.sent > 0
          ? { ok: true as const }
          : {
              ok: false as const,
              error:
                summary.attempted === 0
                  ? "This user has no subscribed device"
                  : "No subscribed device accepted the test push",
            };
      }
      let message: NotificationMessage = {
        event: "test",
        title: "Mediarr test notification",
        body: `Target "${row.name}" (${row.kind}) is wired up correctly.`,
        occurredAt: nowIso(),
      };
      let replayed: { title: string; occurredAt: string } | null = null;
      if (source === "latest") {
        const incidentId = await latestRealIncident(db, id);
        const payload = incidentId ? await runtime.notificationRouter.messageFor(incidentId) : null;
        if (!payload) return { ok: false as const, noRealEvent: true as const };
        message = {
          event: payload.eventClass,
          title: `Mediarr (test): ${payload.title}`,
          body: payload.body,
          resourceRef: payload.resourceRef,
          occurredAt: payload.occurredAt,
          link: resourceLink(await notificationLinkBase(db, config.publicUrl), payload.resourceRef),
          severity: payload.severity,
        };
        replayed = { title: payload.title, occurredAt: payload.occurredAt };
      }
      try {
        await deliverToNotificationTarget(
          { db, http, scriptsDir: runtime.notificationScriptsDir, applicationUrl: await notificationLinkBase(db, config.publicUrl) },
          kind,
          openSettings(row.settings, cipher),
          message
        );
        await runtime.notificationRouter.recordDelivery(id, { ok: true });
        return { ok: true as const, ...(replayed ? { replayed } : {}) };
      } catch (err) {
        const safeError = sanitizeForEgress(err instanceof Error ? err.message : String(err)).value;
        await runtime.notificationRouter.recordDelivery(id, {
          ok: false,
          error: safeError,
        });
        return { ok: false as const, error: safeError };
      }
    }
  );
}

export function registerWebhookIngestion(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.post(
    "/webhooks/:source",
    {
      schema: {
        hide: true,
        params: postWebhooksBySourceParamsSchema,
        body: webhookPayloadSchema,
      },
      bodyLimit: 16 * 1024,
    },
    async (req, reply) => {
      const raw =
        (req.headers["x-api-key"] as string | undefined) ??
        (req.query as { token?: string }).token ??
        "";
      const token = await validateToken(db, raw, "webhook-ingest", req.ip);
      if (!token)
        throw new AppError(
          ErrorCode.UNAUTHENTICATED,
          applicationMessage("apiMessage.webhook_token_required_da297a0898"),
          401
        );
      if (webhookRateLimited(token.id)) {
        throw new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.webhook_rate_limit_exceeded_b6d0d7b905"),
          429
        );
      }
      const { source } = req.params as { source: string };
      const payload = (req.body ?? {}) as Record<string, unknown>;
      await runtime.events.append(`webhook.${source}`, {
        correlationId: req.id,
        payload: {
          notificationType: payload.notification_type ?? payload.NotificationType ?? null,
          subject: payload.subject ?? payload.Name ?? null,
          event: payload.event ?? payload.Event ?? null,
          receivedFrom: source,
        },
      });
      reply.code(202);
      return { accepted: true };
    }
  );
}

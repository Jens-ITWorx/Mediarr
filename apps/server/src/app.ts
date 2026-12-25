import { registerMediaServerCollectionRoutes } from "./routes/mediaServerCollections.js";
import { registerTelegramDownloadActionRoutes } from "./routes/telegramDownloadActions.js";
import { registerTraktWatchlistRoutes } from "./routes/traktWatchlist.js";
import { registerHomeAssistantMqttRoutes } from "./routes/homeAssistantMqtt.js";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { registerOpenSearchRoute } from "./opensearch.js";
import fastifySwagger from "@fastify/swagger";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { API_V1, AppError, ErrorCode } from "@mediarr/contracts";
import { SafeHttpClient } from "@mediarr/networking";
import type { AppConfig } from "@mediarr/config";
import type { DbHandle } from "@mediarr/database";
import { registerErrorHandling } from "./plugins/errors.js";
import { registerActorContext, registerAuth, requireAdmin } from "./plugins/auth.js";
import { registerBrowserMutationReceipts } from "./plugins/browserMutationReceipts.js";
import { registerEffectGuard } from "./plugins/effectGuard.js";
import { originFormTarget } from "./plugins/requestTarget.js";
import { registerSettingsChangeLog } from "./services/settingsChangeLog.js";
import { registerSettingsHistoryRoutes } from "./routes/settingsHistory.js";
import { registerHealthUxRoutes } from "./routes/healthUx.js";
import { registerSecretSetTracking } from "./services/secretAges.js";
import { registerConfigDraftRoutes } from "./routes/configDrafts.js";
import { registerSecurityHeaders } from "./plugins/securityHeaders.js";
import { registerApiCompression } from "./plugins/compression.js";
import { registerApiEtags } from "./plugins/etag.js";
import { registerSystemRoutes, MEDIARR_VERSION } from "./routes/system.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerOidcRoutes } from "./routes/oidc.js";
import { registerAccountRoutes } from "./routes/account.js";
import { registerUpdateRoutes } from "./routes/updates.js";
import { registerDesiredStateRoutes } from "./routes/desiredState.js";
import { registerJobRoutes } from "./routes/jobs.js";
import { registerVideoComparisonRoutes } from "./routes/videoComparison.js";
import { registerVideoUpgradeProtectionRoutes } from "./routes/videoUpgradeProtection.js";
import { registerVideoUpgradeHistoryRoutes } from "./routes/videoUpgradeHistory.js";
import { registerLibraryResourceRoutes } from "./routes/libraryResources.js";
import { registerStorageRoutes } from "./routes/storage.js";
import { storageBudget, writeStorageTier } from "./services/storageBudget.js";
import { readRecycleAutoPurge, writeRecycleAutoPurge } from "./services/recycleAutoPurge.js";
import { isAdultRootId, privacyScope } from "./services/adultScope.js";
import { registerIndexerRoutes } from "./routes/indexers.js";
import { registerDownloadClientRoutes } from "./routes/downloadClients.js";
import { registerCalendarFeed, registerLibraryRoutes } from "./routes/library.js";
import { registerTitleRefreshRoutes } from "./routes/titleRefresh.js";
import { registerSystemLogRoutes } from "./routes/systemLogs.js";
import { LogRing } from "./services/logRing.js";
import { registerVideoLanguageEvidenceRoutes } from "./routes/videoLanguageEvidence.js";
import { registerVideoTitleAliasesRoutes } from "./routes/videoTitleAliases.js";
import { registerArtworkRoutes } from "./routes/artwork.js";
import { registerArtworkSelectionRoutes } from "./routes/artworkSelection.js";
import { registerTokenRoutes } from "./routes/tokens.js";
import { registerAccountPreferenceRoutes } from "./routes/accountPreferences.js";
import { registerResourceNoticeRoutes } from "./routes/resourceNotices.js";
import { registerRemovedTitleRoutes } from "./routes/removedTitles.js";
import { registerPeopleRoutes } from "./routes/people.js";
import { registerPrivacyOverviewRoutes } from "./routes/privacyOverview.js";
import { registerManualReleaseFileRoutes } from "./routes/manualReleaseFile.js";
import { registerCompatGateway } from "./routes/compat.js";
import { registerLidarrCompat } from "./routes/compatLidarr.js";
import { registerIntegrationRoutes, registerWebhookIngestion } from "./routes/integrations.js";
import { registerTraktRoutes } from "./routes/trakt.js";
import { registerImportRevertRoutes } from "./routes/importRevert.js";
import { registerWebSubCallback } from "./routes/websub.js";
import { registerNotificationRuleRoutes } from "./routes/notificationRules.js";
import { registerPermissionRequestRoutes } from "./routes/permissionRequests.js";
import { registerWebPushRoutes } from "./routes/webPush.js";
import { registerPushJobRetryRoutes } from "./routes/pushJobRetry.js";
import { registerOnboardingMountRoutes } from "./routes/onboardingMounts.js";
import { registerCompletionWebhookRoutes } from "./routes/completionWebhook.js";
import { registerBootstrapRestoreRoutes } from "./routes/bootstrapRestore.js";
import { hasPendingBootstrapRestore } from "./services/bootstrapRestore.js";
import { registerMigrationRoutes } from "./routes/migration.js";
import { registerMigrationTakeoverRoutes } from "./routes/migrationTakeover.js";
import { registerShadowComparisonRoutes } from "./routes/shadowComparison.js";
import { registerDownloadAdoptionRoutes } from "./routes/downloadAdoption.js";
import { registerOpsRoutes } from "./routes/ops.js";
import { registerStudioRoutes } from "./routes/studio.js";
import { registerIntegrityDuplicatePlanRoutes } from "./routes/integrityDuplicatePlans.js";
import { registerIntegrityDuplicateAssessmentRoutes } from "./routes/integrityDuplicateAssessments.js";
import { registerIntegrityRepairRoutes } from "./routes/integrityRepairs.js";
import { registerRepresentationRoutes } from "./routes/representations.js";
import { registerRepresentationUnitRoutes } from "./routes/representationUnits.js";
import { registerRepresentationStateRoutes } from "./routes/representationState.js";
import { registerMetadataRoutes } from "./routes/metadata.js";
import { registerLibraryTagsRoutes } from "./routes/library-tags.js";
import { registerSeriesOptionsRoutes } from "./routes/series-options.js";
import { registerRenamePreviewRoutes } from "./routes/renamePreview.js";
import { registerSeriesFileAssignmentRoutes } from "./routes/seriesFileAssignments.js";
import { registerMovieFileAssignmentRoutes } from "./routes/movieFileAssignments.js";
import { registerMonitoringRoutes } from "./routes/monitoring.js";
import { registerComicsRoutes } from "./routes/comics.js";
import { registerGamesRoutes } from "./routes/games.js";
import { registerGameDumpRoutes } from "./routes/gameDumps.js";
import { registerPodcastRoutes } from "./routes/podcasts.js";
import { registerPeriodicalRoutes } from "./routes/periodicals.js";
import { registerCourseRoutes } from "./routes/courses.js";
import { registerNewsletterReaderRoutes } from "./routes/newsletterReader.js";
import { registerReadingProgressRoutes } from "./routes/readingProgress.js";
import { registerDigitalReleaseReminderRoutes } from "./routes/digitalReleaseReminders.js";
import { registerMusicPlayCountRoutes } from "./routes/musicPlayCounts.js";
import { registerCreatorFollowRoutes } from "./routes/creatorFollow.js";
import { registerMusicListeningGapRoutes } from "./routes/musicListeningGaps.js";
import { registerIndexerFaviconRoutes } from "./routes/indexerFavicon.js";
import { registerDownloadMoveCompletedRoutes } from "./routes/downloadMoveCompleted.js";
import { registerComicIssueCreatorRoutes } from "./routes/comicIssueCreators.js";
import { registerDomainProfileStartpointRoutes } from "./routes/domainProfileStartpoints.js";
import { registerComicArchiveProfileRoutes } from "./routes/comicArchiveProfiles.js";
import { registerObserveIntentRoutes } from "./routes/observeIntents.js";
import { registerPlexMusicAccountRoutes } from "./routes/plexMusicAccount.js";
import { registerMusicPlaylistRoutes } from "./routes/musicPlaylists.js";
import { registerAdultRoutes } from "./routes/adult.js";
import { registerAssistantRoutes } from "./routes/assistant.js";
import { registerAcquisitionOptInRoutes } from "./routes/acquisitionOptIns.js";
import { registerCreatorRoutes } from "./routes/creators.js";
import { registerMusicRoutes } from "./routes/music.js";
import { registerMusicDeduplicationRoutes } from "./routes/musicDeduplication.js";
import { registerAudiobookRoutes } from "./routes/audiobooks.js";
import { registerBookRoutes } from "./routes/books.js";
import { registerDomainImportRecoveryRoutes } from "./routes/domainImportRecovery.js";
import { registerRecoveryRoutes } from "./routes/recovery.js";
import { registerAutomationRoutes } from "./routes/automation.js";
import { registerVideoRecoveryRoutes } from "./routes/videoRecovery.js";
import { registerActionWebhooks, registerTorrentControlRoutes } from "./routes/torrentControl.js";
import { registerImportListRoutes } from "./routes/importLists.js";
import { registerExclusionRoutes } from "./routes/exclusions.js";
import { registerBlocklistRoutes } from "./routes/blocklist.js";
import { registerEpisodeReplacementRoutes } from "./routes/episodeReplacement.js";
import { registerLibraryMassEditRoutes } from "./routes/libraryMassEdit.js";
import { registerCollectionRoutes } from "./routes/collections.js";
import { registerCollectionCatalogueRoutes } from "./routes/collectionCatalogue.js";
import { registerFormatScoreMatrixRoutes } from "./routes/formatScoreMatrix.js";
import { registerRecentFormatTestRoutes } from "./routes/recentFormatTest.js";
import { registerPackCoverageRoutes } from "./routes/packCoverage.js";
import { registerAcquisitionHoldRoutes } from "./routes/acquisitionHolds.js";
import { registerPolicyRoutes } from "./routes/policy.js";
import { registerOwnershipRoutes } from "./routes/ownership.js";
import { registerTorrentRetirementRoutes } from "./routes/torrentRetirement.js";
import { registerWorkbenchRoutes } from "./routes/workbench.js";
import { registerResourceRoutes } from "./routes/resources.js";
import { registerWantedRoutes } from "./routes/wanted.js";
import { registerMovieSearchWindowRoutes } from "./routes/movieSearchWindow.js";
import { registerPosterPreferenceRoutes } from "./routes/posterPreference.js";
import { registerActivityPathBrowserRoutes } from "./routes/activityPathBrowser.js";
import { registerVideoUpgradeBudgetRoutes } from "./routes/videoUpgradeBudget.js";
import { registerBookEditionFactsRoutes } from "./routes/bookEditionFacts.js";
import { registerMusicTagComparisonRoutes } from "./routes/musicTagComparison.js";
import { registerClientSpeedModeRoutes } from "./routes/clientSpeedMode.js";
import { registerLetterboxdDiaryRoutes } from "./routes/letterboxdDiary.js";
import { registerConfigRestorePointRoutes } from "./routes/configRestorePoints.js";
import { registerAudiobookChapterTitleRoutes } from "./routes/audiobookChapterTitles.js";
import { registerAudioPreviewRoutes } from "./routes/audioPreview.js";
import { registerWatchedDownsizeRoutes } from "./routes/watchedDownsize.js";
import { registerAudiobookAudibleMetadataRoutes } from "./routes/audiobookAudibleMetadata.js";
import { registerSeriesEpisodeOrderRoutes } from "./routes/seriesEpisodeOrder.js";
import { registerInsightRoutes } from "./routes/insights.js";
import { registerSystemDiagnosticsRoutes } from "./routes/systemDiagnostics.js";
import { registerReleasePushRoutes } from "./routes/releasePush.js";
import { registerOperationsRoutes } from "./routes/operations.js";
import { registerRecycleBinRoutes } from "./routes/recycleBin.js";
import { registerActivityRoutes } from "./routes/activity.js";
import { registerExtensionRoutes } from "./routes/extensions.js";
import { createMetrics } from "./services/metrics.js";
import { validateToken } from "./services/tokens.js";
import type { Runtime } from "./services/runtime.js";

/**
 * Redacts secret-bearing query params, including OIDC ceremony values, from application logs. The
 * adult domain's query strings (search terms, filters) never reach the logs at all.
 */
export function redactUrlSecrets(url: string): string {
  const query = url.indexOf("?");
  if (query >= 0 && /^\/api\/v1\/adult(?:\/|$)/i.test(url.slice(0, query)))
    return url.slice(0, query);
  return url.replace(
    /([?&](?:token|apikey|api_key|password|secret|code|state|session_state)=)[^&#]*/gi,
    "$1[REDACTED]"
  );
}

export interface BuildAppOptions {
  config: AppConfig;
  dbHandle: DbHandle;
  /** background runtime (job engine, scheduler, events, outbox) */
  runtime: Runtime;
  /** absolute path to the built web app; served with SPA fallback when present */
  webDistDir?: string;
  /**
   * Test seam: invoked once per registered route (Fastify onRoute), including `hide:true` routes that
   * are absent from the OpenAPI spec. The exhaustive deny-all inventory gate uses this to prove every
   * mutating route is covered by the guard; it has no effect in production callers, which omit it.
   */
  onRoute?: (route: { method: string | string[]; url: string }) => void;
  /** Test seam: SSE keepalive / session re-validation interval for `/events/stream` (default 15 s). */
  sseKeepaliveMs?: number | undefined;
}

/**
 * How the web build is served. The build writes .br and .gz copies, sent when the browser accepts
 * them. Hashed files under assets/ never change under the same name, so the browser may keep them
 * for a year; index.html, the service worker and the manifest are checked on every load.
 */
export function webStaticOptions(root: string) {
  return {
    root,
    index: "index.html",
    preCompressed: true,
    cacheControl: false,
    setHeaders: (reply: { header: (name: string, value: string) => unknown }, filePath: string) => {
      reply.header(
        "cache-control",
        /[\\/]assets[\\/]/.test(filePath) ? "public, max-age=31536000, immutable" : "no-cache"
      );
    },
  };
}

export async function buildApp({
  config,
  dbHandle,
  runtime,
  webDistDir,
  onRoute,
  sseKeepaliveMs,
}: BuildAppOptions): Promise<FastifyInstance> {
  // The log viewer's recent lines: fed after pino's redaction (see LogRing).
  const logRing = new LogRing();
  const app = Fastify({
    // Hooks and router must agree on the path: see originFormTarget.
    rewriteUrl: (req) => originFormTarget(req.url),
    // A browser tab holds the live event stream open for ever; without this close() waits on it and
    // a stop only ends when Docker kills the container.
    forceCloseConnections: true,
    logger: {
      level: config.logLevel,
      // Redaction is a convention, not an afterthought: never log these paths.
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "req.headers['x-api-key']",
          "req.headers['x-mediarr-signature']",
          "res.headers['set-cookie']",
          "*.password",
          "*.apiKey",
          "*.token",
          "*.secret",
        ],
        censor: "[REDACTED]",
      },
      hooks: { streamWrite: logRing.tee },
      serializers: {
        // Calendar feeds / webhook ingestion / compat accept a bearer secret as a query param
        // (external callers that cannot set headers). Never let that secret reach the logs.
        req(req: FastifyRequest) {
          return {
            method: req.method,
            url: redactUrlSecrets(req.url),
            remoteAddress: req.ip,
            ...(req.headers.host ? { host: req.headers.host } : {}),
          };
        },
      },
      ...(config.env === "development"
        ? { transport: { target: "pino-pretty", options: { translateTime: "HH:mm:ss" } } }
        : {}),
    },
    genReqId: () => crypto.randomUUID(),
    // R6.4: proxies are NOT trusted by default â€” a direct client cannot spoof X-Forwarded-For for
    // login rate-limiting / audit. Configure MEDIARR_TRUSTED_PROXIES for a known reverse proxy.
    trustProxy: config.trustedProxies,
    bodyLimit: 4 * 1024 * 1024,
  });

  if (onRoute) app.addHook("onRoute", (r) => onRoute({ method: r.method, url: r.url }));

  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, body: string, done) => {
      if (typeof body === "string" && body.trim() === "") {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(body) as unknown);
      } catch (err) {
        const error = err as Error & { statusCode?: number };
        error.statusCode = 400;
        done(error, undefined);
      }
    }
  );

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(fastifyCookie, {
    secret: config.secretKeyPrevious
      ? [config.secretKey.reveal(), config.secretKeyPrevious.reveal()]
      : config.secretKey.reveal(),
  });

  await app.register(fastifySwagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "Mediarr API", version: MEDIARR_VERSION },
      servers: [{ url: "/" }],
    },
    transform: jsonSchemaTransform,
  });

  const dist =
    webDistDir ??
    config.webDistDir ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  const serveWeb = existsSync(dist);

  registerSecurityHeaders(app, { https: config.secureCookies === true });
  // MA032: before compression, so the tag describes the JSON itself and a 304 skips compressing
  registerApiEtags(app);
  registerApiCompression(app);
  registerErrorHandling(app, { spaFallback: serveWeb });
  registerAuth(app, dbHandle.db);
  registerActorContext(app);
  registerEffectGuard(app, dbHandle.db);
  registerBrowserMutationReceipts(app, dbHandle.db);
  registerSettingsChangeLog(app, dbHandle.db);
  // ST092: when a stored secret was set (owner + time only, never the value)
  registerSecretSetTracking(app, dbHandle.db);

  const metricsRegistry = createMetrics(app, runtime);

  await app.register(
    async (v1) => {
      registerSystemRoutes(v1, dbHandle.db, config, runtime, serveWeb ? { webDistDir: dist } : {});
      registerAuthRoutes(v1, dbHandle.db, {
        secureCookies: config.secureCookies,
        bootstrapToken: config.bootstrapToken,
        // Secret-gate production setup even when a reverse proxy connects over loopback.
        requireBootstrapToken: config.env === "production" || config.bootstrapToken !== null,
        assertSetupAvailable: async () => {
          if (await hasPendingBootstrapRestore(config))
            throw new AppError(ErrorCode.CONFLICT, "A restore is staged. Restart before creating an account", 409);
        },
        publicUrl: config.publicUrl,
        trustedProxies: config.trustedProxies,
        oidcConfigured: config.oidc !== null && config.oidc !== undefined,
        ...(runtime.secretBox ? { secretBox: runtime.secretBox } : {}),
      });
      registerOidcRoutes(v1, dbHandle.db, config, {
        ...(runtime.secretBox ? { secretBox: runtime.secretBox } : {}),
      });
      registerBootstrapRestoreRoutes(v1, dbHandle.db, config);
      registerAccountRoutes(v1, dbHandle.db, {
        ...(runtime.secretBox ? { secretBox: runtime.secretBox } : {}),
      });
      registerJobRoutes(v1, dbHandle.db, runtime, { sseKeepaliveMs });
      registerLibraryResourceRoutes(v1, dbHandle.db);
      registerStorageRoutes(
        v1,
        async (req) => {
          // the adult library root is listed only inside the adult privacy scope
          const adult = (await privacyScope(req, dbHandle.db)).adult;
          const roots = runtime.workbench
            .roots()
            .filter((root) => adult || !isAdultRootId(root.id));
          return storageBudget({ db: dbHandle.db, roots });
        },
        async (device, tier) => {
          if (!(await runtime.authorizeDatabaseMutation(dbHandle.db, "storage.tiers")))
            throw new AppError(
              ErrorCode.EFFECT_DENIED,
              applicationMessage("apiMessage.storage_settings_are_disabled_in_4c797b3095"),
              503
            );
          const budget = await storageBudget({ db: dbHandle.db, roots: runtime.workbench.roots() });
          if (!budget.pools.some((pool) => pool.device === device))
            throw new AppError(
              ErrorCode.NOT_FOUND,
              applicationMessage("apiMessage.storage_pool_not_found_5fe4f70c1a"),
              404
            );
          await writeStorageTier(dbHandle.db, device, tier);
        },
        {
          read: () => readRecycleAutoPurge(dbHandle.db),
          write: async (value) => {
            // Settings write gate: a standing configuration change, refused under deny-all/Safe.
            const allowed = await runtime.authorizeDatabaseMutation(
              dbHandle.db,
              "storage.recycle-auto-purge"
            );
            if (!allowed)
              throw new AppError(
                ErrorCode.EFFECT_DENIED,
                applicationMessage("apiMessage.storage_settings_are_disabled_in_4c797b3095"),
                503
              );
            await writeRecycleAutoPurge(dbHandle.db, value);
          },
        }
      );
      registerIndexerRoutes(v1, dbHandle.db, runtime.indexerServices);
      registerDownloadClientRoutes(v1, dbHandle.db, runtime, new SafeHttpClient({ allowPrivateHosts: config.allowPrivateHosts, retries: 0, maxRedirects: 0 }), config.downloadRoots, config.allowPrivateHosts);
      registerDownloadAdoptionRoutes(v1, dbHandle.db);
      registerLibraryRoutes(v1, dbHandle.db, runtime);
      registerTitleRefreshRoutes(v1, dbHandle.db, runtime);
      registerVideoUpgradeHistoryRoutes(v1, dbHandle.db, config);
      registerVideoUpgradeProtectionRoutes(v1, dbHandle.db, runtime);
      registerVideoComparisonRoutes(v1, dbHandle.db, runtime);
      registerVideoLanguageEvidenceRoutes(v1, dbHandle.db);
      registerVideoTitleAliasesRoutes(v1, dbHandle.db, runtime);
      registerArtworkRoutes(v1, dbHandle.db, runtime.workbench.roots(), runtime.events.live);
      registerArtworkSelectionRoutes(v1, dbHandle.db, runtime);
      registerTokenRoutes(v1, dbHandle.db);
      registerAccountPreferenceRoutes(v1, dbHandle.db, runtime);
      registerResourceNoticeRoutes(v1, dbHandle.db);
      registerRemovedTitleRoutes(v1, dbHandle.db);
      registerPeopleRoutes(v1, dbHandle.db);
      registerPrivacyOverviewRoutes(v1, dbHandle.db, runtime);
      registerManualReleaseFileRoutes(v1, dbHandle.db, runtime);
      registerIntegrationRoutes(v1, dbHandle.db, runtime, config);
      registerPlexMusicAccountRoutes(v1, dbHandle.db, runtime);
      registerObserveIntentRoutes(v1, dbHandle.db, runtime);
      registerHomeAssistantMqttRoutes(v1, dbHandle.db, runtime);
      registerDomainProfileStartpointRoutes(v1, dbHandle.db);
      registerComicArchiveProfileRoutes(v1, dbHandle.db, runtime);
      registerTraktRoutes(v1, dbHandle.db, runtime);
      registerTraktWatchlistRoutes(v1, dbHandle.db, runtime);
      registerMediaServerCollectionRoutes(v1, dbHandle.db, runtime);
      registerTelegramDownloadActionRoutes(v1, dbHandle.db, runtime);
      registerImportRevertRoutes(v1, dbHandle.db, runtime);
      registerNotificationRuleRoutes(v1, dbHandle.db, runtime);
      registerPermissionRequestRoutes(v1, dbHandle.db, runtime);
      registerWebPushRoutes(v1, runtime);
      registerPushJobRetryRoutes(v1, dbHandle.db, runtime);
      registerOnboardingMountRoutes(v1, dbHandle.db, { roots: () => runtime.workbench.roots() });
      registerCompletionWebhookRoutes(v1, dbHandle.db, runtime);
      registerUpdateRoutes(v1, dbHandle.db, runtime, config);
      registerMigrationRoutes(v1, dbHandle.db, runtime, config);
      registerMigrationTakeoverRoutes(v1, dbHandle.db, config, runtime);
      registerShadowComparisonRoutes(v1, dbHandle.db, runtime, config);
      registerOpsRoutes(v1, dbHandle.db, config, runtime.secretBox, runtime);
      registerStudioRoutes(v1, dbHandle.db, runtime);
      registerIntegrityDuplicatePlanRoutes(v1, dbHandle.db, runtime);
      registerIntegrityDuplicateAssessmentRoutes(v1, dbHandle.db, runtime);
      registerIntegrityRepairRoutes(v1, dbHandle.db, runtime);
      registerRepresentationRoutes(v1, dbHandle.db, runtime);
      registerRepresentationUnitRoutes(v1, dbHandle.db, runtime);
      registerRepresentationStateRoutes(v1, dbHandle.db, runtime);
      registerMetadataRoutes(v1, dbHandle.db, runtime);
      registerLibraryTagsRoutes(v1, dbHandle.db);
      registerSeriesOptionsRoutes(v1, dbHandle.db);
      registerRenamePreviewRoutes(v1, dbHandle.db, runtime);
      registerSeriesFileAssignmentRoutes(v1, dbHandle.db, runtime);
      registerMovieFileAssignmentRoutes(v1, dbHandle.db, runtime);
      registerMonitoringRoutes(v1, dbHandle.db, runtime);
      registerComicsRoutes(v1, dbHandle.db, runtime);
      registerGamesRoutes(v1, dbHandle.db, runtime);
      registerGameDumpRoutes(v1, dbHandle.db, runtime);
      registerPodcastRoutes(v1, dbHandle.db, runtime, config);
      registerPeriodicalRoutes(v1, dbHandle.db, runtime, config);
      registerCourseRoutes(v1, dbHandle.db, runtime);
      registerNewsletterReaderRoutes(v1, dbHandle.db, runtime, config);
      registerReadingProgressRoutes(v1, dbHandle.db, runtime);
      registerDigitalReleaseReminderRoutes(v1, dbHandle.db, runtime);
      registerMusicPlayCountRoutes(v1, dbHandle.db, runtime);
      registerCreatorFollowRoutes(v1, dbHandle.db, runtime);
      registerMusicListeningGapRoutes(v1, dbHandle.db, runtime);
      registerIndexerFaviconRoutes(v1, dbHandle.db, runtime);
      registerDownloadMoveCompletedRoutes(v1, dbHandle.db, runtime);
      registerComicIssueCreatorRoutes(v1, dbHandle.db, runtime);
      registerMusicPlaylistRoutes(v1, dbHandle.db, runtime);
      // One gated plugin: every /adult route answers 404 outside the adult privacy scope.
      await v1.register((scope) => registerAdultRoutes(scope, dbHandle.db, runtime), {
        prefix: "/adult",
      });
      registerAssistantRoutes(v1, dbHandle.db, runtime);
      registerAcquisitionOptInRoutes(v1, dbHandle.db, runtime);
      registerCreatorRoutes(v1, dbHandle.db, runtime);
      registerMusicRoutes(v1, dbHandle.db, runtime);
      registerMusicDeduplicationRoutes(v1, dbHandle.db, runtime);
      registerAudiobookRoutes(v1, dbHandle.db, runtime);
      registerBookRoutes(v1, dbHandle.db, runtime);
      registerDomainImportRecoveryRoutes(v1, dbHandle.db, runtime);
      registerRecoveryRoutes(v1, dbHandle.db, runtime);
      registerAutomationRoutes(v1, dbHandle.db, runtime);
      registerVideoRecoveryRoutes(v1, dbHandle.db, runtime, config.database.driver);
      registerTorrentControlRoutes(v1, dbHandle.db, runtime);
      registerImportListRoutes(v1, dbHandle.db, runtime);
      registerExclusionRoutes(v1, dbHandle.db, runtime);
      registerBlocklistRoutes(v1, dbHandle.db, runtime);
      registerEpisodeReplacementRoutes(v1, dbHandle.db, runtime);
      registerLibraryMassEditRoutes(v1, dbHandle.db, runtime);
      registerRecentFormatTestRoutes(v1, dbHandle.db);
      registerPackCoverageRoutes(v1, dbHandle.db);
      registerAcquisitionHoldRoutes(v1, dbHandle.db, runtime);
      registerFormatScoreMatrixRoutes(v1, dbHandle.db, runtime);
      registerCollectionCatalogueRoutes(v1, dbHandle.db, runtime);
      registerCollectionRoutes(v1, dbHandle.db, runtime);
      registerPolicyRoutes(v1, dbHandle.db);
      registerDesiredStateRoutes(v1, dbHandle.db);
      registerOwnershipRoutes(v1, dbHandle.db, runtime);
      registerTorrentRetirementRoutes(v1, dbHandle.db, runtime);
      registerWorkbenchRoutes(v1, dbHandle.db, runtime, config.database.driver);
      registerResourceRoutes(v1, dbHandle.db, runtime);
      registerWantedRoutes(v1, dbHandle.db);
      registerMovieSearchWindowRoutes(v1, dbHandle.db, runtime);
      registerPosterPreferenceRoutes(v1, dbHandle.db, runtime);
      registerActivityPathBrowserRoutes(v1, dbHandle.db, runtime);
      registerVideoUpgradeBudgetRoutes(v1, dbHandle.db, runtime);
      registerBookEditionFactsRoutes(v1, dbHandle.db, runtime);
      registerMusicTagComparisonRoutes(v1, dbHandle.db, runtime);
      registerClientSpeedModeRoutes(v1, dbHandle.db, runtime);
      registerLetterboxdDiaryRoutes(v1, dbHandle.db, runtime);
      registerConfigRestorePointRoutes(v1, dbHandle.db, runtime);
      registerAudiobookChapterTitleRoutes(v1, dbHandle.db, runtime);
      registerAudioPreviewRoutes(v1, dbHandle.db, runtime);
      registerAudiobookAudibleMetadataRoutes(v1, dbHandle.db, runtime);
      registerWatchedDownsizeRoutes(v1, dbHandle.db, runtime, {
        requestRetention: (proof, context) => runtime.commands.requestRepresentationRetention({
          profileId: proof.profileId, fileAssetId: proof.sourceFileAssetId, createdBy: context.actorId,
          watchedDownsize: proof, authorize: context.authorize,
        }, context.correlationId),
      });
      registerSeriesEpisodeOrderRoutes(v1, dbHandle.db, runtime, runtime.seriesEpisodeOrders);
      registerInsightRoutes(v1, dbHandle.db, runtime);
      registerSystemDiagnosticsRoutes(v1, dbHandle.db, runtime, { dataDir: config.dataDir });
      registerReleasePushRoutes(app, v1, dbHandle.db, runtime, config);
      registerOperationsRoutes(v1, dbHandle.db, runtime);
      registerRecycleBinRoutes(v1, dbHandle.db, runtime);
      registerSettingsHistoryRoutes(v1, dbHandle.db);
      registerHealthUxRoutes(v1, dbHandle.db, () => runtime.workbench.roots());
      registerConfigDraftRoutes(v1, dbHandle.db);
      registerActivityRoutes(v1, dbHandle.db, runtime);
      registerExtensionRoutes(v1, runtime, dbHandle.db);
      registerSystemLogRoutes(v1, dbHandle.db, logRing, () => runtime.workbench.roots());
      v1.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());
      v1.get("/system/metrics", { schema: { hide: true } }, async (req, reply) => {
        // D5: process/route/job telemetry is operator configuration, not a user surface.
        requireAdmin(req);
        reply.type(metricsRegistry.contentType);
        return metricsRegistry.metrics();
      });
    },
    { prefix: API_V1 }
  );

  registerCalendarFeed(app, dbHandle.db);
  registerActionWebhooks(app, dbHandle.db, runtime);
  registerCompatGateway(app, dbHandle.db, runtime, { libraryRoots: runtime.libraryRoots });
  registerLidarrCompat(app, dbHandle.db, { musicRoot: runtime.musicLibraryRoot });
  registerWebhookIngestion(app, dbHandle.db, runtime);
  registerWebSubCallback(app, dbHandle.db, runtime);

  app.get("/metrics", { schema: { hide: true } }, async (req, reply) => {
    const auth = req.headers.authorization ?? "";
    const raw = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
    const token = await validateToken(dbHandle.db, raw, "metrics", req.ip);
    if (!token) {
      reply.code(401);
      return { error: "metrics scope token required (Authorization: Bearer <token>)" };
    }
    reply.type(metricsRegistry.contentType);
    return metricsRegistry.metrics();
  });

  if (serveWeb) {
    await app.register(fastifyStatic, webStaticOptions(dist));
    // SN052: Mediarr as a browser search engine; the description only names this server.
    registerOpenSearchRoute(app);
  }

  return app;
}

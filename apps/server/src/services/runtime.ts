import { storeFileReconciliation } from "./storeFileReconciliation.js";
import { refreshImportFloor, withImportFloor } from "./importFloor.js";
import { createMediaCollectionsNativeFactory } from "./mediaCollectionsNative.js";
import { createMediaServerCollectionService, runMediaServerCollectionPublish, runMediaServerCollectionSweep, type MediaServerCollectionService } from "./mediaServerCollections.js";
import { TelegramDownloadActions } from "./telegramDownloadActions.js";
import { createTraktWatchlistAccess } from "./traktWatchlistAccess.js";
import { createTraktWatchlistService, runTraktWatchlistSweep, runTraktWatchlistImport, runTraktWatchlistPublish, currentTraktWatchlistWitness, type TraktWatchlistEnqueue } from "./traktWatchlist.js";
import { createHomeAssistantMqtt, type HomeAssistantMqttApi } from "./homeAssistantMqtt.js";
import { containPublicVideoSource,registerExistingVideoFile,videoReviewRevision } from "./videoExistingRegistration.js";
import { runSeriesFolderImport } from "./seriesImport.js";
import { renameRequiresMessage, renameRemainsMessage, effectAdmissionMessage } from "./runtimePresentation.js";
import { successDescriptor } from "@mediarr/contracts/success-messages";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createRuntimeHuntCallbacks } from "./huntRuntimeHandlers.js";
import { runComicArtworkSweep } from "./comicArtworkSweep.js";
import { createMonitorAcquisitionDispatcher } from "./monitorDomainHandlers.js";
import { CreatorFollowService } from "./creatorFollow.js";
import { runMusicPlayCountRefresh } from "./musicPlayCounts.js";
import type { MusicListeningGapReads } from "./musicListeningGaps.js";
import { resolveBuildInfo } from "./build-info.js";
import { z } from "zod";
import { createMusicCatalogService } from "./musicCatalog.js";
import { adoptFollowedReleases, sweepFollowedArtists } from "./musicFollow.js";
import { executeMusicMetadataRefresh } from "./musicMetadataRefresh.js";
import { executeVerifiedMusicAdd, readCommittedVerifiedMusicAdd } from "./musicVerifiedAdd.js";
import { executeMusicAudioAnalysis } from "./musicTrackFiles.js";
import { runAudiobookAudioAnalysis } from "./audiobookAudioAnalysis.js";
import type { SeriesEpisodeOrderProvider } from "./seriesEpisodeOrder.js";
import { downloadFailureText } from "./downloadFailureText.js";
import { recoverSupersededDownloadFailures } from "./supersededDownloadFailures.js";
import { deliverToNotificationTarget, notificationScriptsDir } from "./notificationTargetDelivery.js";
import { loadSeriesSyncStructure } from "./seriesSyncIdentity.js";
import { ClientSpeedModes } from "./clientSpeedMode.js";
import { DownloadMoveCompletedService } from "./downloadMoveCompleted.js";
import { ComicIssueCreators } from "./comicIssueCreators.js";
import { adoptComicSeriesFromCvinfo, comicLibraryWritable, ensureComicsHuntCampaign, syncComicSeriesMonitorSources } from "./comicAdoption.js";
import { comicCreatorIndexPayload, comicCreatorRootsRevision, executeComicCreatorIndex } from "./comicCreatorIndexJob.js";
import { createMusicPlaylistNativeFactory } from "./musicPlaylistNative.js";
import { createMusicPlaylistService, runMusicPlaylistPublish, runMusicPlaylistPolicySweep, runMusicPlaylistObservations, type MusicPlaylistService } from "./musicPlaylists.js";
import { bindTmdbEpisodeOrderIdentity, EpisodeOrderNeedsReviewError } from "@mediarr/domain";
import { executeMusicTitleCopy } from "./musicTitleCopyExecution.js";
import { executeMusicTitleCopyRetirement } from "./musicTitleCopyRetirement.js";
import { executeBookImportRecovery } from "./bookImportRecovery.js";
import {
  captureAudiobookAcquisitionTarget,
  readAudiobookDesiredAcquisitionScope,
} from "./audiobookAcquisitionTarget.js";
import { completeAudiobookStaging, recoverAudiobookStaging } from "./audiobookStagingRecovery.js";
import {
  approveAudiobookImportRecoveryRoot,
  reviewAudiobookImportRecoveryRoot,
} from "./audiobookImportRecoveryRoot.js";
import { executeBookOrganization } from "./bookOrganization.js";
import { OrphanRemediationService } from "./orphanRemediation.js";
import { RenameOperationsService } from "./renameOperations.js";
import { SubtitleTranslationService } from "./subtitleTranslation.js";
import { WebPushService, createWebPushHttpClient, pushActionsFor, pushImagePath, titleFirstPushTitle } from "./webPush.js";
import { notificationLinkBase } from "./notificationPublicUrl.js";
import { fillLibretroBoxart } from "./libretroBoxart.js";
import { reportTraktCollection, syncTraktWatched, traktRelinkRequired } from "./trakt.js";
import { posterUrlsForRefs } from "../routes/artwork.js";
import { resourceLabels } from "../routes/blocklist.js";
import { nextMediaAnalysisBatch, recordMediaAnalysisFailure } from "./mediaAnalysisSweep.js";
import { analyzeCurrentMediaAsset } from "./mediaAnalysisEvidence.js";
import { analyzeBookDocumentFile } from "./bookFileFacts.js";
import { DownloadProgressThrottle } from "./downloadProgressEvents.js";
import {
  settleAudiobookRepresentationWishes,
} from "./audiobookRepresentationWishes.js";
import { DownloadAdoptionBatchService } from "./downloadAdoptionBatch.js";
import {
  loadDedupScan,
  loadMusicAsset,
  scanMusicDuplicates,
  verifyMusicPath,
  assertMusicDuplicateAccess,
  integrityDuplicateChild,
} from "./musicDeduplication.js";
import { recordDuplicatePrivacy } from "./integrityDuplicatePrivacy.js";
import { appendOrphanInventory, MAX_ORPHAN_FINDINGS, orphanInventoryKey, readOrphanInventory } from "./orphanInventory.js";
import {
  containPath,
  MusicDedupExecutor,
  sweepInterruptedImports,
  domainImportDigest, domainImportRecord, domainImportString, DomainImportCompletionConflict,
  readDomainImport, assertDomainImportAuthority, type DomainImportAuthority, type DomainImportIntent,
  type MusicDedupPlan,
  type MusicDedupOptions,
} from "@mediarr/storage";
import {
  EXISTING_SCAN_CURSOR_INVALID,
  existingDomains,
  scanExistingLibrary,
  type ExistingLibraryReport,
} from "./existing-library.js";
import { discoveryCursorKey, registerDiscoveryCursorSecretBox } from "./discoveryCursorKey.js";
import { queueCompletionWebhooks, deliverCompletionWebhook } from "./completionWebhook.js";
import { DIRECT_PROVIDER, DirectMediaExtractor } from "./directMediaExtractor.js";
import { placeCreatorArtwork } from "./creatorArtwork.js";
import { syncClientOwnership } from "./clientOwnershipSync.js";
import { TorrentRetirementService } from "./torrentRetirement.js";
import { sweepCreatorUpgrades, sweepPodcastUpgrades } from "./sourceUpgrades.js";
import { refreshSceneMappings } from "./sceneMappings.js";
import { sweepWebSub } from "./websub.js";
import { sweepCreatorRetention } from "./creatorRetention.js";
import {
  readTranscriptionSettings,
  transcribeAudio,
  transcribePodcastEpisode,
} from "./transcription.js";
import { isExtensionEnabled } from "./extensionToggles.js";
import { effectiveAudioLanguages } from "./fileLanguageOverride.js";
import { collectSecondaries, enqueueEligibleSecondaries, requestSecondary, type TdarrSecondaryDeps } from "./tdarrSecondary.js";
import {
  BUILT_IN_POST_PROCESSORS,
  discoverPluginFiles,
  planExternalPostImport,
  planPostImport,
  type AcquisitionSource,
} from "@mediarr/extensions";
import { syncAnimeIdMappings } from "./animeIdMappings.js";
import { YtDlpUpdateService } from "./ytdlpUpdate.js";
import { scanExistingGames } from "./existing-games.js";
import { mergeDiscFolderEditions, reportHeldDiscFolders } from "./musicDiscFolders.js";
import { MigrationExecution } from "./migrationExecution.js";
import { verifyCaptainPilotGrab } from "./captainPilotTransfer.js";
import { createHash, randomUUID } from "node:crypto";
import { integrityInventory } from "./integrityInventory.js";
import { scanIntegrityRoots } from "./libraryScan.js";
import { refreshRenumberedDevices } from "./fileDeviceRefresh.js";
import { libraryDeviceDrifted } from "./deviceDriftCheck.js";
import { postImportHandoffPaths } from "./representationLifecycle.js";
import { resolveSubtitleSearchContext } from "./subtitleSearchContext.js";
import {
  SUBTITLE_IMPORT_ANALYSIS_RETRY_MS,
  SUBTITLE_IMPORT_ANALYSIS_WAIT_MS,
  SUBTITLE_IMPORT_SEARCH_DELAY_MS,
  SUBTITLE_IMPORT_SEARCH_MAX_FILES,
  SUBTITLE_RECENT_EVALUATION_MS,
  SUBTITLE_SWEEP_BATCH,
  importedVideoFileAssetIds,
  readSubtitleWanted,
  recordSubtitleEvaluation,
  selectSubtitleSweepBatch,
  type SubtitleSearchTrigger,
} from "./subtitleSearchState.js";
import {
  dispatchDirectPostImport,
  dispatchPostImport,
  presentImportedPaths,
  recoveredPostImportPaths,
} from "./postImportDispatch.js";
import { completedTorrentOf } from "./crossSeed.js";
import { applyImportedCategory } from "./importedCategory.js";
import { runSeedHandoff } from "./seedHandoff.js";
import { recordPodcastFeedState } from "./podcastFeedState.js";
import { materializeListSource } from "./listMaterialization.js";
import { createListBookAuthorResolver } from "./listBookAuthors.js";
import { refreshMediaCollection } from "./collectionRefresh.js";
import { continueMusicImport } from "./musicImportContinuation.js";
import { executeMusicRenditionAcquisition } from "./musicRenditionAcquisition.js";
import { executeMusicRenditionDesiredAcquisition } from "./musicRenditionDesiredAcquisition.js";
import {
  lockBookIsbnWrite,
  BookIsbnWriteError,
  nowIso,
  readSubtitleDomainDefaults,
  selectFirstLanguageProfile,
  sql,
  type Db,
} from "@mediarr/database";
import {
  EventLog,
  JobEngine,
  Outbox,
  PrivateCorrelationIndex,
  registerPrivacyCorrelation,
  type PrivacyClassifier,
  Scheduler,
  defaultScheduledTimeoutMs,
  ResourceGovernor,
  type ResourcePolicy,
  type JobHandler,
  type JobContext,
  type HandlerOptions,
  JobDeferredError,
  EngineStoppingError,
} from "@mediarr/jobs";
import { DenialAggregator } from "./denialAggregator.js";
import { reconcileCompletedGrabImports } from "./importReconciler.js";
import { recoverDomainImportCompletions } from "./domainImportRecovery.js";
import { domainImportRecoveryJob, readDomainImportRecoveryState } from "./domainImportReview.js";
import { EffectBroker } from "../effects/broker.js";
import { type EffectCapability } from "@mediarr/effects";
import { ExtensionRegistry } from "@mediarr/extensions";
import { GuardedRecycleBin } from "../effects/guardedRecycle.js";
import { openColumn } from "./secret-fields.js";
import { effectForJob, admissionTierForJob } from "../effects/jobEffects.js";
import {
  AppError,
  ErrorCode,
  storedSeriesMonitorModeSchema,
  type StoredSeriesMonitorMode,
} from "@mediarr/contracts";
import { monitoredUnderMode, seasonMonitoredUnderMode } from "./seriesMonitoringReapply.js";
import { unmonitorDeletedAfterMissing } from "./unmonitorDeleted.js";
import { HttpRequestError, SafeHttpClient, sanitizeForEgress, type HttpRequester } from "@mediarr/networking";
import {
  readDonorFiles,
  reconcileDonorFiles,
  type ReconcileFinding,
  type PathMapping as DonorPathMapping,
  type PlanItem,
} from "@mediarr/migration";
import { observeDownloadClients } from "./downloadObservation.js";
import {
  AdapterRegistry,
  BlackholeAdapter,
  ClientRouter,
  DelugeAdapter,
  DownloadPoller,
  reachableDownloadQueueDepth,
  NzbgetAdapter,
  RtorrentAdapter,
  QBittorrentAdapter,
  Aria2Adapter,
  RealDebridAdapter,
  GetComicsAdapter,
  FloodAdapter,
  SabnzbdAdapter,
  TransmissionAdapter,
  toClientConfig,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { indexersForDomain, type IndexerClient } from "@mediarr/indexers";
import type {
  PlaceResult as SubtitlePlaceResult,
  ScoredCandidate as ScoredSubtitleCandidate,
  SearchReport as SubtitleSearchReport,
  SubtitleProviderAdapter,
  SubtitleRequirement,
} from "@mediarr/subtitles";
import { ProviderHealthRegistry } from "@mediarr/subtitles";
import {
  buildSubtitleProvider,
  SubtitleProviderHttp,
  testSubtitleProvider,
  type SubtitleProviderTestResult,
} from "./subtitleProviderAccess.js";
import { SecretBox, type AppConfig } from "@mediarr/config";
import { HuntEngine } from "@mediarr/release-engine";
import {
  PolicyRepository,
  MovieRepository,
  SeriesRepository,
  MusicRepository,
  withMusicEditionWrite,
  IdentityRepository,
  AcquisitionExclusionRepository,
  MediaCollectionConflictError,
  MediaCollectionRepository,
  fillMissingLibraryYear,
} from "@mediarr/domain";
import { CommandService, type RepresentationRetentionJobInput } from "./commands.js";
import { sweepDigitalReleaseReminders } from "./digitalReleaseReminders.js";
import { NavidromePlayCountClient, LastFmListeningClient, type MusicPlayCountRead } from "@mediarr/integrations";
import { SecretsKeyService, type SecretsKeyStatus } from "./secretsKey.js";
import { SoulseekService } from "./soulseek.js";
import {
  RuntimeModeService,
  AttentionInbox,
  HealthCoach,
  ChangePlanner,
  MutationGuard,
} from "./operations.js";
import {
  CandidateAnalyzer,
  buildPlan,
  type ImportCandidate,
  type WorkbenchRepairCandidate,
  type WorkbenchRepairMode,
  type WorkbenchRepairBatchResult,
  type WorkbenchRepairApplyOptions,
  type WorkbenchMapping,
  type WorkbenchPlan,
  WorkbenchPlanStore,
  WorkbenchPlanExecutor,
  WorkbenchRepairService,
  UnpackReconciliationService,
  discover as workbenchDiscover,
  WorkbenchPathError,
  type DiscoveryPage,
  type PlanItemInput,
  type PlanExecuteResult,
  type RegisteredRoot,
  containWritablePath,
  type StoredPlan,
  type UnpackReconciliation,
  isWithin,
  policyFor,
  unregisteredMediaDomainForRoot,
} from "@mediarr/workbench";
import {
  TombstoneService,
  AniListProvider,
  MusicBrainzProvider,
  OpenLibraryProvider,
  GoogleBooksProvider,
  MetronProvider,
  TmdbProvider,
  ComicVineProvider,
  TvdbProvider,
  MetadataOrchestrator,
  ProviderCredentialStore,
  makeResilient,
  ProviderGovernor,
  PROVIDER_DESCRIPTORS,
  providerCacheTtlMs,
  METADATA_REFRESH_CHAINS,
  MetadataNoMatchError,
  ProviderIdentityConflictError,
  type MetadataProvider,
} from "@mediarr/metadata";
import { MonitorEngine, type MonitorProvider } from "@mediarr/monitoring";
import {
  ComicMetadataService,
  ComicSeriesMonitorProvider,
  ComicVineIssueSource,
  recoverComicImport, readComicImportAcquisitionWitness,
} from "@mediarr/comics";
import {
  PodcastMonitorProvider,
  PodcastRepository,
  PodcastEpisodeImport,
  applyPodcastRetention,
} from "@mediarr/podcasts";
import {
  PeriodicalIssueImport,
  PeriodicalMonitorProvider,
  PeriodicalRepository,
  periodicalRetentionCandidates,
} from "@mediarr/periodicals";
import {
  CreatorDiscoveryProvider,
  YtDlpExtractor,
  resolvingRunner,
  CreatorRepository,
  CreatorAcquisition,
  CREATOR_REPRESENTATIONS,
  creatorDownloadAssets,
  readCreatorSourceExtras,
  type CreatorSourceExtras,
  type CreatorRepresentation,
  type ExtractorProvider as CreatorExtractorProvider,
} from "@mediarr/creator";
import {
  AudiobookImport,
  fulfillAudiobookImport,
  requireAudiobookMetadata,
  listAudiobookImportFulfillments,
  type AuthorizeAudiobookMetadata,
  AudiobookTransform,
  spawnFfmpeg,
  type AudioProbeRunner,
  type FfmpegRunner,
} from "@mediarr/audiobooks";
import { AudiobookshelfPublisher, ReadingProgressClient, type AbsMediaType, type AbsAudibleMetadata, type ReaderAccount, type ReaderItem } from "@mediarr/integrations";
import { AcquisitionOrchestrator, isStorageProblem, ReleasePushService, RecoveryService } from "@mediarr/acquisition";
import { BookImporter, BookMonitoringService, readBookImportTemplates, assertBookImportTemplates,
  readBookSeriesNamingContext, applyBookSeriesNamingContext, assertBookSeriesNamingContext, bookSeriesNamingRevision,
  bookImportNamingRevision, bookImportPath, identifyBook, matchBook, BookImportNamingError,
  type BookImportTemplates, type BookFormat } from "@mediarr/books";
import { bookNamingTemplateSchema } from "./bookNamingConfiguration.js";
import {
  CsvListAdapter,
  ListSyncEngine,
  LetterboxdWatchlistAdapter,
  TraktListAdapter,
  UrlListAdapter,
  LIST_SOURCE_DESCRIPTORS,
} from "@mediarr/metadata";
import {
  DigestBuilder,
  NotificationRouter,
  type DeliveryHealth,
  normalizeEvent,
  renderDigest,
  resourceLink,
  resourcePath,
} from "@mediarr/notifications";
import {
  analyzeFile,
  captureDurableMediaIntegrityEvidence,
  isDurableMediaIntegrityEvidence,
  isMediaIntegrityEvidenceFresh,
  canReuseMediaIntegrityEvidence,
  mediaIntegritySourceSnapshot,
  cleanupPreparedImport,
  OwnershipGraph,
  DeletionExecutor,
  prepareImportOutput,
  RecycleBin,
  statIdentity,
  Quarantine,
  scanPayload,
  SystemArchiveTool,
  UnpackOperationJournal,
  RemotePathMapper,
  type FfprobeRunner,
  type TorrentInfo,
  type Recycler,
} from "@mediarr/storage";
import { NAMING_COLON_KEYS, NAMING_MULTI_EPISODE_KEY, NamingEngine, namingOptionsFromSettings } from "@mediarr/naming";
import { createBackup, ensureBackupSpace, pruneBackups, pruneSourceSyncBackups } from "./backup.js";
import { beginMigrationConfigRestorePoint } from "./configRestorePoints.js";
import { storeProwlarrComparison, syncSourceLinks } from "./sourceLinks.js";
import { fetchAvailableRelease, readAutoCheck } from "./updates.js";
import { timedScan } from "./mediaServerScans.js";
import { handOverToRomm, recordRommHandoff } from "./rommHandoff.js";
import { alignBackupSchedule, readBackupPolicy } from "./backupPolicy.js";
import { automaticRestoreDrill } from "./automaticRestoreDrill.js";
import { uploadAfterBackup } from "./offsiteBackup.js";
import { resolveOffsiteBackupSettings } from "./offsiteBackupSettings.js";
import { runWorkbenchScan } from "./workbenchScan.js";
import { observeWeeklyCleanup } from "./weeklyCleanupReport.js";
import { periodicalArchiveRetentionProof, periodicalRetentionArchivePayloadSchema, queuePeriodicalRetentionArchives } from "./periodicalArchive.js";
import { assertCurrentPeriodicalRecycle } from "./periodicalRetentionCurrent.js";
import { DownloadClientVpn, observeDownloadClientVpns } from "./downloadClientVpn.js";
import { findStaleFileRecords } from "./staleFileRecords.js";
import { IntegrityRepairExecutor } from "./integrityRepairExecutor.js";
import { staleFileRecordRepair } from "./staleFileRecordRepair.js";
import { audiobookCorruptionRepair } from "./audiobookCorruptionRepair.js";
import { podcastCorruptionRepair } from "./podcastCorruptionRepair.js";
import { musicCorruptionRepair } from "./musicCorruptionRepair.js";
import { registerIntegrityRepairClasses } from "./integrityRepairClasses.js";
import { importPathMappings } from "./clientPathValidation.js";
import { pruneRetention } from "./retention.js";
import { readRecycleAutoPurge } from "./recycleAutoPurge.js";
import { recordStorageSamples } from "./storageSamples.js";
import { retestPausedIndexers } from "./indexerRetest.js";
import { reenableExpiredIndexers } from "./indexerReenable.js";
import { createSeriesSearchService } from "./seriesSearch.js";
import { seriesSearchTargetStillWanted } from "./huntTargets.js";
import path from "node:path";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import {
  compactNotificationMessage,
  notificationMessageFormat,
  MediaServerClient,
  TdarrClient,
  CrossSeedClient,
  RommClient,
  type NotificationMessage,
} from "@mediarr/integrations";
import { recordMediaServerPlayStates, toServerPath, type MediaServerPathMapping } from "./mediaServerDrift.js";
import { notificationGroupFor } from "./notificationGroups.js";
import { runSeriesTrialFollow } from "./seriesTrialFollow.js";
import { releaseHeldGrabs } from "./heldGrabs.js";
import { seriesRefreshDue } from "./seriesEnded.js";
import { tesseractOcr } from "./subtitleOcr.js";
import {
  StashDbClient,
  StashDbMonitorProvider,
} from "@mediarr/adult";
import {
  ADULT_INTEGRITY_REPORT_KEY,
  ADULT_ROOT_ID,
  adultEnabled,
  adultFileAssetIds,
  hideAdultFile,
  isPrivateCorrelation,
} from "./adultScope.js";
import { deleteExpiredSessions } from "./sessions.js";
import { ensureDefaultPolicies, loadDefaultPolicy, loadPolicyById } from "./policy.js";
import { createMusicAlbumAcquisitionPorts } from "./musicAlbumAcquisition.js";
import { acquireMusicAlbumStep, sweepMusicWanted } from "./musicWantedSweep.js";
import { admitRelaxedSearch, finishRelaxedSearch } from "./qualityRelaxation.js";
import {
  pauseStalledClientJob,
  queueRehuntOnce,
  redownloadFailedApplies,
  REDOWNLOAD_FAILURE_REASON,
  replaceStalledDownload,
  stallAutoReplaceEnabled,
} from "./stalledDownloadReplace.js";
import { rehuntDispatchFor } from "./rehuntDispatch.js";
import { ensureLibraryHuntCampaigns } from "./libraryHuntCampaigns.js";
import { applyNewItemRules, newItemRulesMayApply } from "./newItemRules.js";
import { resumeAcquisitionDelays } from "./acquisition-delays.js";
import { applyListRemovals } from "./listRemovals.js";
import { ensureDefaultRepresentations } from "./representations.js";
import { createIndexerServices, type IndexerServices } from "../routes/indexers.js";
import { buildIntegrationClient } from "../routes/integrations.js";
import { openSettings } from "./secret-fields.js";
import { deliverReaderLibraryRefresh, postImportIntegrations, READER_LIBRARY_REFRESH_TOPIC } from "./readerLibraryRefresh.js";
import { applyBandwidthSchedules } from "./bandwidthSchedule.js";
import {
  recordRemoteStreamApplied,
  remoteStreamOverride,
  runRemoteStreamCheck,
} from "./remoteStreamThrottle.js";
import { sweepPendingVods } from "./creatorLiveSweep.js";
import { unraidPressureProbe } from "./unraidPressure.js";
import {
  registerCoreExtensionCatalog,
  registerDownloadExtension,
  registerMetadataExtension,
} from "./extensions.js";

/** A2: job types whose suppressed execution is re-queued later instead of recorded as succeeded. */
const DEFER_WHEN_SUPPRESSED = new Set(["import.grab"]);
const SUPPRESSED_DEFER_MS = 15 * 60_000;
/** An import the storage refuses (rights, space, a lost disk) is tried again this much later, until it works. */
const STORAGE_RETRY_MS = 30 * 60_000;
/** A2: max `download.outcome_failed` diagnostics recorded per poll run. */
const OUTCOME_FAILURE_EVENTS = 5;

/**
 * The Attention detail of a failed or held import, saying what Mediarr actually does next. A
 * recovery verdict is quoted only when something acts on it: once the import job has ended nothing
 * acts on "retry" or "wait", so the grab's real state is described instead.
 */
async function importFailureDetail(
  db: Db,
  grabId: string,
  result: { status: string; reason: string | null },
  decision: { action: string; why: string } | null,
  retriesExhausted: number | null
): Promise<string> {
  const reason = result.reason ?? result.status;
  if (retriesExhausted !== null)
    return `${reason}

Mediarr tried this import ${retriesExhausted} times and stopped. The grab is marked failed and this exact release is blocklisted for the item, so a later search picks a different release.`;
  if (!decision) return reason;
  if (decision.action !== "retry" && decision.action !== "wait")
    return `${reason}

Recovery: ${decision.action.toUpperCase()} — ${decision.why}`;
  const grab = await db.selectFrom("grabs").select("status").where("id", "=", grabId).executeTakeFirst();
  return grab?.status === "failed"
    ? `${reason}

Nothing retries this release: the grab is marked failed and the release is blocklisted for the item, so a later search picks a different one.`
    : `${reason}

Nothing retries this import automatically; it waits here for a decision.`;
}

/** A short, secret-free classifier for an error: its `code` or class name, never its message. */
function errorCode(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : error instanceof Error
        ? error.name
        : typeof error;
  return code.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64) || "unknown";
}

/** Monitoring modes for a newly added series (master TODO 083). */
export type SeriesMonitorMode = StoredSeriesMonitorMode;

export interface SubtitleSearchQuery {
  mediaTitle: string;
  season?: number;
  episode?: number;
  fileHash?: string;
}

export interface SubtitleRuntimeService {
  /** Provider search only: external reads and in-memory scoring, never file placement. */
  search(args: {
    requirement: SubtitleRequirement;
    mediaPath: string;
    query: SubtitleSearchQuery;
    /** ST072: when known, language equivalences follow this file's effective profile. */
    mediaFileAssetId?: string;
  }): Promise<SubtitleSearchReport>;
  /** The durable job handler calls this only after rebinding a candidate to a fresh search result. */
  downloadAndPlace(
    scored: ScoredSubtitleCandidate,
    mediaFileAssetId: string,
    mediaPath: string,
    requirement: SubtitleRequirement
  ): Promise<SubtitlePlaceResult>;
}

/** TODO 186 — provider cooldown/challenge status and the operator's probe test. */
export interface SubtitleProviderAccessService {
  status(key: string): ReturnType<ProviderHealthRegistry["snapshot"]>;
  /** forget cooldown/challenge state after the operator changed the provider's access */
  reset(key: string): void;
  test(key: string): Promise<SubtitleProviderTestResult>;
}

export interface Runtime {
  engine: JobEngine;
  /** custom notification scripts run only from this folder */
  notificationScriptsDir: string;
  scheduler: Scheduler;
  homeAssistantMqtt: HomeAssistantMqttApi;
  traktWatchlist: ReturnType<typeof createTraktWatchlistService>;
  telegramDownloadActions: TelegramDownloadActions;
  mediaServerCollections: MediaServerCollectionService;
  events: EventLog;
  /** adult-domain private correlations, for cheap live (SSE) filtering */
  privateCorrelations: PrivateCorrelationIndex;
  outbox: Outbox;
  clientRegistry: AdapterRegistry;
  /** versioned catalog of statically linked integration/extension contracts (M33) */
  extensions: ExtensionRegistry;
  /** every way media can be obtained (TODO 198) */
  acquisitionSources: readonly AcquisitionSource[];
  clientRouter: ClientRouter;
  orchestrator: AcquisitionOrchestrator;
  hunt: HuntEngine;
  seriesSearch: ReturnType<typeof createSeriesSearchService>;
  indexerServices: IndexerServices;
  recycleBin: Recycler;
  orphanRemediation: OrphanRemediationService;
  torrentRetirement: TorrentRetirementService;
  renameOperations: RenameOperationsService;
  libraryRoots: { movie: string; series: string };
  /** the music library root, reported as the Lidarr-compatible root folder */
  musicLibraryRoot: string;
  musicDeduplication: MusicDedupExecutor;
  /** metadata orchestrator (M24) — field-level provenance, merge, resilient providers */
  metadata: MetadataOrchestrator;
  seriesEpisodeOrders: SeriesEpisodeOrderProvider;
  seriesAliasCorrection: Pick<TmdbProvider, "seriesStructureByTvdb">;
  clientSpeedModes: ClientSpeedModes;
  downloadMoveCompleted: DownloadMoveCompletedService;
  comicIssueCreators: ComicIssueCreators;
  enqueueComicCreatorIndex(actorId: string, current: (transaction?: Db) => Promise<void>): Promise<{ jobId: string }>;
  /** MusicBrainz catalogue browsing (artist search, release groups, tracks) — paced by metadataGovernor */
  musicBrainz: MusicBrainzProvider;
  musicCatalog: ReturnType<typeof createMusicCatalogService>;
  /** TMDB catalogue browsing (movie/series search, series structure) — paced by metadataGovernor */
  tmdb: TmdbProvider;
  creatorFollow: CreatorFollowService;
  /** Open Library work search for the book/audiobook add flows; null when a test provider is injected */
  openLibrary: OpenLibraryProvider | null;
  audiobookAudibleMetadata(integrationId: string, asin: string, region: string, signal?: AbortSignal): Promise<AbsAudibleMetadata | null>;
  readerProgress(integrationId: string, remoteItemId: string, signal?: AbortSignal): Promise<{ account: ReaderAccount; item: ReaderItem } | null>;
  musicPlayCounts(integrationId: string, remoteItemId: string, signal?: AbortSignal): Promise<MusicPlayCountRead | null>;
  musicListeningGaps: MusicListeningGapReads;
  musicPlaylists: MusicPlaylistService;
  /** registers a metadata provider wrapped in the resilient contract (timeout/retry/breaker/cache) */
  registerMetadataProvider(provider: MetadataProvider): void;
  /** recurring-source monitor engine (M26) — one machinery for all recurring domains */
  monitor: MonitorEngine;
  /** registers a MonitorProvider (RSS/YouTube/artist feed...) for recurring monitoring */
  registerMonitorProvider(provider: MonitorProvider): void;
  /** creator/web-media extractor (yt-dlp by default) — used to probe an individual video on ingest */
  creatorExtractor: CreatorExtractorProvider;
  /** yt-dlp weekly verified update into appdata + the binary resolver (TODO 317) */
  ytdlpUpdates: YtDlpUpdateService;
  /** direct media-file URLs through the guarded HTTP client (TODO 97/307) */
  directMediaExtractor: DirectMediaExtractor;
  /** the ONE canonical hierarchical-policy service (M27) — every domain resolves through it */
  policy: PolicyRepository;
  /** the physical Torrent Data Ownership Graph (M29) — "who still needs these bytes?" */
  ownership: OwnershipGraph;
  /** the generic Manual Import & Repair Workbench (M30) — analyze / plan (dry-run) / journaled execute */
  workbench: {
    analyze(
      paths: string[],
      opts?: { repairReason?: string; domain?: string; signal?: AbortSignal; siblingCache?: Map<string, number> }
    ): Promise<ImportCandidate[]>;
    plan(mappings: WorkbenchMapping[]): WorkbenchPlan;
    /** M30: the registered roots the workbench may ever touch — never the whole host filesystem */
    roots(): RegisteredRoot[];
    discover(
      startPath: string,
      cursor: string | null,
      opts?: { limit?: number }
    ): Promise<DiscoveryPage>;
    /** M30: create a DURABLE reviewed plan; execution addresses it by id alone */
    createPlan(
      items: PlanItemInput[],
      ctx: {
        origin: string;
        originRef?: string | null;
        createdBy?: string | null;
        safeMode: boolean;
      }
    ): Promise<StoredPlan>;
    loadPlan(planId: string): Promise<StoredPlan | null>;
    listPlans(limit?: number): Promise<StoredPlan[]>;
    executePlan(
      planId: string,
      opts?: { safeMode?: boolean; jobId?: string | null }
    ): Promise<PlanExecuteResult>;
    reconciliation(): UnpackReconciliationService;
    listReconciliation(limit?: number): Promise<UnpackReconciliation[]>;
    repairCandidates(
      mode?: WorkbenchRepairMode,
      limit?: number
    ): Promise<WorkbenchRepairCandidate[]>;
    repairCandidatesForAssets(fileAssetIds: string[]): Promise<WorkbenchRepairCandidate[]>;
    applyRepairs(
      candidateIds: string[],
      opts?: WorkbenchRepairApplyOptions
    ): Promise<WorkbenchRepairBatchResult>;
  };
  /** TODO 340 — generic Library Integrity repair-plan executor (finding-class registry) */
  integrityRepairs: IntegrityRepairExecutor;
  /** the resource governor (M31) — job-engine admission + durable leases */
  governor: ResourceGovernor;
  /** the Release Push ingress service (M32) — external candidate → decision flow */
  releasePush: ReleasePushService;
  /** Notification Intelligence (§1) — normalization, routing, grouping and digests above the Outbox */
  notificationRouter: NotificationRouter;
  notificationDigests: DigestBuilder;
  /** Web Push (TODO 330): VAPID keys, per-user device subscriptions and encrypted delivery */
  webPush: WebPushService;
  /** Import Lists (§7) — the ONE list sync engine; adapters plug in by kind */
  listSync: ListSyncEngine;
  /** list kinds actually backed by an adapter — the UI offers only these */
  listSourceKinds(): string[];
  /** Subtitle provider search and journaled placement, with provider setup centralized in runtime. */
  subtitle: SubtitleRuntimeService;
  subtitleProviders: SubtitleProviderAccessService;
  /** Configured machine-translation endpoints and their durable health state. */
  subtitleTranslation: SubtitleTranslationService;
  /** Books (§3) — per-format wanted state; the unit of "wanted" is a FORMAT, not a book */
  bookMonitoring: BookMonitoringService;
  /** §28/§29 — download recovery strikes + quarantine review */
  recovery: RecoveryService;
  quarantine: Quarantine;
  /** the unified Operations Layer (M35) */
  mode: RuntimeModeService;
  attention: AttentionInbox;
  healthCoach: HealthCoach;
  changePlanner: ChangePlanner;
  /** the ONE capability broker — mints effect capabilities after guard authorization */
  effectBroker: EffectBroker;
  effectBrokerForDatabase: (transaction: Db) => EffectBroker;
  authorizeDatabaseMutation: (transaction: Db, op: string) => Promise<EffectCapability | null>;
  authorizeFilesystemMutation: (transaction: Db, op: string) => Promise<EffectCapability | null>;
  audiobookImports: {
    libraryRoot: string;
    authorizeMetadata: AuthorizeAudiobookMetadata;
    list(editionId: string): ReturnType<typeof listAudiobookImportFulfillments>;
    recover(
      planId: string,
      editionId: string,
      authorize?: AuthorizeAudiobookMetadata
    ): ReturnType<typeof fulfillAudiobookImport>;
  };
  /** the ONE central mutation boundary (R5) — every side-effecting path authorizes through it */
  mutationGuard: MutationGuard;
  migrationExecution: MigrationExecution;
  /** the ONE guarded application-command boundary (C1/B6) — compat + first-party mutations route here */
  commands: CommandService;
  /** encryption-key lifecycle (H-secret) — startup validation + controlled rotation; undefined w/o a key */
  secretsKey?: SecretsKeyService;
  /** Soulseek/slskd product runtime wiring (M-slskd) — search → transfer → journaled music import */
  soulseek: SoulseekService;
  /** the last key-validation result (H-secret); a `key_mismatch` means the runtime is NOT healthy */
  secretsKeyStatus(): SecretsKeyStatus | null;
  /** encryption-at-rest box (R6) for credential blobs; undefined only when no master key was provided */
  secretBox?: SecretBox;
  /** re-reads the resource policy from app_settings into the governor */
  reloadResourcePolicy(): Promise<void>;
  /** metadata provider rate/priority governor (foreground preempts background enrichment) */
  metadataGovernor: ProviderGovernor;
  /** runtime-configurable credential store for keyed providers (redacted; env fallback) */
  metadataCredentials: ProviderCredentialStore;
  /** OM067: the ComicVine volume issue list (evidence only; throws when unconfigured) */
  comicIssueSource: ComicVineIssueSource;
  /** prepares clients for all enabled indexers (definition protocol resolves async) */
  prepareIndexers(): Promise<void>;
  /** re-reads naming template overrides from app_settings (migration imports call this) */
  reloadNaming(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
}


const subtitleRequirementJobSchema = z
  .object({
    language: z.string().regex(/^[a-z0-9]{2,8}(?:-[a-z0-9]{2,8})?$/i),
    forced: z.enum(["no", "also", "only"]),
    hearingImpaired: z.enum(["no", "also", "only"]),
    minScore: z.number().finite().min(0).max(1000),
    cutoffScore: z.number().finite().min(0).max(1000),
  })
  .strict();
const subtitleSearchQueryJobSchema = z
  .object({
    mediaTitle: z.string().min(1).max(512),
    season: z.number().int().min(0).max(1000).optional(),
    episode: z.number().int().min(0).max(10000).optional(),
    fileHash: z.string().min(1).max(128).optional(),
  })
  .strict();
const subtitlePlaceJobSchema = z
  .object({
    mediaFileAssetId: z.string().uuid(),
    requirement: subtitleRequirementJobSchema,
    query: subtitleSearchQueryJobSchema,
    candidate: z
      .object({
        provider: z.string().min(1).max(128),
        downloadRef: z.string().min(1).max(512),
      })
      .strict(),
  })
  .strict();
const subtitleSearchFilesJobSchema = z
  .object({
    fileAssetIds: z.array(z.string().min(1).max(200)).min(1).max(SUBTITLE_IMPORT_SEARCH_MAX_FILES),
  })
  .strict();
const subtitleTranslateJobSchema = z
  .object({
    artifactId: z.string().uuid(),
    targetLanguage: z.string().regex(/^[a-z0-9]{2,8}(?:-[a-z0-9]{2,8})?$/i),
    providerId: z.string().uuid(),
    providerConfigRevision: z.string().uuid(),
  })
  .strict();

/**
 * Assembles the background runtime (job engine, scheduler, event log, outbox) and registers the
 * built-in job catalog. Handlers are registered here even when the runtime is never started
 * (tests), so the catalog is inspectable in one place.
 */
export function createRuntime(
  db: Db,
  options: {
    pollMs?: number;
    appConfig?: Pick<AppConfig, "allowPrivateHosts"> &
      Partial<
        Pick<
          AppConfig,
          | "database"
          | "mediaRoots"
          | "mediaRootsReadOnly"
          | "captainPilotWrites"
          | "downloadRoots"
          | "orphanRecycleDownloadRoots"
          | "offsiteBackup"
          | "publicUrl"
          | "pluginDir"
        >
      >;
    /** deployment master key — enables encryption at rest for stored credentials (R6) */
    masterKey?: string;
    /** previous master key(s) — allow decrypting data from before a rotation (H-secret) */
    previousMasterKeys?: string[];
    dataDir?: string;
    libraryRoots?: { movie: string; series: string };
    /** M30: additional read-only roots the workbench may discover sources in (completed downloads) */
    importRoots?: string[];
    ffprobeRunner?: FfprobeRunner;
    /** inject a creator/web-media ExtractorProvider (tests use a fake; prod defaults to yt-dlp) */
    creatorExtractor?: CreatorExtractorProvider;
    /** test hook: the HTTP client direct media URLs use (default: public, no LAN exemptions) */
    directMediaHttp?: HttpRequester;
    /** test hook: the HTTP client Web Push deliveries use (default: public, no LAN exemptions) */
    webPushHttp?: HttpRequester;
    /** inject an audiobook ffprobe/ffmpeg runner (tests use fakes; prod uses the container binaries) */
    audiobookProbeRunner?: AudioProbeRunner;
    audiobookFfmpeg?: FfmpegRunner;
    /** inject the bitmap-subtitle OCR runner (tests use fakes; prod runs the image's tesseract) */
    subtitleOcr?: (imagePath: string, language: string, signal?: AbortSignal) => Promise<string>;
    /** V3-C3 E2E — a scripted indexer client used for EVERY indexer (a fake indexer returning releases) */
    testIndexerClient?: IndexerClient;
    /** V3-C3 E2E — a fake download-client adapter registered alongside the real ones */
    testDownloadAdapter?: DownloadClientAdapter;
    /** Tests may replace Open Library with a deterministic offline provider; production omits it. */
    testOpenLibraryProvider?: MetadataProvider;
    /** Tests may inject one deterministic subtitle provider; production registers configured adapters. */
    testSubtitleAdapter?: SubtitleProviderAdapter;
  } = {}
): Runtime {
  // M31: the resource governor is the job engine's admission layer (workloads, limits, pools, windows,
  // aging fairness, durable leases). Policy is loaded from app_settings on start.
  const governor = new ResourceGovernor(
    db,
    undefined,
    60_000,
    options.appConfig?.database?.driver === "postgres" ? "postgres" : "sqlite"
  );
  // Unraid-aware scheduling: when the array state is mounted, non-urgent disk-heavy work waits for
  // a parity check, rebuild or the mover (master TODO 165).
  governor.setExternalPressure(unraidPressureProbe());
  const engine = new JobEngine(db, { pollMs: options.pollMs ?? 500, governor });
  const scheduler = new Scheduler(db, engine, options.pollMs ?? 1_000);
  const events = new EventLog(db);
  // Adult domain privacy boundary (ADULT_DOMAIN_PLAN): adult-ref or `adult.*` work registers its
  // correlation as private in the same transaction, so ref-less siblings stay hidden too.
  const privateCorrelations = new PrivateCorrelationIndex(db);
  const privacyClassifier: PrivacyClassifier = (ref, type) =>
    ref?.startsWith("adult-") || type.startsWith("adult.") ? "adult" : null;
  const rememberPrivate = (correlationId: string) => privateCorrelations.remember(correlationId);
  engine.setPrivacyClassifier(privacyClassifier, rememberPrivate);
  events.setPrivacyClassifier(privacyClassifier, rememberPrivate);
  EventLog.setDefaultPrivacyClassifier(privacyClassifier);
  const outbox = new Outbox(db);

  // Download clients live on the LAN; their configured hosts are implicitly reachable.
  // The user-level allowlist extends this for metadata/webhook targets.
  const clientHttp = new SafeHttpClient({
    allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [],
  });
  // Podcast enclosure URLs are controlled by feed publishers, not by the administrator. They must
  // never inherit LAN exemptions intended for trusted download clients and media servers.
  const publicHttp = new SafeHttpClient({ allowPrivateHosts: [] });
  const directMediaExtractor = new DirectMediaExtractor(options.directMediaHttp ?? publicHttp);
  // R6: encrypt stored credentials at rest with a SecretBox derived from the deployment master key.
  // Declared early so every store that holds secrets (download clients, indexers, integrations, …)
  // receives the same cipher.
  // H-secret: previous master keys enable controlled rotation (old data decrypts while re-encrypting).
  const secretBox = options.masterKey
    ? new SecretBox(options.masterKey, options.previousMasterKeys ?? [])
    : undefined;
  // S9: Workbench discovery cursors are signed with a persisted secret sealed by this box.
  registerDiscoveryCursorSecretBox(db, secretBox);
  const subtitleTranslation = new SubtitleTranslationService(db, clientHttp, secretBox);
  // Web Push endpoints are browser-vendor push services on the public internet: no LAN exemptions,
  // a short deadline, no retries inside the client (the Outbox owns retries) and expired-subscription
  // answers kept out of the circuit breaker.
  const webPush = new WebPushService(
    db,
    options.webPushHttp ?? createWebPushHttpClient(),
    secretBox,
    { publicUrl: options.appConfig?.publicUrl ?? null }
  );
  const secretsKey = secretBox ? new SecretsKeyService(db, secretBox) : undefined;
  // populated by start(): a key_mismatch means the runtime MUST NOT report healthy (SECRETS_LOCKED).
  let secretsKeyStatus: SecretsKeyStatus | null = null;
  const clientRegistry = new AdapterRegistry();
  const extensions = new ExtensionRegistry({
    mediarrVersion: resolveBuildInfo().version ?? "0.0.0-dev",
  });
  registerCoreExtensionCatalog(extensions);
  const registerDownloadAdapter = (adapter: DownloadClientAdapter): void => {
    clientRegistry.register(adapter);
    registerDownloadExtension(extensions, adapter);
  };
  registerDownloadAdapter(new QBittorrentAdapter(clientHttp));
  registerDownloadAdapter(new SabnzbdAdapter(clientHttp));
  registerDownloadAdapter(new TransmissionAdapter(clientHttp));
  registerDownloadAdapter(new NzbgetAdapter(clientHttp));
  registerDownloadAdapter(new DelugeAdapter(clientHttp));
  registerDownloadAdapter(new BlackholeAdapter());
  registerDownloadAdapter(new Aria2Adapter(clientHttp));
  registerDownloadAdapter(new FloodAdapter(clientHttp));
  registerDownloadAdapter(new RtorrentAdapter(clientHttp));
  // Real-Debrid (TODO 99) talks only to public hosts; its local fetch of finished files is a
  // filesystem write, so it runs only while the broker grants FILESYSTEM_WRITE (closed in observe).
  registerDownloadAdapter(
    new RealDebridAdapter(
      publicHttp,
      async () => (await effectBroker.authorize("FILESYSTEM_WRITE", "download.debrid.fetch")).granted
    )
  );
  // GetComics (Mylar's DDL source): Mediarr downloads the comic itself from public file hosts, a
  // filesystem write that runs only while the broker grants FILESYSTEM_WRITE (closed in observe).
  registerDownloadAdapter(
    new GetComicsAdapter(
      publicHttp,
      async () => (await effectBroker.authorize("FILESYSTEM_WRITE", "download.getcomics.fetch")).granted
    )
  );
  if (options.testDownloadAdapter) clientRegistry.register(options.testDownloadAdapter); // V3-C3 E2E fake
  const clientRouter = new ClientRouter(db, clientRegistry, secretBox);
  const migrationExecution = new MigrationExecution(db, undefined, options.appConfig?.captainPilotWrites === true);
  const poller = new DownloadPoller(db, clientRouter, {
    authorizeGrab: async (grabId) =>
      (await migrationExecution.allowsGrab(grabId)) &&
      (await verifyCaptainPilotGrab(db, clientRouter, grabId, options.appConfig?.captainPilotWrites === true)),
  });

  const indexerServices = createIndexerServices(
    db,
    {
      allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [],
    },
    secretBox,
    options.testIndexerClient
  );
  const dataDir = options.dataDir ?? "./data";
  const archiveTool = new SystemArchiveTool();
  // §28/§29/§30 — download recovery, quarantine and the pre-import payload gate.
  const recovery = new RecoveryService(db);
  const bookMonitoring = new BookMonitoringService(db);
  // §9 — only sources genuinely backed by code are registered. A kind with no adapter is never
  // offered, so the UI cannot advertise an integration that would fail on its first request.
  // Notification Intelligence (§1) sits ABOVE the durable Outbox: it normalizes internal events into
  // user-meaningful classes, routes them by rule, and groups/defers/digests them. The Outbox keeps
  // doing exactly what it did — reliable delivery with retries.
  const notificationRouter = new NotificationRouter(db);
  const notificationDigests = new DigestBuilder(db);
  const listSync = new ListSyncEngine(db);
  listSync.register(new UrlListAdapter(clientHttp));
  listSync.register(new CsvListAdapter(clientHttp));
  const quarantine = new Quarantine(db, path.join(dataDir, "quarantine"));
  // S2 — files are recycled into their library root's own `.mediarr-recycle` (the same filesystem as
  // the media); /config/recycle only keeps legacy items and same-device sources. Never a byte copy
  // of media into the appdata volume.
  const recycleBin = new RecycleBin(
    db,
    path.join(dataDir, "recycle"),
    undefined,
    undefined,
    async () => {
      const managedDownloads: string[] = [];
      const currentLibraryPaths = [
        ...Object.values(workbenchRoots),
        ...(await db.selectFrom("root_folders").select("path").execute()).map((row) => row.path),
      ];
      if (!options.appConfig?.mediaRootsReadOnly) {
        for (const root of workbenchRegisteredRoots) {
          if (root.kind !== "downloads" ||
            !options.appConfig?.downloadRoots?.includes(root.path) ||
            !options.appConfig?.orphanRecycleDownloadRoots?.includes(root.path)) continue;
          try {
            const contained = await containPath(root.path, [{
              ...root, excludedPaths: [...protectedDownloadPaths, ...currentLibraryPaths, ...(root.excludedPaths ?? [])],
            }]);
            if (path.resolve(contained.realPath) === path.resolve(root.path)) managedDownloads.push(root.path);
          } catch {
            /* Unavailable/protected roots never gain a recycle destination. */
          }
        }
      }
      return [
        ...currentLibraryPaths,
        ...managedDownloads,
      ];
    }
  );
  const metadata = new MetadataOrchestrator(db);
  const metadataGovernor = new ProviderGovernor();
  metadataGovernor.setPolicy("periodical-reader", { minIntervalMs: 500, foregroundPerMinute: 12, backgroundPerMinute: 0 });
  const metadataCredentials = new ProviderCredentialStore(db, undefined, secretBox);
  listSync.register(
    new TraktListAdapter(publicHttp, () => metadataCredentials.resolve("trakt", "TRAKT_CLIENT_ID"))
  );
  listSync.register(new LetterboxdWatchlistAdapter(publicHttp, async () => {
    if (!secretBox) return null;
    const clientId = await metadataCredentials.resolve("letterboxd", "LETTERBOXD_CLIENT_ID");
    const clientSecret = await metadataCredentials.resolve("letterboxd", "LETTERBOXD_CLIENT_SECRET");
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }));
  const registerMetadataProvider = (provider: MetadataProvider): void => {
    // Provider Runtime Governance: apply the provider's declared rate policy (min-interval,
    // foreground/background budgets), then wrap in the resilient contract (timeout/retry/breaker/
    // durable-cache/SWR) scheduled THROUGH the governor. Interactive lookups preempt background
    // enrichment; a provider outage never corrupts identity.
    const descriptor = PROVIDER_DESCRIPTORS[provider.key];
    if (descriptor) {
      metadataGovernor.setPolicy(provider.key, descriptor.ratePolicy);
      registerMetadataExtension(extensions, descriptor);
    }
    // cache lifetime is derived from the provider's usage policy (velocity-sensitive/low-volume
    // providers are cached longer) so the fallback matrix's "cache lifetime" is real, not just docs.
    metadata.register(
      makeResilient(provider, db, {
        governor: metadataGovernor,
        cacheTtlMs: providerCacheTtlMs(provider.key),
      })
    );
  };
  // AniList (anime/manga) is public/keyless and first-class — registered by default.
  registerMetadataProvider(new AniListProvider(clientHttp));
  // MusicBrainz (music) is keyless but requires an identified User-Agent; the governor enforces
  // its 1 req/s policy. Deployers set the contact via MUSICBRAINZ_CONTACT (never a user's PII).
  // One governed request must mean one wire attempt; retries belong to the resilient governor
  // wrapper, and a redirect must not add an unpaced HTTP hop inside that same queue slot.
  const musicBrainzHttp = new SafeHttpClient({
    allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [],
    retries: 0,
    maxRedirects: 0,
  });
  const musicBrainz = new MusicBrainzProvider(musicBrainzHttp, {
    ...(process.env.MUSICBRAINZ_CONTACT ? { contact: process.env.MUSICBRAINZ_CONTACT } : {}),
  });
  registerMetadataProvider(musicBrainz);
  const musicCatalog = createMusicCatalogService(db, (mbid, offset, signal) =>
    metadataGovernor.schedule(
      "musicbrainz",
      "background",
      () => musicBrainz.listReleaseGroupsPage(mbid, offset, signal),
      signal
    )
  );
  // Open Library (books/audiobooks) is keyless and LOW-VOLUME: the governor's wide min-interval +
  // small background budget and the resilient wrapper's long cache TTL keep it off the hot path.
  // Catalog providers answer 404 for an entry they removed or merged. The origin is healthy, so a
  // 404 must not count toward its transport circuit (a run of stale IDs would otherwise cut off every
  // lookup on that provider for the cooldown).
  const metadataHttp = new SafeHttpClient({
    allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [],
    breakerNeutralStatuses: [404],
  });
  const openLibrary = options.testOpenLibraryProvider ? null : new OpenLibraryProvider(metadataHttp);
  registerMetadataProvider(options.testOpenLibraryProvider ?? openLibrary!);
  // Second book provider (TODO 352): opt-in via the owner's key, a fallback below Open Library.
  registerMetadataProvider(
    new GoogleBooksProvider(metadataHttp, {
      getApiKey: () => metadataCredentials.resolve("googlebooks", "GOOGLE_BOOKS_API_KEY"),
    })
  );
  // Keyed providers resolve their credential at REQUEST time from the credential store (env
  // fallback), so an owner can configure them in the Integration Center without a rebuild. They
  // register unconditionally; an unconfigured provider is a clean no-op (CredentialMissingError),
  // never an outage — the Movies/TV and Comics domains stay fully functional without them.
  const tmdb = new TmdbProvider(metadataHttp, {
    getApiKey: () => metadataCredentials.resolve("tmdb", "TMDB_API_KEY"),
  });
  registerMetadataProvider(tmdb);
  registerMetadataProvider(
    new ComicVineProvider(metadataHttp, {
      getApiKey: () => metadataCredentials.resolve("comicvine", "COMICVINE_API_KEY"),
    })
  );
  // Alternative comics provider (TODO 353): the owner's Metron account, below ComicVine.
  registerMetadataProvider(
    new MetronProvider(metadataHttp, {
      getCredential: async () => {
        const [username, password] = await Promise.all([
          metadataCredentials.resolve("metron", "METRON_USERNAME"),
          metadataCredentials.resolve("metron", "METRON_PASSWORD"),
        ]);
        return username && password ? { username, password } : null;
      },
    })
  );
  registerMetadataProvider(
    new TvdbProvider(metadataHttp, {
      getApiKey: () => metadataCredentials.resolve("tvdb", "TVDB_API_KEY"),
      getPin: () => metadataCredentials.resolve("tvdb", "TVDB_PIN"),
    })
  );
  // MonitorEngine (M26): one durable machinery for every recurring source. Its onAcquire emits a
  // domain-agnostic event + leaves the item "accepted"; recurring domains (Podcasts M38,
  // YouTube M28, ...) register their provider AND provide real per-item acquisition on top.
  // M27: the ONE canonical hierarchical-policy service every domain reads through (no per-domain
  // inheritance). Consumers call policy.effectiveFor({ domain, entity, source, tags, ... }).
  const policy = new PolicyRepository(db);
  // M29: the canonical physical-ownership graph (who still needs these bytes?). Shared by the
  // integrity scan, the ownership reconcile job and the deletion planner.
  const ownership = new OwnershipGraph(db);
  // M35: the unified Operations Layer — global runtime modes, the Attention Inbox, Health Coach and
  // the Change Planner. Safe Mode / Paused / Drain semantics gate destructive + new-acquisition work.
  const mode = new RuntimeModeService(db);
  const attention = new AttentionInbox(db);
  outbox.setDeadLetterObserver(async (transaction, delivery) => {
    // Notification failures have their own incident lifecycle; never recursively notify about them.
    if (delivery.kind === "notification") return;
    await new AttentionInbox(transaction).raise({
      fingerprint: `outbox:dead:${delivery.id}`, kind: "integration", severity: "warning",
      title: "Integration delivery needs attention",
      detail: "A queued integration delivery exhausted its retry budget. Repair the connection, then retry the failed delivery in Activity.",
      source: "outbox", affected: [`outbox:${delivery.id}`], actions: ["resolve"],
    });
  });
  const healthCoach = new HealthCoach(db);
  const changePlanner = new ChangePlanner(db);
  // R5: the ONE central mutation boundary every side-effecting path crosses. The deny-all hook is the
  // Observe/Shadow architecture seam (app_settings "runtime.denyAllSideEffects").
  const createMutationGuard = (guardDb: Db, execution = migrationExecution.withDb(guardDb)) =>
    new MutationGuard(
      guardDb === db ? mode : new RuntimeModeService(guardDb),
      async () =>
        options.appConfig?.captainPilotWrites === true ||
        (
          await guardDb
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirst()
        )?.value === "1",
      (op, risk) => execution.allows(op, risk)
    );
  const mutationGuard = createMutationGuard(db);
  // V3-C1: the EffectBroker mints capabilities after MutationGuard authorization. The guarded recycle is
  // the ONLY recycle any product path receives — the raw RecycleBin.recycleFile requires a
  // FILESYSTEM_DESTRUCTIVE capability, so a delete cannot execute without central authorization.
  const effectBroker = new EffectBroker(mutationGuard);
  const effectBrokerForDatabase = (connection: Db) =>
    connection === db ? effectBroker : new EffectBroker(createMutationGuard(connection));
  const telegramDownloadActions = new TelegramDownloadActions(db, { ...(secretBox ? { secretBox } : {}), effectBrokerForDatabase, engine }, publicHttp, () => options.appConfig?.publicUrl ?? null);
  const clientSpeedModes = new ClientSpeedModes(db, { clientRegistry, effectBrokerForDatabase, ...(secretBox ? { secretBox } : {}) });
  const downloadMoveCompleted = new DownloadMoveCompletedService(db, {
    clientRegistry, effectBroker, ...(secretBox ? { secretBox } : {}),
    roots: () => workbenchRegisteredRoots, protectedPaths: () => [dataDir], allowTargets: () => true,
  });
  const comicIssueCreators = new ComicIssueCreators(db, () => workbenchRegisteredRoots);
  const enqueueComicCreatorIndex = async (actorId: string, current: (transaction?: Db) => Promise<void>) => {
    await current();
    const payload = comicCreatorIndexPayload.parse({ version: 1, actorUserId: actorId, rootRevision: comicCreatorRootsRevision(workbenchRegisteredRoots) });
    return db.transaction().execute(async transaction => {
      await current(transaction);
      await effectBrokerForDatabase(transaction).require("READ", "comics.creators-index");
      const active = await transaction.selectFrom("jobs").select("id").where("type", "=", "comics.creators-index").where("actor_user_id", "=", actorId).where("status", "in", ["queued", "running"]).orderBy("queued_at", "desc").executeTakeFirst();
      const result = active ?? await engine.enqueueInTransaction(transaction, "comics.creators-index", payload, { actorUserId: actorId, resourceRef: "comics:creator-index", idempotencyKey: `comics-creators-index:${actorId}:${payload.rootRevision}`, maxAttempts: 1 });
      await current(transaction);
      return { jobId: result.id };
    });
  };
  const authorizeDatabaseMutation = async (transaction: Db, op: string) => {
    const grant = await new EffectBroker(createMutationGuard(transaction)).authorize(
      "DB_MUTATE",
      op
    );
    return grant.granted ? grant.capability : null;
  };
  const authorizeFilesystemMutation = async (transaction: Db, op: string) => {
    const grant = await new EffectBroker(createMutationGuard(transaction)).authorize(
      "FILESYSTEM_WRITE", op
    );
    return grant.granted ? grant.capability : null;
  };
  const guardedRecycle = new GuardedRecycleBin(effectBroker, recycleBin);
  const deletion = new DeletionExecutor(db, ownership, guardedRecycle);
  // V3-C1 — the shared broker-bound FILESYSTEM_WRITE authorizer every journaled-import pipeline uses.
  // The ImportExecutor requires the capability it returns; a null (mode denied) fails the plan closed.
  const authorizeFilesystemWrite = async (): Promise<EffectCapability | null> => {
    const grant = await effectBroker.authorize("FILESYSTEM_WRITE", "import.execute");
    return grant.granted ? grant.capability : null;
  };
  // Transaction-bound guard reads use the same connection, policy and broker. Otherwise SQLite
  // waits on its own reserved connection while a transaction tries to authorize a metadata write.
  const authorizeAudiobookMetadata: AuthorizeAudiobookMetadata = async (transaction) => {
    const broker = transaction ? new EffectBroker(createMutationGuard(transaction)) : effectBroker;
    const grant = await broker.authorize("DB_MUTATE", "audiobooks.import.fulfill");
    return grant.granted ? grant.capability : null;
  };
  /**
   * Subtitle provider setup is shared by manual search, manual placement and the scheduled sweep.
   * Provider responses, including temporary OpenSubtitles links, must never inherit the LAN
   * exceptions reserved for configured download clients and media servers.
   */
  // TODO 186 — per-provider proxy/cookie access and ONE cooldown/challenge registry shared by every
  // engine instance (manual search, placement, sweep), so a backoff survives across searches.
  const subtitleProviderHealth = new ProviderHealthRegistry();
  const subtitleProviderHttp = new SubtitleProviderHttp(publicHttp, {
    allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [],
  });
  const subtitleProviderLastTests = new Map<string, number>();
  const subtitleProviders: SubtitleProviderAccessService = {
    status: (key) => subtitleProviderHealth.snapshot(key),
    reset: (key) => subtitleProviderHealth.reset(key),
    test: (key) =>
      testSubtitleProvider({
        key,
        db,
        secretBox,
        http: subtitleProviderHttp,
        health: subtitleProviderHealth,
        lastTests: subtitleProviderLastTests,
      }),
  };
  const createSubtitleEngine = async () => {
    const { SubtitleEngine } = await import("@mediarr/subtitles");
    const subEngine = new SubtitleEngine(
      db,
      guardedRecycle,
      authorizeFilesystemWrite,
      subtitleProviderHealth
    );
    const providers = await db
      .selectFrom("subtitle_providers")
      .selectAll()
      .where("enabled", "=", 1)
      .execute();
    let activeProviderCount = 0;
    for (const provider of providers) {
      const built = await buildSubtitleProvider(provider, secretBox, subtitleProviderHttp);
      if (built) {
        subEngine.register(built.adapter, provider.priority);
        activeProviderCount++;
      }
    }
    if (options.testSubtitleAdapter) {
      subEngine.register(options.testSubtitleAdapter);
      activeProviderCount++;
    }
    return { engine: subEngine, activeProviderCount };
  };
  const subtitle: SubtitleRuntimeService = {
    async search({ requirement, mediaPath, query, mediaFileAssetId }) {
      const { engine } = await createSubtitleEngine();
      // ST072: slot profile → domain default → first profile, via the shared resolver. An invalid
      // domain default is never replaced, so the search then runs without equivalences.
      const profileRow = await selectFirstLanguageProfile(db);
      const readEquivalences = (raw: unknown): Record<string, string[]> =>
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, string[]>)
          : {};
      let equivalences: Record<string, string[]> = {};
      if (profileRow) {
        try {
          equivalences = readEquivalences(JSON.parse(profileRow.equivalences));
        } catch {
          // A malformed legacy profile must not make the read-only provider search unsafe.
          equivalences = {};
        }
      }
      if (mediaFileAssetId) {
        const { SubtitleInventory } = await import("@mediarr/subtitles");
        const effective = await new SubtitleInventory(db).effectiveProfile(mediaFileAssetId, {
          id: profileRow?.id ?? "",
          name: profileRow?.name ?? "",
          requirements: [],
          audioExclusions: [],
          equivalences,
        });
        equivalences = effective.invalidDefault ? {} : readEquivalences(effective.profile.equivalences);
      }
      const resolved = mediaFileAssetId
        ? await resolveSubtitleSearchContext(db, mediaFileAssetId, mediaPath, query)
        : null;
      if (!resolved) throw new AppError(ErrorCode.CONFLICT, "Subtitle media identity changed or is ambiguous", 409);
      return engine.search(requirement, resolved.context, { equivalences }, resolved.query);
    },
    async downloadAndPlace(scored, mediaFileAssetId, mediaPath, requirement) {
      const { engine } = await createSubtitleEngine();
      return engine.downloadAndPlace(scored, mediaFileAssetId, mediaPath, requirement, { replaceOriginal: true });
    },
  };
  // V4-C1b: every outbox delivery (notification, tdarr scan, Plex/Jellyfin/Emby refresh, any future
  // external delivery) is re-authorized as an EXTERNAL_MUTATION against the current mode immediately
  // before dispatch. Under DENY_ALL the delivery is withheld (stays pending),
  // so no external call escapes the effect boundary just because it was enqueued earlier under Normal.
  outbox.setAuthorizer(async (kind, payload) => {
    try {
      return await migrationExecution.runOutbox(kind, payload, async () => {
        const grant = await effectBroker.authorize("EXTERNAL_MUTATION", `outbox:${kind}`);
        return grant.granted
          ? { granted: true, mode: grant.mode }
          : { granted: false, reason: grant.reason, mode: grant.mode };
      });
    } catch {
      return {
        granted: false,
        reason: "Partial takeover outbox scope denied",
        mode: await mode.get(),
      };
    }
  });
  // C1/B6: the ONE guarded application-command boundary. Every mutating product operation (first-party
  // routes AND Servarr compatibility) crosses MutationGuard here — no route reaches destructive
  // infrastructure directly.
  const tombstones = new TombstoneService(db);
  const acquisitionExclusions = new AcquisitionExclusionRepository(db);
  const domainImportAuthority = (ctx: JobContext, resourceRef: string, media = true): DomainImportAuthority => ({
    jobId: ctx.jobId, operationRef: ctx.jobId, signal: ctx.signal,
    authorizeMutation: transaction => authorizeDatabaseMutation(transaction, "domain.import.complete"),
    assertCurrent: async transaction => {
      ctx.signal.throwIfAborted();
      if (!ctx.assertActive) throw new DomainImportCompletionConflict("current import job fence is unavailable");
      await ctx.assertActive(transaction);
      const job = await transaction.selectFrom("jobs").select("actor_user_id").where("id", "=", ctx.jobId).executeTakeFirst();
      if (!job || (job.actor_user_id && !(await transaction.selectFrom("users").select("id")
        .where("id", "=", job.actor_user_id).where("disabled_at", "is", null).executeTakeFirst())))
        throw new DomainImportCompletionConflict("current job actor is unavailable");
      if (media && await new AcquisitionExclusionRepository(transaction).find({ resourceRef }))
        throw new DomainImportCompletionConflict("current acquisition policy excludes this item");
    },
  });
  const commands = new CommandService({
    retentionRoots: () => workbenchRegisteredRoots,
    guardForDatabase: createMutationGuard,
    db,
    guard: mutationGuard,
    engine,
    events,
    recycleBin: guardedRecycle,
    movies: new MovieRepository(db),
    series: new SeriesRepository(db),
    tombstones,
    deletion,
  });
  // D2b: repeated identical denials (scheduler beats, deferred re-runs) fold into one event per mode.
  const denials = new DenialAggregator();
  // V3-C1 (Section 1.3): CENTRAL execution-time effect reauthorization. Wrap registerHandler once so
  // EVERY job handler — current or future — is re-checked against its classified effect (JOB_EFFECTS)
  // at execution. A job admitted under Normal that runs later under Safe/Drain/Paused/DENY_ALL is
  // re-authorized here; on denial the handler body never runs (no side effect) and a suppressed event
  // is recorded. This gates handlers that forget to authorize, not just the ones that remember.
  const rawRegisterHandler = engine.registerHandler.bind(engine);
  engine.registerHandler = ((
    type: string,
    handler: JobHandler,
    handlerOptions?: HandlerOptions
  ) => {
    const effectClass = effectForJob(type);
    if (!effectClass) {
      // Unclassified handler — fail closed at registration so a new job cannot silently bypass the
      // effect boundary. jobeffects-registry.test.ts also enforces this statically.
      throw new Error(
        `job handler "${type}" is not classified in JOB_EFFECTS — add an effect class (V3-C1)`
      );
    }
    const guarded: JobHandler = async (ctx) =>
      migrationExecution.runJob(type, ctx.payload, async () => {
        const grant = await effectBroker.authorize(effectClass, `job:${type}`);
        const denialKey = `suppressed|${ctx.jobId}`;
        if (!grant.granted) {
          // Completion replay is read-only; unfinished Music Add never reaches its handler.
          if (type === "music.add-verify") {
            const receipt = await readCommittedVerifiedMusicAdd(db, ctx);
            if (receipt) return receipt;
          }
          const folded = denials.observe(denialKey, `${grant.mode}|${grant.reason}`);
          if (folded.record)
            await events.append("job.suppressed", {
              correlationId: ctx.correlationId,
              jobId: ctx.jobId,
              payload: {
                type,
                effectClass,
                reason: grant.reason,
                mode: grant.mode,
                ...(folded.repeatsSincePrevious
                  ? { repeatsSincePrevious: folded.repeatsSincePrevious }
                  : {}),
              },
            });
          // A2: work that must eventually happen (a completed download's import) is DEFERRED, never
          // recorded as succeeded — a "succeeded" suppressed import.grab orphaned the grab forever.
          if (DEFER_WHEN_SUPPRESSED.has(type))
            throw new JobDeferredError(
              new Date(Date.now() + SUPPRESSED_DEFER_MS).toISOString(),
              `effect ${effectClass} denied: ${grant.reason}`
            );
          return { skipped: `effect ${effectClass} denied: ${grant.reason}`, suppressed: true };
        }
        denials.clear(denialKey);
        return handler(ctx);
      });
    return handlerOptions === undefined
      ? rawRegisterHandler(type, guarded)
      : rawRegisterHandler(type, guarded, handlerOptions);
  }) as typeof engine.registerHandler;
  // V3-C1 (Section 2): CENTRAL admission-level effect guard — the symmetric counterpart to the
  // execution wrap above. Wrap enqueue once so EVERY effect creation (first-party routes, Servarr
  // compat, the scheduler, and child jobs) is authorized at ADMISSION against the job's classified
  // effect. Two fail-closed outcomes: (a) an UNCLASSIFIED job type cannot be admitted at all (throws),
  // so a new effectful job is impossible to enqueue without classifying it; (b) under a denying mode
  // an effectful job is NOT admitted — no job row is created — and an admission_denied event is
  // recorded. The deny-all proof asserts 0 newly-admitted effectful jobs across every denying mode.
  // The execution wrap still re-checks a job admitted under Normal that later runs under a denying mode.
  const rawEnqueueWithOutcome = engine.enqueueWithOutcome.bind(engine);
  const rawEnqueueInTransaction = engine.enqueueInTransaction.bind(engine);
  const admitJob = async <T>(
    exec: Db,
    type: string,
    payload: unknown,
    admit: () => Promise<T>,
    idempotencyKey?: string
  ): Promise<T> => {
    const execution = migrationExecution.withDb(exec);
    const broker =
      exec === db ? effectBroker : new EffectBroker(createMutationGuard(exec, execution));
    return execution.runJob(type, payload, async () => {
      const effectClass = effectForJob(type);
      // A CLASSIFIED (therefore executable) job is authorized at admission against the current mode; on
      // denial it is NOT admitted (no job row) and an admission_denied event is recorded. An UNCLASSIFIED
      // type is NOT effectful: the registerHandler wrap above forbids registering a handler for an
      // unclassified type, so it can never execute or produce a side effect — admitting it is a harmless
      // no-op that simply sits queued (a deprecated/handler-less type). The build-time registry gate is
      // what forbids adding an unclassified *handler*; admission only guards executable effect creation.
      if (effectClass) {
        const grant = await broker.authorize(effectClass, `enqueue:${type}`);
        // D2b: only scheduler beats (`schedule:<name>` keys) fold identical repeated denials into
        // one event per mode state; every operator/other enqueue is recorded every time.
        const denialKey = idempotencyKey?.startsWith("schedule:")
          ? `admission|${type}|${idempotencyKey}`
          : null;
        if (!grant.granted) {
          const folded = denialKey
            ? denials.observe(denialKey, `${grant.mode}|${grant.reason}`)
            : { record: true, repeatsSincePrevious: 0 };
          if (folded.record)
            await (exec === db ? events : new EventLog(exec)).append("job.admission_denied", {
              payload: {
                type,
                effectClass,
                tier: admissionTierForJob(type),
                reason: grant.reason,
                mode: grant.mode,
                ...(folded.repeatsSincePrevious
                  ? { repeatsSincePrevious: folded.repeatsSincePrevious }
                  : {}),
              },
            });
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            effectAdmissionMessage(effectClass, type, grant),
            503,
            { type, effectClass }
          );
        }
        if (denialKey) denials.clear(denialKey);
      }
      return admit();
    });
  };
  // enqueue delegates to enqueueWithOutcome, so every registration API crosses this one boundary.
  engine.enqueueWithOutcome = (type, payload, options = {}) =>
    admitJob(
      db,
      type,
      payload,
      () => rawEnqueueWithOutcome(type, payload, options),
      options.idempotencyKey
    );
  engine.enqueueInTransaction = (exec, type, payload, options = {}) =>
    admitJob(
      exec,
      type,
      payload,
      () => rawEnqueueInTransaction(exec, type, payload, options),
      options.idempotencyKey
    );
  const seriesSearch = createSeriesSearchService({
    db,
    engine,
    authorize: async (exec = db) => {
      const broker = exec === db ? effectBroker : new EffectBroker(createMutationGuard(exec));
      await broker.require("ACQUISITION", "series.search");
    },
  });
  // M32: the Release Push boundary — external candidates (autobrr) flow through validate → identify →
  // decision → policy → accept/reject; the effective minimum resolution comes from the policy engine.
  const releasePush = new ReleasePushService({
    db,
    enqueue: (type, payload, o) => engine.enqueue(type, payload, o ?? {}),
    minResolutionFor: async (resourceRef) => {
      const [kind, id] = resourceRef.split(":");
      const eff = await policy.effectiveFor({ domain: kind ?? "movie", entityId: id ?? null });
      return typeof eff.fields.minResolution === "number" ? eff.fields.minResolution : null;
    },
  });
  const monitor = new MonitorEngine(db, {
    onAcquire: createMonitorAcquisitionDispatcher({db,events,engine,authorize: () => mutationGuard.authorize("monitor.acquire", "acquire"),creatorFollow: input => creatorFollow.materialize(input)}),
  });
  const registerMonitorProvider = (provider: MonitorProvider): void => monitor.register(provider);
  // Podcasts reuse the ONE monitor machinery (no PodcastScheduler): a podcast feed is a
  // MonitorProvider; monitor.tick drives it like every other recurring source.
  registerMonitorProvider(
    new PodcastMonitorProvider(clientHttp, {
      // master TODO 115–117: validators + credentials per feed; a permanent redirect re-homes the
      // subscription (feed_url + monitoring locator) without touching its identity
      access: async (locator) => {
        const show = await db
          .selectFrom("podcast_shows")
          .select(["feed_etag", "feed_last_modified", "feed_auth"])
          .where("feed_url", "=", locator)
          .executeTakeFirst();
        if (!show) return { conditional: null, auth: null };
        let auth: { username: string; password: string } | null = null;
        const opened = openColumn(show.feed_auth, secretBox);
        if (opened) {
          try {
            auth = JSON.parse(opened) as { username: string; password: string };
          } catch {
            auth = null;
          }
        }
        return {
          conditional: { etag: show.feed_etag, lastModified: show.feed_last_modified },
          auth,
        };
      },
      record: async (locator, update) => {
        const recorded = await recordPodcastFeedState(db, locator, update);
        if (recorded?.moved || recorded?.conflict) {
          await events.append(recorded.conflict ? "podcast.feed.move_conflict" : "podcast.feed.moved", {
            correlationId: randomUUID(),
            resourceRef: `podcast:${recorded.identityId}`,
            payload: { from: locator, to: update.finalUrl, reauthenticationRequired: recorded.clearedAuth },
          });
        }
        if (recorded?.clearedAuth) {
          await events.append("podcast.feed.auth_required", { resourceRef: `podcast:${recorded.identityId}`,
            payload: { showId: recorded.identityId } });
          await attention.raise({
            fingerprint: `podcast:feed-auth:${recorded.identityId}`, kind: "integration", severity: "warning",
            title: "Podcast feed moved to another server",
            detail: "The feed credentials were cleared because the subscription moved to another origin. Re-enter credentials for the new feed if it requires authentication.",
            source: "podcast-feed", affected: [`podcast:${recorded.identityId}`], actions: ["resolve"],
          });
        }
      },
    })
  );
  // Periodical feeds (TODO 358) reuse the same machinery, with conditional polling and redirects.
  registerMonitorProvider(
    new PeriodicalMonitorProvider(clientHttp, {
      access: async (locator) => {
        const row = await db
          .selectFrom("periodical_publications")
          .select(["feed_etag", "feed_last_modified"])
          .where("feed_url", "=", locator)
          .executeTakeFirst();
        return row ? { etag: row.feed_etag, lastModified: row.feed_last_modified } : null;
      },
      record: async (locator, update) => {
        const now = new Date().toISOString();
        await db
          .updateTable("periodical_publications")
          .set({ feed_etag: update.etag, feed_last_modified: update.lastModified, updated_at: now })
          .where("feed_url", "=", locator)
          .execute();
        if (!update.finalUrl || update.finalUrl === locator) return;
        // a move onto a feed another publication already follows is review work, not a merge
        const taken = await db
          .selectFrom("periodical_publications")
          .select("identity_id")
          .where("feed_url", "=", update.finalUrl)
          .executeTakeFirst();
        if (taken) {
          await events.append("periodical.feed.move_conflict", {
            correlationId: randomUUID(),
            payload: { from: locator, to: update.finalUrl },
          });
          return;
        }
        await db.transaction().execute(async (trx) => {
          await trx
            .updateTable("periodical_publications")
            .set({ feed_url: update.finalUrl!, updated_at: now })
            .where("feed_url", "=", locator)
            .execute();
          await trx
            .updateTable("monitorable_sources")
            .set({ locator: update.finalUrl!, updated_at: now })
            .where("kind", "=", "periodical")
            .where("locator", "=", locator)
            .execute();
        });
      },
    })
  );
  // Comic-series monitoring reuses the ONE monitor machinery (no comics scheduler). The issue
  // source is ComicVine as EVIDENCE (via the credential store) — the domain never requires it; a
  // source that cannot discover surfaces an error the engine records, the library stays usable.
  const comicIssueSource = new ComicVineIssueSource(clientHttp, () =>
    metadataCredentials.resolve("comicvine", "COMICVINE_API_KEY")
  );
  registerMonitorProvider(new ComicSeriesMonitorProvider(comicIssueSource));
  // Creator/YouTube (M28) reuses the ONE monitor machinery (no YouTube/channel/playlist scheduler).
  // yt-dlp is the FIRST ExtractorProvider behind the generic seam; an unavailable/failing yt-dlp is a
  // classified error the engine records — the rest of the library stays usable.
  // TODO 317: every yt-dlp call resolves the verified appdata update, else the bundled binary.
  const ytdlpUpdates = new YtDlpUpdateService({ db, http: options.directMediaHttp ?? publicHttp, dataDir });
  const creatorExtractor =
    options.creatorExtractor ?? new YtDlpExtractor(resolvingRunner(() => ytdlpUpdates.resolve()));
  registerMonitorProvider(new CreatorDiscoveryProvider(creatorExtractor));
  const configuredRoots = options.appConfig?.mediaRoots ?? {};
  // Optional adult domain (TODO 258): its own library root; StashDB follows run in the background
  // budget of the shared metadata governor. Both are inert while the domain is disabled.
  const adultLibraryRoot = configuredRoots.adult ?? path.join(dataDir, "media", "adult");
  metadataGovernor.setPolicy("stashdb", {
    minIntervalMs: 1000,
    foregroundPerMinute: 40,
    backgroundPerMinute: 15,
  });
  const stashdbBackground = new StashDbClient(
    {
      request: (url, requestOptions) =>
        metadataGovernor.schedule("stashdb", "background", () =>
          (options.directMediaHttp ?? publicHttp).request(url, requestOptions)
        ),
    },
    () => metadataCredentials.resolve("stashdb", "STASHDB_API_KEY")
  );
  registerMonitorProvider(new StashDbMonitorProvider(stashdbBackground, () => adultEnabled(db)));
  const libraryRoots = options.libraryRoots ?? {
    movie: configuredRoots.movie ?? path.join(dataDir, "media", "movies"),
    series: configuredRoots.series ?? path.join(dataDir, "media", "tv"),
  };
  const comicLibraryRoot = configuredRoots.comic ?? path.join(dataDir, "media", "comics");
  const bookLibraryRoot = configuredRoots.book ?? path.join(dataDir, "media", "books");
  const requireCreatorOpenLibrary = () => {
    if (!openLibrary) throw new AppError(ErrorCode.CONFLICT, "Creator author lookup is unavailable for the injected metadata provider", 409);
    return openLibrary;
  };
  const creatorFollow = new CreatorFollowService(db, {
    tmdb,
    openlibrary: {
      creatorAuthor: (...args) => requireCreatorOpenLibrary().creatorAuthor(...args),
      creatorAuthorWorks: (...args) => requireCreatorOpenLibrary().creatorAuthorWorks(...args),
      searchCreators: (...args) => requireCreatorOpenLibrary().searchCreators(...args),
    },
    schedule: (provider, priority, work, signal) => metadataGovernor.schedule(provider, priority, work, signal),
    authorize: async transaction => {
      if (!(await authorizeDatabaseMutation(transaction, "creator.follow.materialize")))
        throw new AppError(ErrorCode.EFFECT_DENIED, "Creator follow library changes are suppressed in the current runtime mode", 503);
      return true;
    },
    engine,
    bookLibraryRoot: () => bookLibraryRoot,
  });
  registerMonitorProvider(creatorFollow.provider);
  const musicLibraryRoot = configuredRoots.music ?? path.join(dataDir, "media", "music");
  const musicDedupOptions: MusicDedupOptions = {
    onPersist: (exec, input) =>
      recordDuplicatePrivacy(exec, workbenchRegisteredRoots, input),
    authorizeWrite: async () => {
      if (options.appConfig?.mediaRootsReadOnly) return null;
      const grant = await effectBroker.authorize("FILESYSTEM_DESTRUCTIVE", "music.deduplication");
      return grant.granted ? grant.capability : null;
    },
    verifyOwnership: async (assetId, filePath) => {
      const asset = await loadMusicAsset(db, assetId);
      if (
        !asset ||
        asset.path !== filePath ||
        (asset.post_processing_until && Date.parse(asset.post_processing_until) > Date.now())
      )
        return false;
      await verifyMusicPath(musicLibraryRoot, filePath);
      const identity = await statIdentity(filePath);
      const claims = await db
        .selectFrom("ownership_claims")
        .innerJoin("physical_files", "physical_files.id", "ownership_claims.physical_file_id")
        .select(["owner_kind", "owner_ref"])
        .where("active", "=", 1)
        .where((eb) =>
          eb.or([
            eb("ownership_claims.path", "=", filePath),
            eb.and([
              eb("physical_files.device_id", "=", identity.deviceId),
              eb("physical_files.inode", "=", identity.inode),
            ]),
          ])
        )
        .execute();
      return claims.every((claim) => claim.owner_kind === "library");
    },
  };
  const musicDeduplication = new MusicDedupExecutor(db, musicDedupOptions);
  const audiobookLibraryRoot =
    configuredRoots.audiobook ?? path.join(dataDir, "media", "audiobooks");
  const podcastLibraryRoot = configuredRoots.podcast ?? path.join(dataDir, "media", "podcasts");
  const periodicalLibraryRoot =
    configuredRoots.periodical ?? path.join(dataDir, "media", "periodicals");
  const creatorLibraryRoot = configuredRoots.creator ?? path.join(dataDir, "media", "creators");
  // M-slskd: the PRODUCT runtime wiring for Soulseek/slskd — reads the configured slskd integration
  // and runs the existing escalation → decision → transfer → journaled music-import pipeline.
  const soulseek = new SoulseekService(db, clientHttp, {
    authorizeWrite: authorizeFilesystemWrite,
    authorizeMutate: (transaction) => authorizeDatabaseMutation(transaction ?? db, "music.import.fulfill"),
    // Partial (ledger #218): pinned tracks and destinations are checked before any journal write
    verifyTarget: (targetPath) => migrationExecution.verifyScopedTarget(targetPath),
    verifyImportResources: (resources) => migrationExecution.allowsScopedImportResources(resources),
    musicLibraryRoot,
    ...(secretBox ? { secretBox } : {}),
    ...(options.ffprobeRunner ? { ffprobeRunner: options.ffprobeRunner } : {}),
  });
  // M30: the generic Manual Import & Repair Workbench — ONE analyzer composing Media Truth, the
  // cross-domain matchers, the ownership graph (M29) and naming; execution is journaled + per-item
  // isolated. No per-domain import screen.
  const workbenchRoots: Record<string, string> = {
    movie: libraryRoots.movie,
    series: libraryRoots.series,
    episode: libraryRoots.series,
    comic: comicLibraryRoot,
    book: bookLibraryRoot,
    audiobook: audiobookLibraryRoot,
    music: musicLibraryRoot,
    podcast: podcastLibraryRoot,
    periodical: periodicalLibraryRoot,
    creator: creatorLibraryRoot,
    rom: configuredRoots.rom ?? path.join(dataDir, "media", "games"),
    adult: adultLibraryRoot,
  };
  // M30 — the ONLY paths the workbench may resolve. Library roots are writable import targets; the
  // unpack staging area and the recycle bin are readable evidence but never import targets.
  const protectedDownloadPaths = [
    dataDir,
    ...Object.values(workbenchRoots),
    path.join(dataDir, "staging", "unpack"),
    path.join(dataDir, "recycle"),
  ];
  const workbenchRegisteredRoots: RegisteredRoot[] = [
    ...Object.entries(workbenchRoots).map(([domain, rootPath]): RegisteredRoot => ({
      id: `library:${domain}`,
      kind: "library",
      domain,
      path: rootPath,
      writable: !options.appConfig?.mediaRootsReadOnly,
    })),
    {
      id: "unpack-staging",
      kind: "unpack-staging",
      path: path.join(dataDir, "staging", "unpack"),
      writable: false,
    },
    { id: "recycle", kind: "recycle", path: path.join(dataDir, "recycle"), writable: false },
    ...(options.importRoots ?? options.appConfig?.downloadRoots ?? []).map(
      (p, i): RegisteredRoot => ({
        id: `downloads:${i}`,
        kind: "downloads",
        path: p,
        writable: false,
        ...(options.importRoots === undefined ? { excludedPaths: protectedDownloadPaths } : {}),
      })
    ),
  ];
  // Deployment-provided source roots cannot widen the app-data or library browsing namespaces.
  // Shared containment preserves declared read-only authority again at each use (including aliases).
  if (!options.importRoots && options.appConfig?.downloadRoots?.length) {
    for (const downloadRoot of options.appConfig.downloadRoots) {
      if (
        protectedDownloadPaths.some(
          (root) =>
            isWithin(path.resolve(root), path.resolve(downloadRoot)) ||
            isWithin(path.resolve(downloadRoot), path.resolve(root))
        )
      ) {
        throw new Error("Configured download root overlaps app data or a registered library root");
      }
    }
  }
  const bookSourceNaming = async (sourcePath: string, templates: BookImportTemplates) => {
    const truth = await identifyBook(sourcePath);
    const candidate = matchBook(truth);
    if (!candidate || truth.format === "unknown" || truth.format === "cbz" || truth.extensionMismatch)
      throw new BookImportNamingError("Book content requires review before naming.");
    const lookup = { author: candidate.author, title: candidate.title };
    const authority = await readBookSeriesNamingContext(db, lookup);
    return { lookup, authority, revision: bookSeriesNamingRevision(templates, authority) };
  };
  const workbench = {
    async analyze(
      paths: string[],
      opts: { repairReason?: string; domain?: string; signal?: AbortSignal; siblingCache?: Map<string, number> } = {}
    ): Promise<ImportCandidate[]> {
      let templates: BookImportTemplates | undefined;
      try { templates = await readBookImportTemplates(db); }
      catch (error) { if (!(error instanceof BookImportNamingError)) throw error; }
      const candidates = await new CandidateAnalyzer({
        ownership,
        libraryRoots: workbenchRoots,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.siblingCache ? { siblingCache: opts.siblingCache } : {}),
        naming: new NamingEngine(templates ? { templates } : {}),
        ...(options.ffprobeRunner ? { ffprobeRunner: options.ffprobeRunner } : {}),
        ...(opts.repairReason ? { repairReason: opts.repairReason } : {}),
        ...(opts.domain ? { domain: opts.domain } : {}),
      }).analyze(paths);
      if (!candidates.some((candidate) => candidate.match?.domain === "book")) return candidates;
      if (!templates)
        throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.stored_book_naming_settings_require_a7ba45908e"), 409);
      try { await assertBookImportTemplates(db, templates); }
      catch (error) {
        if (error instanceof BookImportNamingError)
          throw new AppError(ErrorCode.CONFLICT, error.message, 409);
        throw error;
      }
      const revision = bookImportNamingRevision(templates);
      const refined: ImportCandidate[] = [];
      const seriesProofs: Awaited<ReturnType<typeof bookSourceNaming>>[] = [];
      for (const candidate of candidates) {
        if (candidate.match?.domain !== "book") { refined.push(candidate); continue; }
        const reviewed = { ...candidate, identityRevision: revision };
        // Preserve ambiguity/integrity review gates; content metadata only refines an eligible Book.
        if (candidate.status !== "matched" || !candidate.destinationPreview) { refined.push(reviewed); continue; }
        const truth = await identifyBook(candidate.filePath);
        if (truth.format === "unknown" || truth.format === "cbz" || truth.extensionMismatch) {
          refined.push({ ...reviewed, status: "review", destinationPreview: null,
            reason: truth.warning ?? "Book container requires review before naming." });
          continue;
        }
        const context = matchBook(truth);
        if (!context) {
          refined.push({ ...reviewed, status: "review", destinationPreview: null,
            reason: "Book naming evidence could not be resolved; review the source metadata." });
          continue;
        }
        try {
          const lookup = { author: context.author, title: context.title };
          const authority = await readBookSeriesNamingContext(db, lookup);
          const currentRevision = bookSeriesNamingRevision(templates, authority);
          seriesProofs.push({ lookup, authority, revision: currentRevision });
          const current = applyBookSeriesNamingContext(context, authority);
          const destinationPreview = bookImportPath(bookLibraryRoot, current, templates);
          refined.push({ ...reviewed, identityRevision: currentRevision, destinationPreview, match: {
            ...candidate.match, title: current.title,
            fields: { ...candidate.match.fields, author: current.author, title: current.title,
              series: current.series, seriesPosition: current.seriesPosition, language: current.language },
            evidence: [...candidate.match.evidence, ...context.evidence.map((entry) => ({
              ...entry, signal: `book-naming:${entry.signal}`, weight: 0,
            }))],
          } });
        } catch (error) {
          if (!(error instanceof BookImportNamingError)) throw error;
          refined.push({ ...reviewed, status: "review", destinationPreview: null, reason: error.message });
        }
      }
      try {
        await assertBookImportTemplates(db, templates);
        for (const proof of seriesProofs)
          await assertBookSeriesNamingContext(db, proof.authority, proof.lookup);
      }
      catch (error) {
        if (error instanceof BookImportNamingError) throw new AppError(ErrorCode.CONFLICT, error.message, 409);
        throw error;
      }
      return refined;
    },
    plan(mappings: WorkbenchMapping[]): WorkbenchPlan {
      return buildPlan(mappings);
    },
    // M30 — registered roots. The workbench is NOT a host filesystem browser: discovery, analysis,
    // planning and reconciliation may only ever resolve inside one of these.
    roots(): RegisteredRoot[] {
      return workbenchRegisteredRoots;
    },
    discover(
      startPath: string,
      cursor: string | null,
      opts: { limit?: number } = {}
    ): Promise<DiscoveryPage> {
      return workbenchDiscover(startPath, cursor, {
        roots: workbenchRegisteredRoots,
        cursorKey: () => discoveryCursorKey(db),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      });
    },
    async createPlan(
      items: PlanItemInput[],
      ctx: {
        origin: string;
        originRef?: string | null;
        createdBy?: string | null;
        safeMode: boolean;
      }
    ): Promise<StoredPlan> {
      for (const item of items) {
        const marker = item.representationTarget?.match(
          /^(movie|episode)-slot:([^:]{1,200}):([\w.-]{1,64})$/
        );
        if (!marker) {
          if(item.strategy==="register")throw new AppError(ErrorCode.CONFLICT,"Registration requires a chosen video version",409);
          if (/^(?:movie|episode)-slot:/.test(item.representationTarget ?? ""))
            throw new AppError(ErrorCode.CONFLICT, "The chosen representation is invalid", 409);
          continue;
        }
        if (item.domain !== marker[1])
          throw new AppError(
            ErrorCode.CONFLICT,
            "The chosen representation belongs to another media domain",
            409
          );
        const common = { slotKey: marker[3]!, sourcePath: item.filePath, readOnly: true };
        const target =
          marker[1] === "movie"
            ? await orchestrator.movieSlotTarget({ ...common, movieId: marker[2]! })
            : await orchestrator.episodeSlotTarget({ ...common, episodeId: marker[2]! });
        if(!target.ok||target.filled||item.identityRevision!==await videoReviewRevision(item.filePath,target.contextRevision))throw new AppError(ErrorCode.CONFLICT,"The chosen version changed. Review its current context before planning.",409);
        await containPublicVideoSource(db,workbenchRegisteredRoots,item.filePath,item.strategy==="register");
        if(item.strategy==="register") {
          if(path.resolve(item.filePath)!==path.resolve(item.targetPath)||!item.preserveSource)throw new AppError(ErrorCode.CONFLICT,"Registration keeps the original source at its current location",409);
          await containPath(item.filePath,[{id:"current-version-root",kind:"library",domain:item.domain==="episode"?"series":"movie",path:target.rootPath,writable:false}]);
        } else if(path.resolve(target.targetPath)!==path.resolve(item.targetPath))throw new AppError(ErrorCode.CONFLICT,"The chosen version placement changed",409);
      }
      const bookItems = items.filter((item) => item.domain === "book");
      if (!bookItems.length) return new WorkbenchPlanStore(db).create(items, ctx);
      try {
        const templates = await readBookImportTemplates(db);
        const proofs = new Map<PlanItemInput, Awaited<ReturnType<typeof bookSourceNaming>>>();
        for (const item of bookItems) {
          const proof = await bookSourceNaming(item.filePath, templates);
          if (item.identityRevision !== proof.revision)
            throw new BookImportNamingError("Book naming or series changed or lacks a reviewed witness; re-analyze and review again.");
          proofs.set(item, proof);
        }
        const admitted = items.map((item) => item.domain === "book"
          ? { ...item, identityRevision: proofs.get(item)!.revision } : item);
        return await new WorkbenchPlanStore(db).create(admitted, ctx, async (trx) => {
          await lockBookIsbnWrite(trx);
          await assertBookImportTemplates(trx, templates);
          for (const proof of proofs.values())
            await assertBookSeriesNamingContext(trx, proof.authority, proof.lookup);
        });
      } catch (error) {
        if (error instanceof BookImportNamingError || error instanceof BookIsbnWriteError)
          throw new AppError(ErrorCode.CONFLICT, error.message, 409);
        throw error;
      }
    },
    loadPlan(planId: string): Promise<StoredPlan | null> {
      return new WorkbenchPlanStore(db).load(planId);
    },
    listPlans(limit = 50): Promise<StoredPlan[]> {
      return new WorkbenchPlanStore(db).list(limit);
    },
    executePlan(
      planId: string,
      opts: { safeMode?: boolean; jobId?: string | null } = {}
    ): Promise<PlanExecuteResult> {
      return new WorkbenchPlanExecutor(db, authorizeFilesystemWrite).execute(planId, {
        ...opts,
        identityRevisionOf: async (item) => {
          const video=item.representationTarget?.match(/^(movie|episode)-slot:([^:]{1,200}):([\w.-]{1,64})$/);
          if(video) {const input={slotKey:video[3]!,sourcePath:item.sourcePath,readOnly:true};const target=video[1]==="movie"?await orchestrator.movieSlotTarget({...input,movieId:video[2]!}):await orchestrator.episodeSlotTarget({...input,episodeId:video[2]!});return target.ok?videoReviewRevision(item.sourcePath,target.contextRevision):null;}
          if (item.domain !== "book") return undefined;
          try {
            return (await bookSourceNaming(item.sourcePath, await readBookImportTemplates(db))).revision;
          } catch { return null; }
        },
        representationOf: async (item) => {
          const marker = item.representationTarget?.match(
            /^(movie|episode)-slot:([^:]{1,200}):([\w.-]{1,64})$/
          );
          if (!marker) return item.representationTarget;
          if (item.domain !== marker[1]) return null;
          const common = { slotKey: marker[3]!, sourcePath: item.sourcePath, readOnly: true };
          const target =
            marker[1] === "movie"
              ? await orchestrator.movieSlotTarget({ ...common, movieId: marker[2]! })
              : await orchestrator.episodeSlotTarget({ ...common, episodeId: marker[2]! });
          if(!target.ok||target.filled)return null;
          if(item.strategy==="register")return path.resolve(item.sourcePath)===path.resolve(item.targetPath)&&await containPath(item.sourcePath,[{id:"current-version-root",kind:"library",domain:item.domain==="episode"?"series":"movie",path:target.rootPath,writable:false}]).then(()=>true,()=>false)?item.representationTarget:null;
          return path.resolve(target.targetPath)===path.resolve(item.targetPath)?item.representationTarget:null;
        },
        // ownership is live evidence: a source that gained an owner since review is a conflict
        ownershipOf: async (sourcePath: string) => {
          const info = await ownership.ownersOfPath(sourcePath);
          return info ? `${info.classification}:${info.owners.length}` : "unknown:0";
        },
        executeDomainItem: async (item, verifyTarget) => {
          // Movie representation override (TODO 140): the reviewed plan names the movie and slot;
          // the slot's target is recomputed and must equal the reviewed target path.
          const selectedSlot = item.representationTarget?.match(
            /^(movie|episode)-slot:([^:]{1,200}):([\w.-]{1,64})$/
          );
          if (selectedSlot && item.domain === selectedSlot[1]) {
            if(item.strategy==="register") {
              if(!item.sourceContentSha256||!item.identityRevision)throw new Error("Registration lacks the reviewed source or version witness");
              return registerExistingVideoFile(db,{domain:selectedSlot[1] as "movie"|"episode",identityId:selectedSlot[2]!,slotKey:selectedSlot[3]!,sourcePath:item.sourcePath,expectedSourceContentSha256:item.sourceContentSha256,expectedContextRevision:item.identityRevision,correlationId:`workbench:${item.id}`},{roots:()=>workbenchRegisteredRoots,resolve:connection=>orchestrator.readLocalVideoSlotTarget(connection,{domain:selectedSlot[1] as "movie"|"episode",identityId:selectedSlot[2]!,slotKey:selectedSlot[3]!,sourcePath:item.sourcePath}),authorize:trx=>authorizeDatabaseMutation(trx,"workbench.video.register"),verify:verifyTarget});
            }
            const common = {
              expectedStrategy: item.strategy,
              slotKey: selectedSlot[3]!,
              sourcePath: item.sourcePath,
              preserveSource: item.preserveSource || item.strategy !== "move",
              correlationId: `workbench:${item.id}`,
              expectedTargetPath: item.targetPath,
              ...(item.sourceContentSha256
                ? { expectedSourceContentSha256: item.sourceContentSha256 }
                : {}),
              verifyTarget: async () => verifyTarget(),
            };
            const result =
              selectedSlot[1] === "movie"
                ? await orchestrator.importLocalMovieRepresentation({
                    ...common,
                    movieId: selectedSlot[2]!,
                  })
                : await orchestrator.importLocalEpisodeRepresentation({
                    ...common,
                    episodeId: selectedSlot[2]!,
                  });
            return {
              status:
                result.status === "imported"
                  ? ("imported" as const)
                  : result.status === "refused"
                    ? ("skipped" as const)
                    : ("failed" as const),
              reason: result.reason,
              ...(result.sourceChanged ? { sourceChanged: true } : {}),
            };
          }
          if(item.strategy==="register")return {status:"skipped" as const,reason:"Registration requires a canonical video version"};
          if (item.domain !== "book") return null;

          const format = item.representationTarget?.match(/^book:(epub|pdf|mobi|azw3)$/)?.[1] as
            Exclude<BookFormat, "unknown" | "cbz"> | undefined;
          if (!format) {
            return {
              status: "skipped" as const,
              reason: "Book import refused: the reviewed plan has no supported book representation",
            };
          }

          const approved = policyFor(item.strategy);
          const result = await new BookImporter(db, {
            libraryRoot: bookLibraryRoot,
            importPolicy: approved.policy,
            preserveSource: item.preserveSource || approved.preserveSource,
            authorizeWrite: authorizeFilesystemWrite,
            // Cover persistence is a separate filesystem effect that is not represented in the
            // operator-reviewed Workbench plan or File Operation Journal.
            extractCover: false,
            // The operator explicitly reviewed this mapping. Content truth, canonical target and
            // strategy are still fenced below; only filename-evidence confidence may be accepted
            // for document formats without embedded metadata (notably PDF).
            minConfidence: 0.3,
          }).import(item.sourcePath, {
            expectedTargetPath: item.targetPath,
            expectedFormat: format,
            expectedStrategy: item.strategy,
            ...(item.sourceContentSha256
              ? { expectedSourceContentSha256: item.sourceContentSha256 }
              : {}),
            ...(item.identityRevision ? { expectedNamingRevision: item.identityRevision } : {}),
            verifyTargetContainment: async () => verifyTarget(),
          });
          return {
            status:
              result.status === "imported"
                ? ("imported" as const)
                : result.status === "rejected"
                  ? ("skipped" as const)
                  : ("failed" as const),
            reason: result.reason,
            ...(result.sourceChanged ? { sourceChanged: true } : {}),
            ...(result.reviewChanged ? { reviewChanged: true } : {}),
          };
        },
      });
    },
    repairCandidates(
      mode: WorkbenchRepairMode = "all",
      limit = 500
    ): Promise<WorkbenchRepairCandidate[]> {
      return new WorkbenchRepairService(db, { roots: workbenchRegisteredRoots }).candidates(
        mode,
        limit
      );
    },
    repairCandidatesForAssets(fileAssetIds: string[]): Promise<WorkbenchRepairCandidate[]> {
      return new WorkbenchRepairService(db, {
        roots: workbenchRegisteredRoots,
      }).candidatesForAssets(fileAssetIds);
    },
    applyRepairs(
      candidateIds: string[],
      opts: WorkbenchRepairApplyOptions = {}
    ): Promise<WorkbenchRepairBatchResult> {
      return new WorkbenchRepairService(db, { roots: workbenchRegisteredRoots }).apply(
        candidateIds,
        opts
      );
    },
    reconciliation(): UnpackReconciliationService {
      return new UnpackReconciliationService(db, workbenchRegisteredRoots);
    },
    listReconciliation(limit = 100): Promise<UnpackReconciliation[]> {
      return new UnpackReconciliationService(db, workbenchRegisteredRoots).list(limit);
    },
  };
  const orphanRemediation = new OrphanRemediationService(
    db,
    // Download roots stay read-only in Workbench. Only this explicit, separately configured
    // review path may recycle proven retired sources; every identity/owner fence remains shared.
    () => workbench.roots().map((root) => root.kind === "downloads" &&
      options.appConfig?.orphanRecycleDownloadRoots?.includes(root.path) && !options.appConfig?.mediaRootsReadOnly
      ? { ...root, writable: true } : root),
    ownership,
    guardedRecycle,
    async (actorId, domain) => {
      const actor = actorId ? await db.selectFrom("users").select(["id", "role", "disabled_at"]).where("id", "=", actorId).executeTakeFirst() : null;
      if (!actor || actor.role !== "admin" || actor.disabled_at) throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.admin_access_required_812fc83710"), 403);
      if (domain === "adult") {
        const permission = await db.selectFrom("user_permissions").select("permission").where("user_id", "=", actor.id).where("permission", "=", "adult").executeTakeFirst();
        if (!permission || !(await adultEnabled(db))) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
      }
      await effectBroker.require("FILESYSTEM_DESTRUCTIVE", "integrity.orphan-remediation");
    }
  );
  const renameOperations = new RenameOperationsService(db, {
    libraryRoots,
    workbench,
    effectBroker,
    authorizeDatabaseMutation,
  });
  engine.registerHandler("library.rename", async (ctx) => {
    const { planId } = ctx.payload as { planId: string };
    const result = await renameOperations.execute(planId, false, ctx);
    if (result.status === "needs_review" || result.status === "metadata_pending")
      throw new AppError(
        ErrorCode.CONFLICT,
        renameRequiresMessage(planId, result.status === "metadata_pending"),
        409
      );
    return result;
  });
  engine.registerHandler("library.rename-recover", async (ctx) => {
    const { planId, actorUserId } = ctx.payload as { planId: string; actorUserId?: string };
    return renameOperations.recover(planId, ctx, actorUserId);
  });
  engine.registerHandler("library.rename-reconcile", async () => {
    await renameOperations.reconcileLeases();
    return { reconciled: true };
  });
  engine.registerHandler("library.rename-resume", async (ctx) => {
    const { planId } = ctx.payload as { planId: string };
    const result = await renameOperations.execute(planId, true, ctx);
    if (result.status !== "completed")
      throw new AppError(
        ErrorCode.CONFLICT,
        renameRemainsMessage(planId, result.status),
        409
      );
    return result;
  });
  const musicAlbumAcquisition = createMusicAlbumAcquisitionPorts(db, {
    musicLibraryRoot,
    authorizeWrite: authorizeFilesystemWrite,
    authorizeMutate: (transaction) => authorizeDatabaseMutation(transaction ?? db, "music.import.fulfill"),
    verifyTarget: (targetPath) => migrationExecution.verifyScopedTarget(targetPath),
    verifyImportResources: (resources) => migrationExecution.allowsScopedImportResources(resources),
    ...(options.ffprobeRunner ? { ffprobeRunner: options.ffprobeRunner } : {}),
  });
  const orchestrator = new AcquisitionOrchestrator({
    db,
    // MediaInfo naming tokens (Radarr/Sonarr "{MediaInfo Simple}"): probed only when a template uses them
    analyzeMedia: (filePath) => analyzeFile(filePath, options.ffprobeRunner),
    dialect: options.appConfig?.database?.driver === "postgres" ? "postgres" : "sqlite",
    // V3-C1: the external download dispatch requires a broker-minted ACQUISITION capability.
    acquisitionCapability: async (op, resourceRef, slotIdentity, releaseTitle) => {
      if (!(await migrationExecution.allowsDispatch(resourceRef, slotIdentity, releaseTitle)))
        return null;
      const grant = await effectBroker.authorize("ACQUISITION", op);
      return grant.granted ? grant.capability : null;
    },
    // Pure current-policy admission for budget reservation/prefetch; dispatch still mints once below.
    acquisitionPreflight: async (op, resourceRef, slotIdentity, releaseTitle) => {
      if (!(await migrationExecution.allowsDispatch(resourceRef, slotIdentity, releaseTitle)))
        return false;
      return (await mutationGuard.authorize(op, "acquire")).allowed;
    },
    filesystemWriteCapability: authorizeFilesystemWrite,
    // Music albums through indexers (Lidarr parity): wanted state + the journaled music import that
    // Soulseek transfers use, under the same write and mutation authority.
    musicAlbum: musicAlbumAcquisition,
    domainImportMetadataCapability: transaction => authorizeDatabaseMutation(transaction, "domain.import.complete"),
    domainImportStageRoot: path.join(dataDir, "staging", "domain-imports"),
    comicArchiveTool: archiveTool,
    bookImportMetadataCapability: (transaction) =>
      authorizeDatabaseMutation(transaction ?? db, "books.import.fulfill"),
    audiobookImportMetadataCapability: authorizeAudiobookMetadata,
    audiobookImportCompletion: async (transaction, grabId, planId) => {
      await completeAudiobookStaging(transaction, { grabId, planId }, authorizeAudiobookMetadata);
      // Ledger #286: an imported wish closes as filled in the same completion transaction. Import
      // recovery resolves the wish by its exact descriptor, so this never changes the admitted scope.
      const intent = await transaction
        .selectFrom("audiobook_acquisition_intents")
        .select("edition_identity_id")
        .where("grab_id", "=", grabId)
        .executeTakeFirst();
      if (intent) await settleAudiobookRepresentationWishes(transaction, intent.edition_identity_id);
    },
    ...(options.audiobookProbeRunner ? { audiobookProbeRunner: options.audiobookProbeRunner } : {}),
    verifyAudiobookDesiredScope: async (transaction, payload) => {
      if (payload.version !== 2 || !transaction.isTransaction) return false;
      try {
        const scope = await readAudiobookDesiredAcquisitionScope(
          transaction,
          payload.editionId,
          audiobookLibraryRoot
        );
        if (
          !scope ||
          scope.libraryRoot !== payload.libraryRoot ||
          scope.qualityProfileId !== payload.qualityProfileId ||
          JSON.stringify(scope.desiredAssignment) !== JSON.stringify(payload.desiredAssignment)
        )
          return false;
        await containWritablePath(
          payload.libraryRoot,
          workbenchRegisteredRoots.filter(
            (root) => root.kind === "library" && root.domain === "audiobook"
          )
        );
        return true;
      } catch {
        return false;
      }
    },
    resolveAudiobookIntent: (transaction, resourceRef, original) =>
      captureAudiobookAcquisitionTarget(
        transaction,
        resourceRef,
        audiobookLibraryRoot,
        async (trx) => {
          await requireAudiobookMetadata(authorizeAudiobookMetadata, trx);
        },
        {
          legacy: original?.version === 1,
          // import recovery keeps the original wish (or none); a new dispatch follows the open wish
          ...(original ? { representationWish: original.representationWish ?? null } : {}),
        }
      ),
    verifyTarget: (targetPath) => migrationExecution.verifyTarget(targetPath),
    verifyImportResources: (resources) => migrationExecution.allowsImportResources(resources),
    skipOccupiedPackEpisodes: () => migrationExecution.skipsOccupiedPackEpisodes(),
    keepsExistingCopy: (resourceRef, format, grab) =>
      migrationExecution.keepsExistingCopy(resourceRef, format, true, grab),
    allowsAdoptedPack: (resourceRef, pinnedEpisodeRefs) =>
      migrationExecution.allowsAdoptedPack(resourceRef, pinnedEpisodeRefs),
    verifyScopedTarget: (targetPath) => migrationExecution.verifyScopedTarget(targetPath),
    verifyScopedImportResources: (resources) =>
      migrationExecution.allowsScopedImportResources(resources),
    planner: indexerServices.planner,
    clientRouter,
    events,
    fetchReleaseFile: async (url, options) => {
      const indexer = await db
        .selectFrom("indexers")
        .selectAll()
        .where("id", "=", options.indexerId)
        .executeTakeFirst();
      const client = indexer ? await indexerServices.clientFor(indexer).catch(() => null) : null;
      if (client?.resolveDownload) {
        try {
          const resolved = await client.resolveDownload(url);
          return "content" in resolved ? resolved.content : resolved;
        } catch (err) {
          // Nothing but this indexer's own session can open the link: a download client cannot.
          return {
            rejected: `The indexer did not supply the release (${sanitizeForEgress((err as Error).message).value}); no torrent was added.`,
          };
        }
      }
      let response;
      try {
        response = await clientHttp.request(url, options.captureMagnet ? { redirect: "capture-magnet" } : {});
      } catch (err) {
        // The indexer answered with an error status: the download client would get the same answer.
        // Transport and policy failures still fall back to a client-side URL fetch.
        if (err instanceof HttpRequestError && err.statusCode !== undefined && err.statusCode >= 400)
          return { rejected: `The indexer refused the release download (HTTP ${err.statusCode}); no torrent was added.` };
        throw err;
      }
      const location = response.headers["location"];
      if (response.statusCode >= 300 && response.statusCode < 400) {
        if (options.captureMagnet && typeof location === "string" && /^magnet:/i.test(location))
          return { magnetUrl: location };
        if (typeof location !== "string" || location.trim() === "")
          return { rejected: "The torrent provider returned an empty redirect; no torrent was added." };
      }
      if (response.body.byteLength === 0)
        return { rejected: "The indexer returned an empty release file; no torrent was added." };
      return response.body;
    },
    resolveDownloadOutputPath: async (clientId, reportedPath) => {
      const row = await db
        .selectFrom("download_clients")
        .selectAll()
        .where("id", "=", clientId)
        .executeTakeFirst();
      if (!row) return null;
      const config = toClientConfig(row, secretBox);
      return new RemotePathMapper(
        importPathMappings(row.kind, config.settings)
      ).resolveContained(reportedPath);
    },
    libraryRoots: {
      ...libraryRoots,
      comic: comicLibraryRoot,
      book: bookLibraryRoot,
      audiobook: audiobookLibraryRoot,
      adult: adultLibraryRoot,
    },
    importPolicy: withImportFloor({ preferHardlink: true, allowReflink: true, allowMove: true }),
    // Book import remains file-first. Once its canonical Work exists, schedule one durable,
    // de-duplicated background enrichment job; the handler below uses the shared provider governor,
    // resilient cache/SWR and provenance layer rather than reaching Open Library directly.
    enqueueBookEnrichment: async (input) => {
      await engine.enqueue(
        "books.enrich",
        { ...input, provider: "openlibrary" },
        {
          idempotencyKey: `book-enrich:${input.workIdentityId}`,
          resourceRef: `book-work:${input.workIdentityId}`,
          workload: "enrichment",
          maxAttempts: 5,
        }
      );
    },
    recycleBin: guardedRecycle,
    prepareImportOutput: async ({ grabId, sourcePath, signal, onProgress, audiobookPlanId, assertActive }) => {
      if (audiobookPlanId) {
        if (!assertActive) throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.audio_recovery_requires_its_active_7211cf5a24"), 409);
        return recoverAudiobookStaging(db, {
          grabId, planId: audiobookPlanId, sourcePath, stagingRoot: path.join(dataDir, "staging", "unpack"),
        }, authorizeAudiobookMetadata, assertActive);
      }
      const prepared = await prepareImportOutput(sourcePath, {
        stagingRoot: path.join(dataDir, "staging", "unpack"),
        authorizeWrite: async () =>
          (await migrationExecution.partial()) ? null : authorizeFilesystemWrite(),
        externalTool: archiveTool,
        reservation: () =>
          UnpackOperationJournal.begin(db, {
            grabId,
            sourcePath,
            stagingRoot: path.join(dataDir, "staging", "unpack"),
            dialect: options.appConfig?.database?.driver === "postgres" ? "postgres" : "sqlite",
          }),
        ...(signal ? { signal } : {}),
        ...(onProgress
          ? {
              onProgress: (progress) =>
                onProgress(
                  progress.completedBytes,
                  progress.totalBytes || null,
                  `unpack:${progress.phase.toLowerCase()}`
                ),
            }
          : {}),
      });
      return {
        outputPath: prepared.outputPath,
        staged: prepared.staged,
        archives: prepared.archives.length,
        totalUncompressedBytes: prepared.totalUncompressedBytes,
        cleanup: () => cleanupPreparedImport(prepared, authorizeFilesystemWrite),
      };
    },
    // §30 pre-import payload gate. A payload that ships something a media library must never carry
    // fails CLOSED, and the offending files are quarantined with provenance so no retry or rescan can
    // import around the decision. Under Safe Mode / Observe no destructive capability is minted, so
    // the containment degrades to a recorded plan rather than a silent move.
    screenPayload: async ({ grabId, files }) => {
      const result = await scanPayload(files);
      if (!result.failClosed) return { failClosed: false, reason: null };
      const reason = result.denied.map((v) => `${path.basename(v.path)} — ${v.reason}`).join("; ");
      const grant = await effectBroker.authorize("FILESYSTEM_DESTRUCTIVE", "quarantine.payload");
      if (grant.granted) {
        await quarantine.quarantine(grant.capability, result.denied, {
          grabId,
          reason: "denied-payload",
        });
      }
      return { failClosed: true, reason };
    },
    loadPolicyForProfile: (profileId, policyDb = db) => loadPolicyById(policyDb, profileId),
    loadDefaultPolicy: (policyDb = db) => loadDefaultPolicy(policyDb),
    loadCurrentBookPolicy: (profileId) => loadPolicyById(db, profileId),
  });

  // naming template overrides imported by the migration center (app_settings "naming.*")
  // M31: load the configurable resource policy from app_settings into the governor.
  const reloadResourcePolicy = async (): Promise<void> => {
    const row = await db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "resource.policy")
      .executeTakeFirst();
    if (row?.value) {
      try {
        governor.setPolicy(JSON.parse(row.value) as Partial<ResourcePolicy>);
      } catch {
        // malformed stored policy → keep defaults
      }
    }
  };
  const reloadNaming = async (): Promise<void> => {
    const rows = await db
      .selectFrom("app_settings")
      .selectAll()
      .where("key", "like", "naming.%")
      .execute();
    if (rows.length === 0) return;
    // NamingEngine compiles templates at RENDER time — validate every override now so a bad
    // import can never fail an actual import later. Invalid overrides are rejected loudly.
    const DOMAIN_FOR_KEY: Record<string, "movie" | "episode" | "music" | "book"> = {
      movieFile: "movie",
      movieFolder: "movie",
      episodeFile: "episode",
      dailyEpisodeFile: "episode",
      animeEpisodeFile: "episode",
      seriesFolder: "episode",
      seasonFolder: "episode",
      specialsFolder: "episode",
      artistFolder: "music",
      albumFolder: "music",
      trackFile: "music",
      multiDiscTrackFile: "music",
      authorFolder: "book",
      bookFile: "book",
    };
    const templates: Record<string, string> = {};
    const options = namingOptionsFromSettings(rows);
    const colonKeys: readonly string[] = [...Object.values(NAMING_COLON_KEYS), NAMING_MULTI_EPISODE_KEY];
    for (const row of rows) {
      if (colonKeys.includes(row.key)) continue;
      const key = row.key.slice("naming.".length);
      const domain = DOMAIN_FOR_KEY[key];
      const check = domain
        ? NamingEngine.validate(row.value, domain)
        : { valid: false, unknownTokens: [] };
      if (check.valid && (domain !== "book" || bookNamingTemplateSchema.safeParse(row.value).success)) {
        templates[key] = row.value;
      } else {
        await events.append("naming.override.rejected", {
          payload: { key: row.key, template: row.value, unknownTokens: check.unknownTokens },
        });
      }
    }
    if (Object.keys(templates).length > 0 || options.colon?.movie || options.colon?.episode || options.multiEpisodeStyle) {
      orchestrator.setNamingEngine(new NamingEngine({ templates, ...options }));
    }
  };

  // prepare indexer clients before planner use (definition protocol needs async resolution)
  const prepareIndexers = async (): Promise<void> => {
    const rows = await db.selectFrom("indexers").selectAll().where("enabled", "=", 1).execute();
    for (const row of rows) await indexerServices.clientFor(row).catch(() => undefined);
  };

  const hunt = new HuntEngine(db, {
    ...createRuntimeHuntCallbacks({db,orchestrator,prepareIndexers,authorizeAudiobookMetadata,authorizeDatabaseMutation}),
    queueDepth: () => reachableDownloadQueueDepth(db),
  });

  // -- built-in job catalog --------------------------------------------------
  engine.registerHandler("sessions.cleanup", async (ctx) => {
    const removed = await deleteExpiredSessions(db);
    await events.append("sessions.cleaned", {
      correlationId: ctx.correlationId,
      jobId: ctx.jobId,
      payload: { removed },
    });
    return { removed };
  });

  // P0E — observed queue + client health from evidence (read-only against every enabled client).
  engine.registerHandler("downloads.observe", async (ctx) => {
    const observations = await observeDownloadClients(db, clientRegistry, secretBox, {
      signal: ctx.signal,
      safeMessage: (error, config) => {
        const raw = error instanceof Error ? error.message : String(error);
        let message = raw;
        for (const secret of [config.password, config.apiKey]) {
          if (secret && secret.length >= 4) message = message.split(secret).join("•••");
        }
        return message.slice(0, 500);
      },
    });
    // Observe denies downloads.poll, so close answered download failures here as well: this only
    // resolves Attention items and touches no download, file or client.
    const recoveredFailures = await recoverSupersededDownloadFailures(db, attention).catch(() => 0);
    return {
      recoveredFailures,
      clients: observations.length,
      healthy: observations.filter((o) => o.state === "healthy").length,
      failed: observations.filter((o) => o.state === "failed").length,
      jobs: observations.reduce((n, o) => n + o.jobs, 0),
      observations,
    };
  });

  // A failed import journal retries the same import after a minute, then after two (3 attempts).
  const enqueueGrabImport = (grabId: string, correlationId: string) =>
    engine.enqueue(
      "import.grab",
      { grabId },
      { idempotencyKey: `import:${grabId}`, correlationId, backoffBaseMs: 60_000 }
    );
  const downloadProgressThrottle = new DownloadProgressThrottle();
  engine.registerHandler("downloads.poll", async (ctx) => {
    // A2: a client/poll failure must not stop the completed-grab reconciler below.
    let pollError: unknown = null;
    const outcomes = await poller.pollOnce().catch((error: unknown) => {
      pollError = error;
      return [];
    });
    const grabIds = outcomes.map((outcome) => outcome.grabId);
    const grabRows = grabIds.length
      ? await db
          .selectFrom("grabs")
          .select(["id", "resource_ref", "correlation_id", "release_title"])
          .where("id", "in", grabIds)
          .execute()
      : [];
    const grabsById = new Map(grabRows.map((grab) => [grab.id, grab]));
    let outcomeFailures = 0;
    for (const outcome of outcomes) {
      const grab = grabsById.get(outcome.grabId);
      // A2: each outcome is independent — one throwing event/enqueue/attention write never drops
      // the rest; a lost import enqueue is re-derived by the reconciler below.
      try {
        if (outcome.reviewRequired) await attention.raise({
          fingerprint: `download:operational-hold:${outcome.grabId}`, kind: "download-reconciliation", severity: "warning",
          title: `${grab?.release_title ?? "Download"} needs connection review`,
          detail: "The client or external completion evidence has been unavailable for at least seven days. Check the client connection and original download before choosing a recovery action. The original grab remains reserved.",
          source: "download-recovery", affected: { grabId: outcome.grabId,
            resourceRef: grab?.resource_ref ?? null, correlationId: grab?.correlation_id ?? null }, actions: ["resolve"],
        });
        if (outcome.transition === "none") continue;
        if (outcome.transition === "completed") {
          // enqueue BEFORE the event: the import is the durable obligation, the event is history
          await enqueueGrabImport(outcome.grabId, grab?.correlation_id ?? ctx.correlationId);
        }
        const progressEvent = {
          correlationId: grab?.correlation_id ?? ctx.correlationId,
          jobId: ctx.jobId,
          resourceRef: grab?.resource_ref ?? `grab:${outcome.grabId}`,
          payload: outcome,
        };
        if (outcome.transition === "completed" || outcome.transition === "failed")
          downloadProgressThrottle.forget(outcome.grabId);
        // A16: progress is live-only (SSE) except a bounded, throttled history.
        if (
          outcome.transition === "progress" &&
          !downloadProgressThrottle.shouldPersist(outcome.grabId, outcome.progress)
        )
          events.publishTransient(`download.${outcome.transition}`, progressEvent);
        else await events.append(`download.${outcome.transition}`, progressEvent);
        if (outcome.transition === "failed") {
          const reason = outcome.reason ?? "download_failed";
          await attention.raise({
            fingerprint: `activity:grab:${outcome.grabId}:${reason}`,
            kind:
              reason === "stalled"
                ? "download-stalled"
                : reason.includes("unprovable")
                  ? "download-reconciliation"
                  : "download-failed",
            severity: reason.includes("unprovable") ? "critical" : "warning",
            title:
              reason === "stalled"
                ? `${grab?.release_title ?? "Download"} stalled`
                : reason.includes("unprovable")
                  ? `${grab?.release_title ?? "Download"} requires reconciliation`
                  : `${grab?.release_title ?? "Download"} failed`,
            detail: downloadFailureText(reason),
            source: "download-recovery",
            affected: {
              activityId: `grab:${outcome.grabId}`,
              grabId: outcome.grabId,
              resourceRef: grab?.resource_ref ?? null,
              correlationId: grab?.correlation_id ?? null,
            },
            actions: ["resolve"],
          });
          // FE069: opt-in automatic replacement; the job itself is guarded as an acquisition
          // Radarr/Sonarr "Redownload failed": a failure the client reported, per library, opt-in
          if (
            (reason === "stalled" && (await stallAutoReplaceEnabled(db))) ||
            (reason === REDOWNLOAD_FAILURE_REASON && (await redownloadFailedApplies(db, grab?.resource_ref)))
          )
            await engine.enqueue("downloads.stall-replace", { grabId: outcome.grabId }, {
              idempotencyKey: `stall-replace:${outcome.grabId}`,
              correlationId: grab?.correlation_id ?? ctx.correlationId,
              ...(grab?.resource_ref ? { resourceRef: grab.resource_ref } : {}),
            });
        }
      } catch (error) {
        outcomeFailures++;
        // Bounded diagnostics: at most OUTCOME_FAILURE_EVENTS per run, and only an error CODE/name
        // (never the message, which may echo client URLs or credentials).
        if (outcomeFailures <= OUTCOME_FAILURE_EVENTS)
          await events
            .append("download.outcome_failed", {
              correlationId: grab?.correlation_id ?? ctx.correlationId,
              jobId: ctx.jobId,
              resourceRef: grab?.resource_ref ?? `grab:${outcome.grabId}`,
              payload: {
                grabId: outcome.grabId,
                transition: outcome.transition,
                code: errorCode(error),
              },
            })
            .catch(() => undefined);
      }
    }
    // A2: re-derive lost imports from durable state (crash between the poller's `completed` commit
    // and the enqueue, a suppressed/exhausted import job). Same idempotency key — never a duplicate.
    const reconciled = await reconcileCompletedGrabImports(db, enqueueGrabImport).catch(() => ({
      enqueued: [] as string[],
      failed: [{ grabId: "*", error: "reconcile query failed" }],
    }));
    // A failure the same title and version has since been imported past no longer needs attention.
    await recoverSupersededDownloadFailures(db, attention).catch(() => 0);
    if (pollError) throw pollError;
    return {
      checked: outcomes.length,
      ...(outcomeFailures ? { outcomeFailures } : {}),
      ...(reconciled.enqueued.length ? { importsReconciled: reconciled.enqueued.length } : {}),
      ...(reconciled.failed.length ? { reconcileFailures: reconciled.failed.length } : {}),
    };
  });

  // FE069: stop a stalled download, keep its release out, and search for the next good one.
  engine.registerHandler("downloads.stall-replace", async (ctx) => {
    const { grabId } = ctx.payload as { grabId: string };
    return replaceStalledDownload(db, grabId, {
      recovery,
      pause: (id) => pauseStalledClientJob(db, id, { clientRegistry, effectBroker, secretBox }),
      enqueueSearch: async ({ resourceRef, representationSlot, grabId: stalledGrabId }, tx) =>
        (await engine.enqueueInTransaction(
          tx,
          "acquire.search",
          { resourceRef, ...(representationSlot ? { representationSlot } : {}) },
          { resourceRef, correlationId: ctx.correlationId, idempotencyKey: `stall-replace-search:${stalledGrabId}` }
        )).id,
      log: async (payload, resourceRef) => {
        await events.append("download.stall_replaced", { correlationId: ctx.correlationId, jobId: ctx.jobId, resourceRef, payload });
      },
    });
  });

  // M-slskd: acquire a music album via Soulseek/slskd (search → decision → transfer → journaled
  // import). Gated by the central mutation boundary like every other acquisition.
  engine.registerHandler("music.import-continue", (ctx) => continueMusicImport(db,
    { authorizeDatabaseMutation, effectBroker, soulseek, engine, events,
      verifyTarget: (targetPath) => migrationExecution.verifyScopedTarget(targetPath),
      verifyImportResources: (resources) =>
        migrationExecution.allowsScopedImportResources(resources),
    }, ctx));
  engine.registerHandler("music.rendition.acquire", (ctx) => executeMusicRenditionAcquisition(db,
    { authorizeDatabaseMutation, soulseek, engine, events,
      authorizeAcquisition: async (connection) => {
        const grant = await effectBrokerForDatabase(connection).authorize("ACQUISITION", "music.rendition.acquire");
        return grant.granted ? grant.capability : null;
      },
    }, ctx));
  engine.registerHandler("music.rendition.desired.acquire", (ctx) =>
    executeMusicRenditionDesiredAcquisition(
      db,
      {
        authorizeDatabaseMutation,
        soulseek,
        engine,
        events,
        authorizeAcquisition: async (connection) => {
          const grant = await effectBrokerForDatabase(connection).authorize(
            "ACQUISITION",
            "music.rendition.desired.acquire"
          );
          return grant.granted ? grant.capability : null;
        },
      },
      ctx
    )
  );
  engine.registerHandler("soulseek.acquire", async (ctx) => {
    const { albumIdentityId } = ctx.payload as { albumIdentityId: string };
    const resourceRef = `album:${albumIdentityId}`;
    const blocked = await acquisitionExclusions.find({ resourceRef });
    if (blocked) {
      const reason = `acquisition blocked by ${blocked.kind} ${blocked.id} (${blocked.reason})`;
      await events.append("acquire.suppressed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { reason, exclusionId: blocked.id, scopeType: blocked.scopeType, source: "slskd" },
      });
      return { status: "blocked" as const, reason, reasonMessage: successDescriptor(blocked.kind === "exclusion" ? "successMessage.command.exclusion" : "successMessage.command.tombstone", { apiValue0: blocked.id, apiValue1: blocked.reason }), fulfilledTracks: 0, winnerUsername: null };
    }
    const acq = await mutationGuard.authorize("soulseek.acquire", "acquire");
    if (!acq.allowed) {
      await events.append("acquire.suppressed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { reason: acq.reason, mode: acq.mode, source: "slskd" },
      });
      return { status: "suppressed", reason: acq.reason, ...( acq.reasonMessage ? { reasonMessage: acq.reasonMessage } : {}) };
    }
    const assertActive = async () => {
      if (!ctx.assertActive) throw new Error("Music acquisition requires current job execution authority");
      await ctx.assertActive();
      const current = await mutationGuard.authorize("soulseek.acquire", "acquire");
      if (!current.allowed) throw new Error(current.reason ?? "Music acquisition is currently disabled");
    };
    const assertTransactionActive = async (trx: Db) => {
      if (!ctx.assertActive) throw new Error("Music acquisition requires current job execution authority");
      await ctx.assertActive(trx);
      const current = await createMutationGuard(trx).authorize("soulseek.acquire", "acquire");
      if (!current.allowed) throw new Error(current.reason ?? "Music acquisition is currently disabled");
    };
    const result = await soulseek.acquireAlbum({ albumIdentityId, resourceRef, assertActive,
      assertTransactionActive, executionOwnerId: `job:${ctx.jobId}`, signal: ctx.signal });
    await events.append(`soulseek.${result.status}`, {
      correlationId: ctx.correlationId,
      resourceRef,
      payload: {
        fulfilledTracks: result.fulfilledTracks,
        winner: result.winnerUsername,
        reason: result.reason,
      },
    });
    return result;
  });

  /**
   * The post-import plan for files an import placed (TODO 209/212/213): the built-in processors and
   * the owner-installed plugins, with every processor failure recorded as an event. Shared by grab
   * imports and direct imports (podcast episodes, periodical issues, creator media).
   */
  const planImportFollowUps = async (
    ctx: JobContext,
    importedFiles: readonly string[],
    torrent: Awaited<ReturnType<typeof completedTorrentOf>> | null,
    source: Record<string, string>
  ) => {
    const postImportContext = {
      importedFiles,
      handoff: await postImportHandoffPaths(db, importedFiles),
      integrations: await postImportIntegrations(db, secretBox),
      partialMigration: await migrationExecution.partial(),
    };
    // cross-seed (optional) gets only the infohash of a torrent Mediarr grabbed itself; it is
    // handed to the built-in processors only, never to owner-installed plugins.
    const plan = planPostImport({ ...postImportContext, torrent }, BUILT_IN_POST_PROCESSORS);
    // owner-installed plugins (TODO 212/213) plan in isolated processes; their steps are
    // validated against what the built-ins may plan before anything is enqueued
    try {
      const pluginFiles = await discoverPluginFiles(options.appConfig?.pluginDir);
      if (pluginFiles.length > 0) {
        const external = await planExternalPostImport(postImportContext, pluginFiles);
        plan.steps.push(...external.steps);
        plan.failed.push(...external.failed);
      }
    } catch (error) {
      // the import already succeeded; a plugin host failure never undoes or fails it
      plan.failed.push({
        processor: "plugin-host",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    for (const failure of plan.failed) {
      await events.append("postprocessor.failed", {
        correlationId: ctx.correlationId,
        payload: { processor: failure.processor, error: failure.error.slice(0, 300), ...source },
      });
    }
    return plan;
  };

  /**
   * Media Truth, Tdarr, media-server and reader-library follow-ups for an import that did not run
   * through a grab (audit 2026-12-24, finding 3). Bookkeeping around a finished import: a failure
   * here is recorded and never fails the import itself.
   */
  const runDirectPostImport = async (ctx: JobContext, resourceRef: string, files: readonly (string | null | undefined)[]) => {
    try {
      const present = await presentImportedPaths(db, files.filter((file): file is string => typeof file === "string"));
      if (present.length === 0) return { dispatched: false };
      const plan = await planImportFollowUps(ctx, present, null, { resourceRef });
      return await dispatchDirectPostImport(ctx, engine, { resourceRef }, plan);
    } catch (error) {
      ctx.signal.throwIfAborted();
      await events.append("postprocessor.failed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { processor: "post-import-dispatch", error: (error instanceof Error ? error.message : String(error)).slice(0, 300) },
      });
      return { dispatched: false };
    }
  };

  engine.registerHandler("import.grab", async (ctx) => {
    const { grabId } = ctx.payload as { grabId: string };
    // C1/B6: importing places files (a filesystem side effect). Under the deny-all (Observe) profile
    // it is suppressed entirely; under Safe Mode the import proceeds but the DESTRUCTIVE upgrade-
    // replace recycle is withheld (allowDestructive=false → old file kept, reconciliation flagged).
    const mutate = await mutationGuard.authorize("import.grab", "mutate");
    const suppressedKey = `import.suppressed|${ctx.jobId}`;
    if (!mutate.allowed) {
      const folded = denials.observe(suppressedKey, `${mutate.mode}|${mutate.reason}`);
      if (folded.record)
        await events.append("import.suppressed", {
          correlationId: ctx.correlationId,
          resourceRef: `grab:${grabId}`,
          payload: { reason: mutate.reason, mode: mutate.mode },
        });
      // A2: defer, never "succeed" — a succeeded suppression orphaned the completed grab.
      throw new JobDeferredError(
        new Date(Date.now() + SUPPRESSED_DEFER_MS).toISOString(),
        `import suppressed: ${mutate.reason}`
      );
    }
    // the deferred job finally runs: its suppression state ends (a later denial records again)
    denials.clear(suppressedKey);
    if (!(await verifyCaptainPilotGrab(db, clientRouter, grabId, options.appConfig?.captainPilotWrites === true)))
      throw new JobDeferredError(
        new Date(Date.now() + SUPPRESSED_DEFER_MS).toISOString(),
        "Scoped Deluge pilot ownership could not be verified."
      );
    const allowDestructive = await mutationGuard.allowsDestructive("import.upgrade-replace");
    let result: Awaited<ReturnType<typeof orchestrator.importCompleted>>;
    try {
      result = await orchestrator.importCompleted(grabId, {
        allowDestructive,
        jobId: ctx.jobId,
        ...(ctx.assertActive ? { assertActive: ctx.assertActive } : {}),
        signal: ctx.signal,
        onProgress: (current, total, phase) => ctx.setProgress(current, total, "bytes", phase),
      });
    } catch (error) {
      // A deploy is a resumable interruption, not evidence of a damaged unpack.
      // Cancellation, timeout and genuine import failures retain their review fence.
      if (!(ctx.signal.reason instanceof EngineStoppingError))
        await UnpackOperationJournal.retainForReview(
          db,
          grabId,
          error instanceof Error ? error.message : String(error)
        );
      throw error;
    }
    // The journal failed while the grab stayed active. Earlier attempts retry the same import with
    // the job's backoff; the last one fails the grab, which blocklists this exact release. A storage
    // problem says nothing about the release: the download is kept and tried until the storage works.
    let retriesExhausted: number | null = null;
    if (result.status === "failed" && result.retryable) {
      const attempt = ctx.attempt ?? 1;
      const maxAttempts = ctx.maxAttempts ?? 1;
      const title =
        (await db.selectFrom("grabs").select("release_title").where("id", "=", grabId).executeTakeFirst())
          ?.release_title ?? "Download";
      const storage = attempt >= maxAttempts && isStorageProblem(result.reason);
      if (attempt < maxAttempts || storage) {
        await attention.raise({
          fingerprint: `activity:grab:${grabId}:import-retrying`,
          kind: "import-failed",
          severity: "warning",
          title: `${title} import failed; retrying automatically`,
          detail: `${result.reason ?? "import failed"}

${storage
  ? `The library or download storage refuses this import. The download is kept, nothing is blocklisted, and Mediarr tries again every ${STORAGE_RETRY_MS / 60_000} minutes until the storage works.`
  : `Mediarr retries this import automatically (attempt ${attempt} of ${maxAttempts} failed).`}`,
          source: "import-recovery",
          affected: { activityId: `grab:${grabId}`, grabId, planId: result.planId },
          actions: ["resolve"],
        });
        if (storage)
          throw new JobDeferredError(
            new Date(Date.now() + STORAGE_RETRY_MS).toISOString(),
            `import waits for storage: ${result.reason ?? "import failed"}`
          );
        throw new Error(`import attempt ${attempt} of ${maxAttempts} failed: ${result.reason ?? "import failed"}`);
      }
      await orchestrator.failGrabImport(
        grabId,
        `${result.reason ?? "import failed"} (after ${maxAttempts} attempts)`
      );
      retriesExhausted = maxAttempts;
    }
    // the retried import has ended: no stale "retrying" notice stays behind
    const retrying = await db.selectFrom("attention_incidents").select("id")
      .where("fingerprint", "=", `activity:grab:${grabId}:import-retrying`)
      .where("state", "in", ["open", "snoozed"]).execute();
    for (const incident of retrying) await attention.resolve(incident.id);
    if (result.status === "failed" || result.status === "needs_review") {
      await UnpackOperationJournal.retainForReview(db, grabId, result.reason ?? result.status);
    }
    const postImportFiles = result.status === "imported"
      ? result.importedFiles.length > 0 ? result.importedFiles : await recoveredPostImportPaths(db, grabId, result.planId)
      : [];
    if (result.status === "imported" && postImportFiles.length > 0) {
      // post-processors (TODO 209): Media Truth analysis, Tdarr scan, media-server refresh. Each
      // plans durable steps; one that throws is skipped and never affects the import.
      const plan = await planImportFollowUps(
        ctx,
        postImportFiles,
        await completedTorrentOf(db, clientRegistry, grabId),
        { grabId }
      );
      await dispatchPostImport(ctx, engine, grabId, result.planId, plan);
      // New video files get their subtitles now, not when the sweep reaches them (audit finding 1).
      await queueImportSubtitleSearchSafely(ctx, { paths: postImportFiles }, `grab:${grabId}:${result.planId ?? "none"}`);
    }
    if (result.status === "imported") {
      // Radarr/Sonarr "category after import": the finished torrent keeps seeding under its own label.
      const moved = await applyImportedCategory({
        db,
        adapterFor: (kind) => {
          try {
            return clientRegistry.get(kind);
          } catch {
            return null;
          }
        },
        configFor: (client) => toClientConfig(client, secretBox),
        authorize: async () => {
          const grant = await effectBroker.authorize("EXTERNAL_MUTATION", "download.setCategory");
          return grant.granted ? grant.capability : null;
        },
      }, grabId).catch((error: unknown) => ({ status: "failed" as const, clientId: "", reason: String(error).slice(0, 300) }));
      if (moved.status !== "skipped")
        await events.append(moved.status === "applied" ? "download.category-moved" : "download.category-move-failed", {
          correlationId: ctx.correlationId,
          payload: { grabId, ...moved },
        });
    }
    if (result.status === "failed" || result.status === "needs_review") {
      const grab = await db
        .selectFrom("grabs")
        .select([
          "resource_ref",
          "correlation_id",
          "release_title",
          "indexer_id",
          "representation_slot_key",
        ])
        .where("id", "=", grabId)
        .executeTakeFirst();
      // §28 — record the failure against the EXACT release and derive an evidence-backed action.
      // Strikes never accrue to a release group or an indexer: one bad release says nothing about a
      // publisher's other work, and banning the group quietly starves the library.
      // A review hold is operational uncertainty, not evidence against the selected release.
      // Preserve its recovery budget until the current source/ownership is reconciled.
      const recoveryDecision = result.status === "failed" ? await recovery
        .recordFailure({
          releaseTitle: grab?.release_title ?? "unknown release",
          indexerId: grab?.indexer_id ?? null,
          resourceRef: grab?.resource_ref ?? null,
          reason: result.reason ?? result.status,
        })
        .then(async (decision) => {
          // §21 — when the recommendation is to find a DIFFERENT release, schedule that with bounded
          // attempts and backoff. On exhaustion nothing is rescheduled: the loop stops and the
          // Attention incident below is what a human acts on.
          if (decision.action === "re-hunt" && grab?.resource_ref) {
            const scheduled = await recovery
              .scheduleRehunt({
                resourceRef: grab.resource_ref,
                representation: grab.representation_slot_key ?? null,
                reason: result.reason ?? result.status,
                category: decision.category,
              })
              .catch(() => null);
            if (scheduled?.exhausted) {
              await attention.raise({
                fingerprint: `recovery:exhausted:${grab.resource_ref}`,
                kind: "import-reconciliation",
                severity: "critical",
                title: `Recovery exhausted for ${grab.release_title}`,
                explanation: {
                  what: "Automatic recovery gave up on this item.",
                  why: "Every re-Hunt attempt failed to produce an importable release.",
                  impact: "Mediarr no longer retries this item automatically, so it stays missing.",
                  dataSafety: "No library files were changed by the failed attempts.",
                  attempted: `Mediarr re-Hunted ${scheduled.attempts} times and stopped to avoid a loop.`,
                  recommended:
                    "Fix the underlying cause (indexers, quality policy or identity), then search manually.",
                },
                detail: `${scheduled.attempts} re-Hunt attempts were made and none succeeded. Automatic retrying has STOPPED so this does not loop; the underlying problem needs a decision.`,
                source: "recovery",
                affected: [grab.resource_ref],
                actions: ["snooze", "resolve"],
              });
            }
          }
          return decision;
        })
        .catch(() => null) : null;
      await attention.raise({
        fingerprint: `activity:grab:${grabId}:import-${result.status}`,
        kind: result.reason?.startsWith("unpack_")
          ? result.status === "needs_review"
            ? "unpack-reconciliation"
            : "unsafe-archive"
          : result.status === "needs_review"
            ? "import-reconciliation"
            : "import-failed",
        severity: result.status === "needs_review" ? "critical" : "warning",
        title: `${grab?.release_title ?? "Download"} import ${result.status === "needs_review" ? "requires review" : "failed"}`,
        detail: await importFailureDetail(db, grabId, result, recoveryDecision, retriesExhausted),
        source: "import-recovery",
        affected: {
          activityId: `grab:${grabId}`,
          grabId,
          resourceRef: grab?.resource_ref ?? null,
          correlationId: grab?.correlation_id ?? null,
          planId: result.planId,
        },
        actions: ["resolve"],
      });
    }
    return result;
  });

  engine.registerHandler("music.dedup-scan", async (ctx) => {
    const { continueJobId, requestedBy } = ctx.payload as {
      continueJobId?: string;
      requestedBy?: string;
    };
    await assertMusicDuplicateAccess(db, workbenchRegisteredRoots, requestedBy, {
      root: musicLibraryRoot,
    });
    const previous = continueJobId ? await loadDedupScan(db, continueJobId) : null;
    if (previous) {
      await db
        .transaction()
        .execute((trx) =>
          recordDuplicatePrivacy(trx, workbenchRegisteredRoots, {
            id: ctx.jobId,
            correlationId: ctx.correlationId,
            plan: { id: continueJobId, report: previous },
          })
        );
      if (await isPrivateCorrelation(db, ctx.correlationId))
        privateCorrelations.remember(ctx.correlationId);
      await assertMusicDuplicateAccess(db, workbenchRegisteredRoots, requestedBy, {
        id: continueJobId,
        report: previous,
      });
    }
    const visible = async (evidence: unknown) => {
      try {
        const privateRow = await assertMusicDuplicateAccess(
          db,
          workbenchRegisteredRoots,
          requestedBy,
          evidence
        );
        if (privateRow) {
          await db.transaction().execute(async (trx) => {
            await registerPrivacyCorrelation(trx, ctx.jobId, "adult");
            await registerPrivacyCorrelation(trx, ctx.correlationId, "adult");
          });
          privateCorrelations.remember(ctx.correlationId);
        }
        return true;
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 404) return false;
        throw error;
      }
    };
    await ctx.setPhase("Comparing complete music file contents");
    return scanMusicDuplicates(
      db,
      musicLibraryRoot,
      previous,
      ctx.signal,
      async (checked) => {
        await ctx.setProgress(checked, null, "files");
      },
      visible
    );
  });
  engine.registerHandler(
    "music.dedup-execute",
    async (ctx) => {
      const { planId, revision, finalize, requestedBy } = ctx.payload as {
        planId: string;
        revision: string;
        finalize: boolean;
        requestedBy?: string;
      };
      const assertCurrent = async () => {
        const row = await db
          .selectFrom("import_plans")
          .select(["id", "plan", "correlation_id"])
          .where("id", "=", planId)
          .executeTakeFirst();
        const plan = row ? (JSON.parse(row.plan) as MusicDedupPlan) : null;
        if (
          !plan ||
          plan.kind !== "music-dedup" ||
          plan.version !== 1 ||
          plan.root !== musicLibraryRoot ||
          integrityDuplicateChild(row!.correlation_id)
        )
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.deduplication_plan_not_found_3b9c54f6fb"),
            404
          );
        await db
          .transaction()
          .execute((trx) =>
            recordDuplicatePrivacy(trx, workbenchRegisteredRoots, {
              id: plan.id,
              correlationId: ctx.correlationId,
              plan,
            })
          );
        if (await isPrivateCorrelation(db, ctx.correlationId))
          privateCorrelations.remember(ctx.correlationId);
        await assertMusicDuplicateAccess(db, workbenchRegisteredRoots, requestedBy, {
          ...row,
          plan,
        });
      };
      await assertCurrent();
      const executor = new MusicDedupExecutor(db, {
        ...musicDedupOptions,
        authorizeWrite: async () => {
          if (!ctx.assertActive) return null;
          await ctx.assertActive();
          const capability = await musicDedupOptions.authorizeWrite();
          await ctx.assertActive();
          await assertCurrent();
          ctx.signal.throwIfAborted();
          return capability;
        },
      });
      const report = finalize
        ? await executor.finalize(planId, revision)
        : await executor.execute(planId, revision);
      if (report.status === "completed") {
        const row = await db
          .selectFrom("import_plans")
          .select("plan")
          .where("id", "=", planId)
          .executeTakeFirstOrThrow();
        const plan = JSON.parse(row.plan) as MusicDedupPlan;
        for (const member of [plan.canonical, plan.duplicate]) {
          const current = await statIdentity(member.path);
          // Keep album/track mappings and paths intact; refresh only observed physical identity.
          await db.transaction().execute(async (tx) => {
            await tx
              .updateTable("file_assets")
              .set({
                device_id: current.deviceId,
                inode: current.inode,
                link_count: current.linkCount,
                size_bytes: current.sizeBytes,
                mtime: current.mtime,
                updated_at: new Date().toISOString(),
              })
              .where("id", "=", member.assetId)
              .where("path", "=", member.path)
              .execute();
            await tx
              .updateTable("ownership_claims")
              .set({ active: 0, removed_at: new Date().toISOString() })
              .where("owner_kind", "=", "library")
              .where("owner_ref", "=", member.assetId)
              .execute();
            await new OwnershipGraph(tx).ingestLibraryFile(member.assetId, member.path);
          });
        }
      }
      await events.append("music.deduplication.finished", {
        correlationId: ctx.correlationId,
        jobId: ctx.jobId,
        payload: report,
      });
      return report;
    },
    { concurrency: 1 }
  );
  engine.registerHandler("hunt.tick", async (ctx) => {
    // Books and audiobooks get their built-in "Missing …" campaign once something is wanted, as
    // comics do on adoption (audit 2026-12-24, finding 5). Seeding never fails the tick itself.
    await ensureLibraryHuntCampaigns(db, hunt).catch(async (error: unknown) => {
      ctx.signal.throwIfAborted();
      await events.append("hunt.campaign-seed-failed", {
        correlationId: ctx.correlationId,
        payload: { reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) },
      });
    });
    return hunt.tick(ctx.signal);
  });
  engine.registerHandler("series.search", (ctx) => seriesSearch.dispatch(ctx));
  // Series library import (owner decision 2026-12-16): preview maps a show folder's files to
  // episodes; apply registers the approved files in place through the canonical registration fence.
  engine.registerHandler("library.import-series-folder", (ctx) =>
    runSeriesFolderImport(
      {
        db,
        roots: () => workbenchRegisteredRoots,
        orchestrator,
        authorizeRegistration: (trx) => authorizeDatabaseMutation(trx, "workbench.video.register"),
      },
      ctx
    )
  );
  engine.registerHandler("series.search-recover", (ctx) => seriesSearch.recover(ctx));

  // Series structure (master TODO 077/082/083): a series added from TMDB gets its seasons and
  // episodes from TMDB in a durable, governor-paced job; monitoring follows the chosen mode.
  // Existing identities and monitoring are kept; provider metadata is refreshed with lock protection.
  engine.registerHandler("series.sync-episodes", async (ctx) => {
    const { seriesId, tmdbId, monitorMode, monitorSpecials } = ctx.payload as {
      seriesId: string;
      tmdbId: string;
      monitorMode?: SeriesMonitorMode;
      monitorSpecials?: boolean;
    };
    const seriesRow = await db
      .selectFrom("series")
      .select("monitor_policy")
      .where("identity_id", "=", seriesId)
      .executeTakeFirst();
    if (!seriesRow) return { skipped: "series removed" };
    let storedMode: SeriesMonitorMode | undefined;
    let storedSpecials: boolean | undefined;
    let storedSeasons: Set<number> | undefined;
    try {
      const policy = JSON.parse(seriesRow.monitor_policy ?? "{}") as {
        monitorMode?: unknown;
        monitorSpecials?: unknown;
        seasonNumbers?: unknown;
      };
      const candidate = storedSeriesMonitorModeSchema.safeParse(policy.monitorMode);
      if (candidate.success) storedMode = candidate.data;
      if (typeof policy.monitorSpecials === "boolean") storedSpecials = policy.monitorSpecials;
      if (
        Array.isArray(policy.seasonNumbers) &&
        policy.seasonNumbers.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 999)
      )
        storedSeasons = new Set(policy.seasonNumbers as number[]);
    } catch {
      /* legacy policy: use the job's mode */
    }
    const authorizeEpisodeMetadata = async (trx: Db) => {
      if (!ctx.assertActive) throw new Error("Episode provider binding requires a current execution fence");
      await ctx.assertActive(trx);
      ctx.signal.throwIfAborted();
      // Read-class metadata jobs can persist only their own verified catalog evidence.
      const grant = await effectBrokerForDatabase(trx).authorize("EXTERNAL_READ", "series.sync-episodes");
      if (!grant.granted)
        throw new JobDeferredError(
          new Date(Date.now() + SUPPRESSED_DEFER_MS).toISOString(),
          "Episode metadata binding is held by the current runtime mode"
        );
    };
    // A TMDB title match that TheTVDB contradicts (or cannot confirm) is held for the operator's
    // review: the job finishes, one Attention item names the series, and it clears after a sync
    // that passes. Retrying hourly cannot change the answer and only fills the failed-jobs list.
    const identityReviewFingerprint = `series-identity-review:${seriesId}`;
    let structure: Awaited<ReturnType<typeof loadSeriesSyncStructure>>;
    try {
      structure = await loadSeriesSyncStructure(db, seriesId, tmdbId, {
        readTmdb: (id) =>
          metadataGovernor.schedule("tmdb", "background", () => tmdb.seriesStructure(id, ctx.signal), ctx.signal),
        readByTvdb: (id) =>
          metadataGovernor.schedule("tmdb", "background", () => tmdb.seriesStructureByTvdb(id, ctx.signal), ctx.signal),
        readSeason: (id, season) =>
          metadataGovernor.schedule("tmdb", "background", () => tmdb.seasonEpisodes(id, season, ctx.signal), ctx.signal),
        authorize: authorizeEpisodeMetadata,
      });
    } catch (error) {
      if (
        !(error instanceof EpisodeOrderNeedsReviewError) &&
        !(error instanceof ProviderIdentityConflictError) &&
        !(error instanceof MetadataNoMatchError)
      )
        throw error;
      const series = await db.selectFrom("series").select("title").where("identity_id", "=", seriesId).executeTakeFirst();
      const title = series?.title ?? "A series";
      if (error instanceof MetadataNoMatchError) {
        // TMDB removed the entry or never had this series: an answer, not an outage to retry.
        await attention.raise({
          fingerprint: identityReviewFingerprint,
          kind: "series-identity-review",
          severity: "warning",
          title: `${title}: not found on TMDB`,
          detail: `TMDB has no entry for ${title} (entry ${tmdbId}, or the one its TheTVDB link points to), so Mediarr cannot add new episodes for it. The episodes and files it already has stay as they are; Mediarr checks again on the next refresh.`,
          source: "series.sync-episodes",
          affected: [`series:${seriesId}`],
          actions: ["resolve"],
        });
        return { held: "tmdb entry missing" };
      }
      await attention.raise({
        fingerprint: identityReviewFingerprint,
        kind: "series-identity-review",
        severity: "warning",
        title: `${title}: TMDB match needs review`,
        detail: `${title} was matched to TMDB entry ${tmdbId} by title, and TheTVDB does not confirm that entry, so Mediarr does not update its episodes. Open the series, then Episode order → TMDB entry to correct the match.`,
        source: "series.sync-episodes",
        affected: [`series:${seriesId}`],
        actions: ["resolve"],
      });
      return {
        held: "series identity review",
        reasons: error instanceof EpisodeOrderNeedsReviewError ? error.reasons : ["provider-identity-conflict"],
      };
    }
    await attention.recover(identityReviewFingerprint);
    const repo = new SeriesRepository(db);
    const existingSeasons = new Map(
      (
        await db
          .selectFrom("seasons")
          .select(["season_number", "monitored"])
          .where("series_identity_id", "=", seriesId)
          .execute()
      ).map((r) => [r.season_number, r.monitored === 1])
    );
    const existingEpisodes = new Map(
      (
        await db
          .selectFrom("episodes")
          .select(["identity_id", "season_number", "episode_number"])
          .where("series_identity_id", "=", seriesId)
          .execute()
      ).map((r) => [`${r.season_number}:${r.episode_number}`, r.identity_id])
    );
    const regular = structure.seasons.filter((s) => s.seasonNumber > 0).map((s) => s.seasonNumber);
    const first = regular.length ? Math.min(...regular) : null;
    const last = regular.length ? Math.max(...regular) : null;
    const today = new Date().toISOString().slice(0, 10);
    const mode: SeriesMonitorMode = storedMode ?? monitorMode ?? "all";
    const specials = storedSpecials ?? monitorSpecials ?? false;
    // A new episode has no file yet, so "existing" never monitors it (ledger #269 G4).
    const seasonMonitored = (n: number): boolean =>
      storedSeasons
        ? storedSeasons.has(n)
        : n === 0 ? specials : seasonMonitoredUnderMode(mode, n, { first, last }, false);
    if (storedSeasons) {
      for (const [seasonNumber, monitored] of existingSeasons)
        if (monitored !== storedSeasons.has(seasonNumber)) {
          await db
            .updateTable("seasons")
            .set({ monitored: storedSeasons.has(seasonNumber) ? 1 : 0 })
            .where("series_identity_id", "=", seriesId)
            .where("season_number", "=", seasonNumber)
            .execute();
          existingSeasons.set(seasonNumber, storedSeasons.has(seasonNumber));
        }
    }
    let added = 0;
    // Provider episode ids only serve the reviewed DVD/absolute orders; the aired catalog below is
    // keyed by season and episode number. A refused binding for one episode (TMDB renumbered it, an
    // unverified series alias) is held for review instead of stopping the whole catalog refresh.
    // A changed or ambiguous SERIES identity still stops the sync: it would refresh the wrong show.
    const seriesWideReasons = new Set(["series-provider-identity-changed", "ambiguous-series-provider-identity"]);
    const heldBindings = new Map<string, number>();
    const bindEpisodeProviderIdentity = async (episodeId: string, ep: { tmdbId: string | null; seasonNumber: number; episodeNumber: number }) => {
      if (!ep.tmdbId) return; // Older provider fixtures do not establish a numeric external identity.
      try {
        await bindTmdbEpisodeOrderIdentity(
          db,
          {
            seriesId, episodeId, tmdbSeriesId: tmdbId,
            providerEpisodeId: ep.tmdbId, season: ep.seasonNumber, episode: ep.episodeNumber,
          },
          authorizeEpisodeMetadata
        );
      } catch (error) {
        if (!(error instanceof EpisodeOrderNeedsReviewError) || error.reasons.some((reason) => seriesWideReasons.has(reason)))
          throw error;
        for (const reason of error.reasons) heldBindings.set(reason, (heldBindings.get(reason) ?? 0) + 1);
      }
    };
    for (const season of structure.seasons) {
      if (!existingSeasons.has(season.seasonNumber))
        await repo.addSeason(seriesId, season.seasonNumber, seasonMonitored(season.seasonNumber));
      await repo.invalidateSeasonCoverage(seriesId, season.seasonNumber);
      const episodes = await metadataGovernor.schedule(
        "tmdb",
        "background",
        () => tmdb.seasonEpisodes(tmdbId, season.seasonNumber, ctx.signal),
        ctx.signal
      );
      for (const ep of episodes) {
        const key = `${ep.seasonNumber}:${ep.episodeNumber}`;
        const existingId = existingEpisodes.get(key);
        if (existingId) {
          await bindEpisodeProviderIdentity(existingId, ep);
          await repo.refreshEpisodeMetadata(
            existingId,
            { title: ep.title, airDate: ep.airDate, runtime: ep.runtime, overview: ep.overview },
            `${tmdbId}/${key}`
          );
          continue;
        }
        // A new episode in a season that already existed inherits that season's flag (an
        // operator's season choice wins), still bounded by the mode for future/recent (air date)
        // and pilot (only S01E01 of the pilot's season). In a season this sync created, the mode
        // decides. New specials follow the specials toggle. Under "future" every new episode,
        // specials included, still needs a future air date (the rule before ledger #269 G4).
        const facts = {
          season: ep.seasonNumber,
          episode: ep.episodeNumber,
          airDate: ep.airDate ?? null,
          hasFile: false,
        };
        const futureGate = mode !== "future" || (ep.airDate != null && ep.airDate >= today);
        const seasonFlag = existingSeasons.get(ep.seasonNumber);
        const monitored = storedSeasons
          ? storedSeasons.has(ep.seasonNumber)
          : seasonFlag !== undefined
            ? seasonFlag &&
              (ep.seasonNumber === 0
                ? futureGate
                : (mode !== "future" && mode !== "recent" && mode !== "pilot") ||
                  monitoredUnderMode(mode, facts, { first, last }, today))
            : ep.seasonNumber === 0
              ? specials && futureGate
              : monitoredUnderMode(mode, facts, { first, last }, today);
        const episodeId = await repo.addEpisode(seriesId, {
          seasonNumber: ep.seasonNumber,
          episodeNumber: ep.episodeNumber,
          ...(ep.title ? { title: ep.title } : {}),
          ...(ep.airDate ? { airDate: ep.airDate } : {}),
          monitored,
          monitoringOrigin: "metadata",
        });
        await bindEpisodeProviderIdentity(episodeId, ep);
        await repo.refreshEpisodeMetadata(
          episodeId,
          { title: ep.title, airDate: ep.airDate, runtime: ep.runtime, overview: ep.overview },
          `${tmdbId}/${key}`
        );
        existingEpisodes.set(key, episodeId);
        added += 1;
      }
      await repo.recordSeasonCoverage(
        seriesId,
        season.seasonNumber,
        episodes
          .filter((ep) => ep.seasonNumber === season.seasonNumber)
          .map((ep) => ep.episodeNumber),
        episodes.every((ep) => ep.seasonNumber === season.seasonNumber) ? season.episodeCount : -1,
        `${tmdbId}/${season.seasonNumber}`
      );
    }
    if (structure.year != null) {
      await fillMissingLibraryYear(db, "series", seriesId, structure.year, {
        provider: "tmdb",
        sourceId: tmdbId,
      });
    }
    // anime (master TODO 079): absolute numbers across regular seasons, in air order; kept once set
    const policyRow = await db
      .selectFrom("series")
      .select("monitor_policy")
      .where("identity_id", "=", seriesId)
      .executeTakeFirst();
    let absolute = 0;
    try {
      const policyDoc = policyRow?.monitor_policy
        ? (JSON.parse(policyRow.monitor_policy) as { seriesType?: string })
        : null;
      if (policyDoc?.seriesType === "anime")
        absolute = (await repo.assignAbsoluteNumbers(seriesId)).assigned;
    } catch {
      absolute = 0;
    }
    return {
      seasons: structure.seasons.length,
      episodesAdded: added,
      mode,
      status: structure.status,
      absoluteNumbersAssigned: absolute,
      ...(heldBindings.size ? { providerBindingsHeld: Object.fromEntries(heldBindings) } : {}),
    };
  });

  // Bounded daily refresh discovers future episodes without requiring the title to be re-added.
  engine.registerHandler("series.refresh-sweep", async () => {
    if (!(await metadataCredentials.isConfigured("tmdb", ["TMDB_API_KEY"])))
      return { queued: 0, skipped: "TMDB is not configured" };
    const now = new Date();
    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    // FE017: a finished (ended and complete) series is refreshed weekly instead of daily
    const due = await seriesRefreshDue(db, now, 50);
    let queued = 0;
    for (const row of due) {
      await engine.enqueue(
        "series.sync-episodes",
        { seriesId: row.identity_id, tmdbId: row.value },
        {
          idempotencyKey: `series.sync-episodes:${row.identity_id}`,
          resourceRef: `series:${row.identity_id}`,
          workload: "enrichment",
          maxAttempts: 5,
        }
      );
      queued += 1;
    }
    return { queued, cutoff };
  });

  // FE007: a series on trial follows the rest once its first season was watched (reviewed reapply)
  engine.registerHandler("series.trial-follow", async () =>
    runSeriesTrialFollow(db, {
      authorize: async (connection) => {
        if (!(await authorizeDatabaseMutation(connection, "library.series.monitoring")))
          throw new Error("library changes are disabled in the current runtime mode");
      },
      appendEvent: (type, options) => events.append(type, options),
    })
  );

  // Music catalogue (master TODO 091–096): an album added from MusicBrainz gets its track list from
  // the release group's canonical release in a durable, governor-paced background job — an add of
  // 100 albums never blocks the request on 200 MusicBrainz calls.
  engine.registerHandler("music.metadata-review", (ctx) =>
    executeMusicMetadataRefresh(db, { metadata, authorizeDatabaseMutation, events }, ctx));
  engine.registerHandler("music.add-verify", (ctx) =>
    executeVerifiedMusicAdd(db, { metadata, authorizeDatabaseMutation, events }, ctx)
  );
  engine.registerHandler("music.audio-analyze", (ctx) =>
    executeMusicAudioAnalysis(db, { workbench, authorizeDatabaseMutation, events }, ctx, options.ffprobeRunner));
  engine.registerHandler("download-clients.speed-mode", ctx => clientSpeedModes.execute(ctx), { concurrency: 1 });
  engine.registerHandler("audiobooks.audio-analyze", (ctx) =>
    runAudiobookAudioAnalysis(db, ctx, {
      roots: () => workbenchRegisteredRoots,
      ...(options.ffprobeRunner ? { runner: options.ffprobeRunner } : {}),
      authorize: async (trx?: Db) => {
        if (!ctx.assertActive) throw new Error("Audiobook analysis requires a current execution fence");
        await ctx.assertActive(trx); ctx.signal.throwIfAborted();
        const grant = await effectBrokerForDatabase(trx ?? db).authorize("DB_MUTATE", "audiobooks.audio-analyze");
        if (!grant.granted) throw new JobDeferredError(new Date(Date.now() + SUPPRESSED_DEFER_MS).toISOString(), "Audiobook analysis is held by the current runtime mode");
      },
    }), { concurrency: 1 });
  engine.registerHandler("books.import-recover", (ctx) =>
    executeBookImportRecovery(db, { workbench, authorizeDatabaseMutation, engine }, ctx),
    { concurrency: 1 });
  engine.registerHandler(
    "books.organize",
    (ctx) =>
      executeBookOrganization(
        db,
        { workbench, authorizeDatabaseMutation, engine, effectBroker },
        ctx
      ),
    { concurrency: 1 }
  );
  engine.registerHandler(
    "books.organize-recover",
    (ctx) =>
      executeBookOrganization(
        db,
        { workbench, authorizeDatabaseMutation, engine, effectBroker },
        ctx
      ),
    { concurrency: 1 }
  );
  engine.registerHandler("music.title-copy", (ctx) =>
    executeMusicTitleCopy(db, { workbench, authorizeDatabaseMutation, authorizeFilesystemMutation, events }, ctx),
    { concurrency: 1 });
  engine.registerHandler("music.title-copy-recover", (ctx) =>
    executeMusicTitleCopy(db, { workbench, authorizeDatabaseMutation, authorizeFilesystemMutation, events }, ctx, { recovery: true }),
    { concurrency: 1 });
  engine.registerHandler("music.title-copy-retire", (ctx) =>
    executeMusicTitleCopyRetirement(db, { workbench, authorizeDatabaseMutation, authorizeFilesystemMutation, events }, ctx),
    { concurrency: 1 });
  engine.registerHandler("music.catalog-page", async (ctx) => {
    const payload = z
      .object({ generationId: z.string().uuid(), offset: z.number().int().min(0).max(10000) })
      .parse(ctx.payload);
    return musicCatalog.processPage(payload, ctx.signal);
  });
  engine.registerHandler("music.follow-sweep", async () =>
    sweepFollowedArtists(db, (artistId) => musicCatalog.start(artistId))
  );
  engine.registerHandler("music.follow-adopt", async (ctx) =>
    adoptFollowedReleases(db, ctx.payload, `job:${ctx.jobId}`)
  );
  engine.registerHandler("music.resolve-tracks", async (ctx) => {
    const { albumId, releaseGroupMbid } = ctx.payload as {
      albumId: string;
      releaseGroupMbid: string;
    };
    const music = new MusicRepository(db);
    const editionId = await music.defaultEditionId(albumId);
    if (!editionId) return { resolved: false, reason: "album has no edition", reasonMessage: successDescriptor("successMessage.runtime.albumNoEdition") };
    const release = await musicBrainz.tracksForReleaseGroup(releaseGroupMbid, ctx.signal, metadataGovernor);
    if (!release) return { resolved: false, reason: "no official release in MusicBrainz", reasonMessage: successDescriptor("successMessage.runtime.noRelease") };
    if (release.tracks.length === 0) return { resolved: false, reason: "release has no tracks", reasonMessage: successDescriptor("successMessage.runtime.noTracks") };
    await ctx.assertActive?.();
    return withMusicEditionWrite(db, editionId, async (trx) => {
      if (!(await authorizeDatabaseMutation(trx, "music.resolve-tracks")))
        throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.music_track_changes_are_currently_55e8cdaf20"), 503);
      const currentMusic = new MusicRepository(trx);
      const group = await trx.selectFrom("external_aliases").select("value")
        .where("identity_id", "=", albumId).where("provider", "=", "musicbrainz")
        .where("namespace", "=", "album").executeTakeFirst();
      if (
        (await currentMusic.defaultEditionId(albumId)) !== editionId ||
          group?.value.toLowerCase() !== releaseGroupMbid.toLowerCase())
        throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.album_identity_or_edition_changed_c7e738e360"), 409);
      const result = await currentMusic.addTracks(editionId, release.tracks, {
        discCount: release.discCount,
        externalReleaseId: release.releaseMbid,
        artistCredits: release.editionCredits ?? null,
      });
      if (result.inserted === 0)
        return { resolved: false, reason: "edition already has tracks or provider returned no tracks", reasonMessage: successDescriptor("successMessage.runtime.noNewTracks") };
      await new IdentityRepository(trx).setExternalAlias(albumId, {
        provider: "musicbrainz",
        namespace: "release",
        value: release.releaseMbid,
      });
      if (!(await authorizeDatabaseMutation(trx, "music.resolve-tracks")))
        throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.music_track_changes_are_currently_55e8cdaf20"), 503);
      return {
        resolved: true,
        tracks: result.inserted,
        release: release.releaseMbid,
        country: release.country,
        formats: release.formats,
      };
    });
  });

  /**
   * A newly imported podcast episode is published to every enabled Audiobookshelf integration's
   * podcast library (audit 2026-12-24, finding 6): `podcasts.publish` existed but nothing queued it.
   * Publishing is a follow-up of a finished import: admission is checked by the job's own effect
   * class, and a refusal is recorded without failing the import.
   */
  const queuePodcastPublish = async (ctx: JobContext, episodeId: string, file: string | null | undefined) => {
    if (typeof file !== "string" || !path.isAbsolute(file)) return [];
    const targets = await db
      .selectFrom("integrations")
      .select("id")
      .where("kind", "=", "audiobookshelf")
      .where("enabled", "=", 1)
      .orderBy("id")
      .execute();
    const folder = path.dirname(file);
    const queued: string[] = [];
    for (const target of targets) {
      try {
        queued.push(await ctx.enqueueChild(
          "podcasts.publish",
          { episodeId, integrationId: target.id, folder },
          {
            idempotencyKey: `podcast-publish:${episodeId}:${target.id}:${createHash("sha256").update(file).digest("hex").slice(0, 16)}`,
            correlationId: ctx.correlationId,
            resourceRef: `podcast-episode:${episodeId}`,
          }
        ));
      } catch (error) {
        ctx.signal.throwIfAborted();
        await events.append("podcast.publish.skipped", {
          correlationId: ctx.correlationId,
          resourceRef: `podcast-episode:${episodeId}`,
          payload: {
            integrationId: target.id,
            note: (error instanceof Error ? error.message : String(error)).slice(0, 300),
          },
        });
      }
    }
    return queued;
  };

  // Podcast episode acquisition (M38): download the enclosure → Media Truth → journaled import →
  // link → apply the show's retention window. Composes Download + Media Truth + Naming + Journal +
  // Retention — no podcast-specific mover or scheduler.
  engine.registerHandler("podcasts.download", async (ctx) => {
    const { episodeId } = ctx.payload as { episodeId: string };
    const resourceRef = `podcast-episode:${episodeId}`;
    const blocked = await acquisitionExclusions.find({ resourceRef });
    if (blocked) {
      const reason = `acquisition blocked by ${blocked.kind} ${blocked.id} (${blocked.reason})`;
      await events.append("podcast.episode.blocked", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { reason, exclusionId: blocked.id, scopeType: blocked.scopeType },
      });
      return { status: "blocked" as const, file: null, reason };
    }
    const importer = new PodcastEpisodeImport(db, publicHttp, {
      completionAuthority: domainImportAuthority(ctx, resourceRef),
      stagingRoot: path.join(dataDir, "staging", "domain-imports", "podcast"),
      authorizeWrite: authorizeFilesystemWrite,
      importPolicy: withImportFloor({ preferHardlink: true, allowReflink: true, allowMove: true }),
      podcastLibraryRoot,
      ...(options.ffprobeRunner ? { ffprobeRunner: options.ffprobeRunner } : {}),
    });
    const result = await importer.downloadAndImport(episodeId, ctx.signal);
    if (result.status === "imported") {
      const ep = await new PodcastRepository(db).getEpisode(episodeId);
      if (ep) {
        // effective retention through the ONE policy service (M27): a { retentionKeepRecent } policy at
        // the podcast domain / show scope overrides the per-show default.
        const eff = await policy.effectiveFor({ domain: "podcast", entityId: ep.showIdentityId });
        const keepRecent =
          typeof eff.fields.retentionKeepRecent === "number"
            ? eff.fields.retentionKeepRecent
            : null;
        // R5: retention recycles files — a destructive op, gated by the central mutation boundary.
        // The candidate selector delegates each removal to the same journal/tombstone command as
        // the first-party episode-delete route; retention never mutates the file link directly.
        if (await mutationGuard.allowsDestructive("podcast.retention")) {
          const ret = await applyPodcastRetention(
            db,
            ep.showIdentityId,
            {
              remove: async ({ episodeIdentityId, file, title }) => {
                const removed = await commands.deletePodcastEpisodeFile(
                  episodeIdentityId,
                  {
                    file,
                    title,
                    reason: "retention_pruned",
                    createdBy: null,
                  },
                  ctx.correlationId
                );
                return removed.status === "removed"
                  ? { status: "removed" as const }
                  : {
                      status: "reconciliation_required" as const,
                      reason: removed.reason,
                    };
              },
            },
            keepRecent
          );
          // R3: files that could not be recycled stay tracked — surface them for reconciliation.
          if (ret.reconciliationRequired.length > 0) {
            await events.append("podcast.retention.reconciliation_required", {
              correlationId: ctx.correlationId,
              resourceRef: `podcast-show:${ep.showIdentityId}`,
              payload: { failures: ret.reconciliationRequired },
            });
          }
        }
      }
      await new PodcastRepository(db).recordAttempt(episodeId, null);
      await events.append("podcast.episode.imported", {
        correlationId: ctx.correlationId,
        resourceRef: `podcast-episode:${episodeId}`,
        payload: { file: result.file },
      });
      await runDirectPostImport(ctx, resourceRef, [result.file]);
      await queuePodcastPublish(ctx, episodeId, result.file);
    } else {
      // durable, per-episode reason so the UI can explain and offer a retry (TODO 113)
      await new PodcastRepository(db).recordAttempt(episodeId, result.reason ?? "download failed");
      await events.append("podcast.episode.failed", {
        correlationId: ctx.correlationId,
        resourceRef: `podcast-episode:${episodeId}`,
        payload: { reason: result.reason },
      });
    }
    return result;
  });

  // Periodical issue acquisition (TODO 358): download → byte-verified PDF/EPUB/CBZ → journaled
  // import → link, then the publication's keep-newest retention through the shared, guarded
  // attachment recycle (journal + tombstone); no periodical-specific mover.
  const queueCurrentPeriodicalArchive = async (
    ctx: JobContext,
    publication: NonNullable<Awaited<ReturnType<PeriodicalRepository["getPublication"]>>>,
    excludeIssueId?: string
  ) => {
    if (publication.retentionAction !== "archive" || !publication.retentionKeepLatest ||
        !(await mutationGuard.allowsDestructive("periodical.retention"))) return;
    const fingerprint = `periodical-archive-policy:${publication.identityId}`;
    try {
      if (!publication.archiveActorId || !publication.archiveRootFolderId || !publication.retentionRevision)
        throw new Error("Archive policy is incomplete");
      const actor = await db.selectFrom("users").select(["role", "disabled_at"]).where("id", "=", publication.archiveActorId).executeTakeFirst();
      if (actor?.role !== "admin" || actor.disabled_at) throw new Error("Archive owner is unavailable");
      await ctx.assertActive?.();
      await ctx.enqueueChild("periodicals.archive-retention", {
        publicationId: publication.identityId, policyRevision: publication.retentionRevision,
        ...(excludeIssueId ? { excludeIssueId } : {}),
      }, { actorUserId: publication.archiveActorId, resourceRef: `periodical:${publication.identityId}`,
        idempotencyKey: `periodical-archive-policy:${publication.identityId}:${publication.retentionRevision}`, maxAttempts: 1 });
    } catch {
      ctx.signal.throwIfAborted();
      await ctx.assertActive?.();
      await attention.raise({ fingerprint, kind: "periodical-archive-policy-held", severity: "warning",
        title: "Periodical archive policy needs review", detail: "The configured archive target, owner or queue is unavailable. Existing issues were kept; no recycle fallback was used.",
        source: "periodicals", affected: { publicationId: publication.identityId }, actions: ["resolve"] });
    }
  };
  engine.registerHandler("periodicals.download", async (ctx) => {
    const { issueId, manual } = ctx.payload as { issueId: string; manual?: boolean };
    const resourceRef = `periodical-issue:${issueId}`;
    const blocked = await acquisitionExclusions.find({ resourceRef });
    if (blocked) {
      const reason = `acquisition blocked by ${blocked.kind} ${blocked.id} (${blocked.reason})`;
      await events.append("periodical.issue.blocked", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { reason },
      });
      return { status: "blocked" as const, file: null, reason };
    }
    const periodicals = new PeriodicalRepository(db);
    // an automatic download re-checks the issue is still wanted (unmonitored since it was queued?)
    const queued = await periodicals.getIssue(issueId);
    if (!manual && queued && !queued.wanted)
      return { status: "skipped" as const, file: null, reason: "issue is no longer wanted", reasonMessage: successDescriptor("successMessage.runtime.issueNotWanted") };
    const result = await new PeriodicalIssueImport(db, options.directMediaHttp ?? publicHttp, {
      completionAuthority: domainImportAuthority(ctx, resourceRef),
      stagingRoot: path.join(dataDir, "staging", "domain-imports", "periodical"),
      authorizeWrite: authorizeFilesystemWrite,
      importPolicy: withImportFloor({ preferHardlink: true, allowReflink: true, allowMove: true }),
      libraryRoot: periodicalLibraryRoot,
    }).downloadAndImport(issueId, ctx.signal);
    if (result.status !== "imported") {
      await periodicals.recordAttempt(issueId, result.reason ?? "download failed");
      await events.append("periodical.issue.failed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { reason: result.reason },
      });
      // a transport failure retries through the job engine; a verified mismatch never does
      if (result.retryable) throw new Error(result.reason ?? "periodical download failed");
      return result;
    }
    await events.append("periodical.issue.imported", {
      correlationId: ctx.correlationId,
      resourceRef,
      payload: { file: result.file },
    });
    await runDirectPostImport(ctx, resourceRef, [result.file]);
    const issue = await periodicals.getIssue(issueId);
    const publication = issue ? await periodicals.getPublication(issue.publicationIdentityId) : null;
    if (publication && (await mutationGuard.allowsDestructive("periodical.retention"))) {
      if (publication.retentionAction === "archive") {
        await queueCurrentPeriodicalArchive(ctx, publication, issueId);
        return result;
      }
      if (publication.retentionAction !== "recycle") {
        await attention.raise({ fingerprint: `periodical-retention-policy:${publication.identityId}`, kind: "periodical-retention-policy-held", severity: "warning",
          title: "Periodical retention policy needs review", detail: "The saved retention action is unknown. All issue files were kept.",
          source: "periodicals", affected: { publicationId: publication.identityId }, actions: ["resolve"] });
        return result;
      }
      const failures: { issueId: string; reason: string }[] = [];
      const candidates = await periodicalRetentionCandidates(
        periodicals,
        publication.identityId,
        publication.retentionKeepLatest,
        async selected => {
          const proof = await periodicalArchiveRetentionProof(db, workbench.roots(), selected);
          const fingerprint = `periodical-archive-retention:${publication.identityId}`;
          if (proof.needsReviewFileAssetIds.size) await attention.raise({
            fingerprint, kind: "periodical-archive-review", severity: "warning",
            title: "Periodical archive needs review",
            detail: "Retention kept files whose archive or relocation evidence is uncertain. Review the archive before relying on automatic retention.",
            source: "periodicals", affected: { publicationId: publication.identityId, files: proof.needsReviewFileAssetIds.size }, actions: ["resolve"],
          });
          else await attention.recover(fingerprint);
          return proof.protectedFileAssetIds;
        }
      );
      // a back issue fetched on purpose is never pruned by its own download
      for (const old of candidates.filter((candidate) => candidate.identityId !== issueId)) {
        const removed = await commands.recycleAttachmentFile(
          "periodical-issue",
          old.identityId,
          {
            stopMonitoring: true,
            retention: true,
            title: old.title,
            expectedFileIds: [old.fileAssetId],
            expectedFilePaths: [old.path],
            assertActive: async connection => {
              await ctx.assertActive?.(connection);
              ctx.signal.throwIfAborted();
              const proof = await periodicalArchiveRetentionProof(connection, workbench.roots(), [old]);
              if (proof.protectedFileAssetIds.has(old.fileAssetId))
                throw new AppError(ErrorCode.CONFLICT, "The periodical archive or relocation now protects this file; review retention again.", 409);
              await assertCurrentPeriodicalRecycle(connection, publication, old);
              await ctx.assertActive?.(connection);
              ctx.signal.throwIfAborted();
            },
            createdBy: null,
          },
          ctx.correlationId
        );
        if (removed.status !== "removed")
          failures.push({ issueId: old.identityId, reason: removed.reason ?? removed.status });
      }
      if (failures.length > 0)
        await events.append("periodical.retention.reconciliation_required", {
          correlationId: ctx.correlationId,
          resourceRef: `periodical:${publication.identityId}`,
          payload: { failures },
        });
    }
    return result;
  });

  // Wanted sweep (TODO 358): issues that became wanted after discovery (formats or monitoring
  // changed, a failed download) are queued again; the per-issue idempotency key dedupes.
  engine.registerHandler("periodicals.sweep", async (ctx) => {
    const decision = await mutationGuard.authorize("periodical.download", "acquire");
    if (!decision.allowed) return { queued: 0, skipped: decision.reason };
    const periodicals = new PeriodicalRepository(db);
    let queued = 0;
    for (const publicationId of await periodicals.monitoredPublicationIds()) {
      const publication = await periodicals.getPublication(publicationId);
      if (publication?.retentionAction === "archive") await queueCurrentPeriodicalArchive(ctx, publication);
      for (const issueId of await periodicals.wantedIssues(publicationId, 25)) {
        await engine.enqueue(
          "periodicals.download",
          { issueId },
          { idempotencyKey: `periodical:${issueId}` }
        );
        queued += 1;
      }
    }
    return { queued };
  });

  // Creator/YouTube media acquisition (M28): the SHARED journaled pipeline — canonical identity →
  // effective policy → representation → extractor (to STAGING) → Media Truth → File Operation
  // Journal → naming → link + immutable snapshot. Permanent failures (deleted/private) are recorded
  // durably and never re-attempted; transient failures surface for the monitor engine to retry.
  // Monitoring with upgrades (TODO 15/16): sources whose policy says upgrades "on".
  // Anime scene numbering from TheXEM (TODO 272): keyless, read-only, daily.
  // Cross-provider anime ids (TODO 350); a no-op until the owner enables the source.
  // Weekly verified yt-dlp update (TODO 317); a no-op without a request while auto-update is off.
  // One install at a time: Update now and the weekly run use different idempotency keys.
  engine.registerHandler(
    "creator.ytdlp-update",
    async (ctx) =>
      ytdlpUpdates.runUpdate({ manual: (ctx.payload as { manual?: boolean } | null)?.manual === true }),
    { concurrency: 1 }
  );
  engine.registerHandler("anime.id-mappings", async () =>
    syncAnimeIdMappings({ db, http: options.directMediaHttp ?? publicHttp })
  );
  // WebSub push for monitored YouTube channels (TODO 21); a no-op without MEDIARR_PUBLIC_URL.
  engine.registerHandler("websub.renew", async () =>
    sweepWebSub({ db, http: publicHttp, publicUrl: options.appConfig?.publicUrl, secretBox })
  );
  // Daily watched-state read (TODO 334): the same evidence as "Read watched state", for every
  // enabled media server, so "Keep until watched" retention does not depend on a manual click.
  engine.registerHandler("mediaserver.play-state", async () => {
    const mutation = await mutationGuard.authorize("integrations.mediaserver.play-state", "mutate");
    if (!mutation.allowed) return { servers: 0, skipped: mutation.reason };
    const rows = await db
      .selectFrom("integrations")
      .selectAll()
      .where("kind", "in", ["plex", "jellyfin", "emby"])
      .where("enabled", "=", 1)
      .execute();
    const report: {
      integrationId: string;
      kind: "movie" | "episode" | null;
      ok: boolean;
      error?: string;
    }[] = [];
    // A short, credential-free reason: the HTTP status when there is one, else the error class.
    const reason = (error: unknown) => {
      const status = (error as { statusCode?: unknown }).statusCode;
      return typeof status === "number" ? `HTTP ${status}` : error instanceof Error ? error.name : "error";
    };
    for (const row of rows) {
      // One broken server (bad settings, unreachable, a failing kind) never stops the others; the
      // next run retries it, and the job result plus an event name what failed.
      let client: unknown;
      let mappings: MediaServerPathMapping[];
      try {
        client = buildIntegrationClient(clientHttp, row, secretBox);
        const settings = openSettings(row.settings, secretBox) as { pathMappings?: unknown };
        mappings = Array.isArray(settings.pathMappings)
          ? settings.pathMappings.filter(
              (m): m is MediaServerPathMapping =>
                typeof (m as MediaServerPathMapping)?.mediarrPath === "string" &&
                typeof (m as MediaServerPathMapping)?.serverPath === "string"
            )
          : [];
      } catch (error) {
        report.push({ integrationId: row.id, kind: null, ok: false, error: reason(error) });
        continue;
      }
      if (!(client instanceof MediaServerClient)) continue;
      const server = client;
      for (const kind of ["movie", "episode"] as const) {
        try {
          await recordMediaServerPlayStates(
            db,
            row.id,
            kind,
            (cursor) => server.itemsPage(kind, cursor, 200, true),
            mappings,
            { privateRoots: [adultLibraryRoot] }
          );
          report.push({ integrationId: row.id, kind, ok: true });
        } catch (error) {
          report.push({ integrationId: row.id, kind, ok: false, error: reason(error) });
        }
      }
    }
    if (report.some((entry) => !entry.ok))
      await events.append("mediaserver.play_state_failed", {
        payload: { failures: report.filter((entry) => !entry.ok) },
      });
    return { servers: rows.length, reads: report };
  });
  // Adult wanted sweep (TODO 258): re-search a bounded batch of wanted adult items. Idempotent keys
  // keep a still-queued search from being enqueued twice; nothing runs while the domain is off.
  engine.registerHandler("adult.search-wanted", async () => {
    if (!(await adultEnabled(db))) return { searched: 0, skipped: "adult domain disabled" };
    const acq = await mutationGuard.authorize("adult.acquire", "acquire");
    if (!acq.allowed) return { searched: 0, skipped: acq.reason };
    const wanted = await db
      .selectFrom("adult_scenes")
      .select(["identity_id", "content_kind"])
      .where("monitored", "=", 1)
      .where("wanted", "=", 1)
      .where("file_asset_id", "is", null)
      .orderBy(sql`coalesce(last_search_at, '')`)
      .limit(25)
      .execute();
    for (const row of wanted) {
      const ref = `adult-${row.content_kind}:${row.identity_id}`;
      await engine.enqueue(
        "acquire.search",
        { resourceRef: ref },
        { resourceRef: ref, idempotencyKey: `adult-search:${row.identity_id}` }
      );
      await db
        .updateTable("adult_scenes")
        .set({ last_search_at: nowIso() })
        .where("identity_id", "=", row.identity_id)
        .execute();
    }
    return { searched: wanted.length };
  });
  // Music wanted sweep (Lidarr parity): a bounded batch of monitored, released albums with missing
  // tracks, each worked by its own durable job. Nothing is enqueued while acquisition is suppressed.
  engine.registerHandler("music.wanted-sweep", async (ctx) =>
    sweepMusicWanted({
      db,
      authorize: () => mutationGuard.authorize("music.acquire", "acquire"),
      enqueueAlbum: (albumIdentityId) =>
        engine.enqueue(
          "music.album-acquire",
          { albumIdentityId },
          {
            resourceRef: `album:${albumIdentityId}`,
            idempotencyKey: `music-album-acquire:${albumIdentityId}`,
            correlationId: ctx.correlationId,
          }
        ),
    })
  );
  // One album's round: indexers first, then one guarded Soulseek handover (no acceptable release,
  // no music indexer, or still missing six hours after the first indexer grab).
  engine.registerHandler("music.album-acquire", async (ctx) => {
    const { albumIdentityId } = ctx.payload as { albumIdentityId: string };
    if (typeof albumIdentityId !== "string" || !/^[0-9a-f-]{36}$/i.test(albumIdentityId))
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Invalid music album", 400);
    const result = await acquireMusicAlbumStep(
      {
        db,
        wanted: (albumId) => musicAlbumAcquisition.wanted(albumId),
        blocked: async (resourceRef) => {
          const tombstone = await tombstones.blockFor(resourceRef, null);
          if (tombstone) return `reacquisition blocked by deletion tombstone ${tombstone.id} (${tombstone.reason})`;
          const blocked = await acquisitionExclusions.find({ resourceRef });
          return blocked ? `acquisition blocked by ${blocked.kind} ${blocked.id} (${blocked.reason})` : null;
        },
        authorize: () => mutationGuard.authorize("music.acquire", "acquire"),
        musicIndexersAvailable: async () => (await indexersForDomain(db, "music")).length > 0,
        searchIndexers: async (resourceRef) => {
          await prepareIndexers();
          const { perSlot } = await orchestrator.acquireItem(resourceRef, await loadDefaultPolicy(db), {
            trigger: "auto",
            correlationId: ctx.correlationId,
            signal: ctx.signal,
          });
          return perSlot[0]!.result;
        },
        soulseekConfigured: () => soulseek.isConfigured(),
        requestSoulseek: async (albumId) => {
          const queued = await commands.requestMusicAcquisition(albumId, ctx.correlationId);
          return { enqueued: queued.enqueued, reason: queued.reason ?? null };
        },
      },
      albumIdentityId
    );
    await events.append(`music.acquire.${result.outcome}`, {
      correlationId: ctx.correlationId,
      resourceRef: `album:${albumIdentityId}`,
      payload: { reason: result.reason, ...(result.grabId ? { grabId: result.grabId } : {}) },
    });
    return result;
  });
  engine.registerHandler("series.scene-mappings", async () =>
    refreshSceneMappings({ db, http: options.directMediaHttp ?? publicHttp })
  );
  // Creator retention (TODO 334): off unless a subscription sets keepLatest/maxAgeDays; recycles
  // through the reviewed stop-monitoring deletion (journal + tombstone).
  engine.registerHandler("creator.retention", async (ctx) => {
    if (!(await mutationGuard.allowsDestructive("creator.retention"))) {
      return { candidates: 0, removed: 0, reconciliation: 0, skipped: "destructive effects are not allowed" };
    }
    return sweepCreatorRetention({
      db,
      recycleStopMonitoring: (mediaId, title, fileId) =>
        commands.recycleAttachmentFile(
          "creator-media",
          mediaId,
          { stopMonitoring: true, title, expectedFileIds: [fileId], createdBy: null },
          ctx.correlationId
        ),
    });
  });
  engine.registerHandler("creator.upgrades", async (ctx) =>
    sweepCreatorUpgrades({
      db,
      extractor: creatorExtractor,
      recycleKeepMonitoring: (mediaId, title) =>
        commands.recycleAttachmentFile(
          "creator-media",
          mediaId,
          { stopMonitoring: false, title, createdBy: null },
          ctx.correlationId
        ),
    })
  );
  engine.registerHandler("podcasts.upgrades", async (ctx) =>
    sweepPodcastUpgrades({
      db,
      replaceWithRevision: async (showId, episodeId) => {
        const repo = new PodcastRepository(db);
        const episode = await repo.getEpisode(episodeId);
        if (!episode?.revision || !episode.fileAssetId || episode.showIdentityId !== showId) return false;
        const file = await db
          .selectFrom("file_assets")
          .select(["id", "path"])
          .where("id", "=", episode.fileAssetId)
          .executeTakeFirst();
        if (!file) return false;
        // the replacement must be allowed BEFORE the current file is recycled
        const resourceRef = `podcast-episode:${episodeId}`;
        if (await acquisitionExclusions.find({ resourceRef })) return false;
        const decision = await mutationGuard.authorize("podcast.download", "acquire");
        if (!decision.allowed) return false;
        const result = await commands.deletePodcastEpisodeFile(
          episodeId,
          { file, showId, title: episode.title, createdBy: null, reason: "revision_replaced" },
          ctx.correlationId
        );
        if (result.status !== "removed") return false;
        await repo.setEpisodeMonitored(episodeId, true);
        await repo.recomputeWanted(showId);
        await engine.enqueue(
          "podcasts.download",
          { episodeId },
          { idempotencyKey: `podcast:${episodeId}`, correlationId: ctx.correlationId, resourceRef }
        );
        return true;
      },
    })
  );

  // Optional speech-to-text for one episode (TODO 297): a no-op until a service is configured.
  engine.registerHandler("podcasts.transcribe", async (ctx) => {
    const { episodeId } = ctx.payload as { episodeId: string };
    return transcribePodcastEpisode({
      db,
      http: clientHttp,
      episodeId,
      podcastRoot: podcastLibraryRoot,
      apiKey: await metadataCredentials.resolve("whisper", "WHISPER_API_KEY"),
      signal: ctx.signal,
    });
  });

  engine.registerHandler("creator.artwork", async (ctx) => {
    const { creatorId, sourceUrl } = ctx.payload as { creatorId: string; sourceUrl: string };
    return placeCreatorArtwork({
      db,
      extractor: creatorExtractor,
      http: options.directMediaHttp ?? publicHttp,
      creatorId,
      sourceUrl,
      libraryRoot: creatorLibraryRoot,
      importPolicy: withImportFloor({ preferHardlink: false, allowReflink: true, allowMove: true }),
      authorizeWrite: authorizeFilesystemWrite,
    });
  });
  engine.registerHandler("creator.acquire", async (ctx) => {
    const { mediaId, representation, resolveSourcePolicy, live } = ctx.payload as {
      mediaId: string;
      representation?: string;
      resolveSourcePolicy?: boolean;
      /** record the stream while it is live (TODO 347) */
      live?: boolean;
    };
    const ref = `creator-media:${mediaId}`;
    // A deliberate "delete file and stop monitoring" fences re-acquisition (TODO 135).
    const tombstone = await tombstones.blockFor(ref);
    if (tombstone) {
      const reason = `reacquisition blocked by deletion tombstone ${tombstone.id} (${tombstone.reason})`;
      await events.append("creator.media.blocked", {
        correlationId: ctx.correlationId,
        resourceRef: ref,
        payload: { reason, tombstoneId: tombstone.id },
      });
      return {
        status: "skipped" as const,
        file: null,
        snapshotId: null,
        failureKind: "deletion-tombstone",
        reason,
      };
    }
    const blocked = await acquisitionExclusions.find({ resourceRef: ref });
    if (blocked) {
      const reason = `acquisition blocked by ${blocked.kind} ${blocked.id} (${blocked.reason})`;
      await events.append("creator.media.blocked", {
        correlationId: ctx.correlationId,
        resourceRef: ref,
        payload: { reason, exclusionId: blocked.id, scopeType: blocked.scopeType },
      });
      return {
        status: "skipped" as const,
        file: null,
        snapshotId: null,
        failureKind: "acquisition-excluded",
        reason,
      };
    }
    let sourceRepresentation = representation;
    let sourceExtras: CreatorSourceExtras | null = null;
    let sourcePolicyRevision: string | undefined;
    if (resolveSourcePolicy) {
      const effective = await new CreatorRepository(db).effectivePolicy(mediaId);
      let selectedPolicy: string | null = null;
      if (effective.decidedBySourceId) {
        const source = await db
          .selectFrom("monitorable_sources")
          .select("policy")
          .where("id", "=", effective.decidedBySourceId)
          .executeTakeFirst();
        selectedPolicy = source?.policy ?? null;
        const sourcePolicy = JSON.parse(source?.policy ?? "{}") as {
          representationProfileId?: string;
          extras?: unknown;
        };
        sourceRepresentation = sourcePolicy.representationProfileId ?? "archive";
        sourceExtras = readCreatorSourceExtras(sourcePolicy.extras);
      }
      sourcePolicyRevision = domainImportDigest([effective, effective.decidedBySourceId, selectedPolicy]);
    }
    const provider = await db
      .selectFrom("creator_media")
      .select("provider")
      .where("identity_id", "=", mediaId)
      .executeTakeFirst();
    const extractor = provider?.provider === DIRECT_PROVIDER ? directMediaExtractor : creatorExtractor;
    const acquisition = new CreatorAcquisition(db, extractor, {
      completionAuthority: domainImportAuthority(ctx, ref),
      stagingRoot: path.join(dataDir, "staging", "domain-imports", "creator"),
      authorizeAcquire: async () => {
        const grant = await effectBroker.authorize("ACQUISITION", "creator.download");
        return grant.granted ? grant.capability : null;
      },
      authorizeWrite: authorizeFilesystemWrite,
      importPolicy: withImportFloor({ preferHardlink: true, allowReflink: true, allowMove: true }),
      libraryRoot: creatorLibraryRoot,
      ...(options.ffprobeRunner ? { ffprobeRunner: options.ffprobeRunner } : {}),
      mayLinkFile: async (transaction = db) => {
        const late = await new TombstoneService(transaction).blockFor(ref);
        return late
          ? `reacquisition blocked by deletion tombstone ${late.id} (${late.reason}); the downloaded file was left unbound for review`
          : null;
      },
    });
    // read the effective representation through the ONE canonical policy service (M27): an admin can
    // set { representation } at any scope (creator domain / channel source / this video) and the
    // acquisition consumes it — no creator-specific inheritance logic.
    const eff = await policy.effectiveFor({ domain: "creator", entityId: mediaId });
    const repKey =
      (typeof eff.fields.representation === "string"
        ? eff.fields.representation
        : sourceRepresentation) ?? "archive";
    const rep: CreatorRepresentation =
      CREATOR_REPRESENTATIONS[repKey] ?? CREATOR_REPRESENTATIONS.archive!;
    const result = await acquisition.acquire(mediaId, rep, {
      runtimePolicyRevision: domainImportDigest(eff),
      ...(sourcePolicyRevision ? { sourcePolicyRevision } : {}),
      assets: creatorDownloadAssets(sourceExtras),
      ...(live ? { live: true } : {}),
    });
    if (result.status === "imported") {
      await events.append("creator.media.imported", {
        correlationId: ctx.correlationId,
        resourceRef: ref,
        payload: { file: result.file, snapshotId: result.snapshotId },
      });
      await runDirectPostImport(ctx, ref, [result.file]);
      // Once the creator folder exists, give it channel artwork (TODO 316); once per creator.
      const owner = await db
        .selectFrom("creator_media as m")
        .innerJoin("creators as c", "c.identity_id", "m.creator_identity_id")
        .select(["c.identity_id as creatorId", "c.provider", "c.provider_channel_id as channelId"])
        .where("m.identity_id", "=", mediaId)
        .executeTakeFirst();
      if (owner) {
        const subscribed = await db
          .selectFrom("creator_source_memberships as mm")
          .innerJoin("monitorable_sources as s", "s.id", "mm.source_id")
          .select("s.locator")
          .where("mm.media_identity_id", "=", mediaId)
          .executeTakeFirst();
        const sourceUrl =
          owner.provider === "youtube"
            ? `https://www.youtube.com/channel/${encodeURIComponent(owner.channelId)}`
            : (subscribed?.locator ?? null);
        if (sourceUrl)
          await engine.enqueue(
            "creator.artwork",
            { creatorId: owner.creatorId, sourceUrl },
            { idempotencyKey: `creator-artwork:${owner.creatorId}`, priority: -10 }
          );
      }
    } else {
      await events.append(
        result.status === "skipped" ? "creator.media.skipped" : "creator.media.failed",
        {
          correlationId: ctx.correlationId,
          resourceRef: ref,
          payload: {
            status: result.status,
            failureKind: result.failureKind,
            reason: result.reason,
          },
        }
      );
    }
    return result;
  });

  // Audiobooks (M39): representation-aware, JOURNALED import — Media Truth per file → deterministic
  // multi-file resolver → journaled placement → parts/chapters/sidecars. An incomplete/inconsistent
  // set fails to review, never a silent partial import.
  engine.registerHandler("audiobooks.import", async (ctx) => {
    const { editionId, sourceFiles, quality, description, asin } = ctx.payload as {
      editionId: string;
      sourceFiles: string[];
      quality?: string;
      description?: string;
      asin?: string;
    };
    const importer = new AudiobookImport(db, {
      authorizeMutate: authorizeAudiobookMetadata,
      authorizeWrite: authorizeFilesystemWrite,
      importPolicy: withImportFloor({ preferHardlink: true, allowReflink: true, allowMove: true }),
      libraryRoot: audiobookLibraryRoot,
      ...(options.audiobookProbeRunner ? { probeRunner: options.audiobookProbeRunner } : {}),
    });
    const result = await importer.importRepresentation(editionId, {
      sourceFiles: sourceFiles.map((p) => ({ path: p })),
      ...(quality ? { quality } : {}),
      ...(description ? { description } : {}),
      ...(asin ? { asin } : {}),
    });
    await events.append(`audiobook.import.${result.status}`, {
      correlationId: ctx.correlationId,
      resourceRef: `audiobook-edition:${editionId}`,
      payload: { status: result.status, files: result.files, reason: result.reason },
    });
    return result;
  });

  // Optional multi-file → M4B transformation (M39): generate + validate in staging → journaled commit
  // → (explicit policy) recycle sources. Originals are never destroyed before the M4B verifies.
  engine.registerHandler("audiobooks.m4b", async (ctx) => {
    if (!ctx.assertActive)
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.audiobook_transformation_requires_current_execution_7cb38c3d37"), 409);
    if (ctx.payload && typeof ctx.payload === "object" &&
      (Object.hasOwn(ctx.payload, "version") || Object.hasOwn(ctx.payload, "purpose"))) {
      const { executeAudiobookDesiredGeneration } = await import("./audiobookDesiredGenerationExecution.js");
      const { editionId, result } = await executeAudiobookDesiredGeneration(db, ctx, {
        sourceLibraryRoot: audiobookLibraryRoot,
        roots: workbenchRegisteredRoots,
        ffmpeg: options.audiobookFfmpeg ?? spawnFfmpeg(),
        ...(options.audiobookProbeRunner ? { probeRunner: options.audiobookProbeRunner } : {}),
        authorizeWrite: authorizeFilesystemWrite,
        authorizeMutate: authorizeAudiobookMetadata,
      });
      await events.append(`audiobook.m4b.${result.status}`, {
        correlationId: ctx.correlationId,
        resourceRef: `audiobook-edition:${editionId}`,
        payload: { status: result.status, file: result.file, reason: result.reason,
          fulfillmentPlanId: result.fulfillmentPlanId },
      });
      if (result.status !== "generated")
        throw new AppError(ErrorCode.CONFLICT, result.reason ?? "Desired generation needs review.", 409);
      return result;
    }
    const { editionId, representationId, recycleSources, bitrate } = ctx.payload as {
      editionId: string;
      representationId: string;
      recycleSources?: boolean;
      bitrate?: string;
    };
    const transform = new AudiobookTransform(db, {
      authorizeWrite: authorizeFilesystemWrite,
      authorizeMutate: authorizeAudiobookMetadata,
      importPolicy: withImportFloor({ preferHardlink: false, allowReflink: true, allowMove: true }),
      libraryRoot: audiobookLibraryRoot,
      ffmpeg: options.audiobookFfmpeg ?? spawnFfmpeg(),
      ...(options.audiobookProbeRunner ? { probeRunner: options.audiobookProbeRunner } : {}),
      recycleBin: guardedRecycle,
    });
    // R5 central mutation boundary: never recycle originals when the guard refuses destructive ops.
    const recycle =
      (recycleSources ?? false) &&
      (await mutationGuard.allowsDestructive("audiobooks.m4b.recycle"));
    const result = await transform.toM4B(editionId, representationId, {
      recycleSources: recycle,
      signal: ctx.signal,
      assertActive: ctx.assertActive,
      ...(bitrate ? { bitrate } : {}),
    });
    await events.append(`audiobook.m4b.${result.status}`, {
      correlationId: ctx.correlationId,
      resourceRef: `audiobook-edition:${editionId}`,
      payload: { status: result.status, file: result.file, reason: result.reason },
    });
    // R3: the M4B committed but some source files could not be recycled — the source representation
    // was kept so those files stay tracked. Surface them for reconciliation.
    if (result.reconciliationRequired && result.reconciliationRequired.length > 0) {
      await events.append("audiobook.m4b.reconciliation_required", {
        correlationId: ctx.correlationId,
        resourceRef: `audiobook-edition:${editionId}`,
        payload: { failures: result.reconciliationRequired },
      });
    }
    return result;
  });

  // Publish a completed audiobook/podcast folder to Audiobookshelf via the ONE shared publisher —
  // only after the final journaled placement is complete and stable (ABS groups book items by folder;
  // a half-written multi-file item must never be exposed). Reconciliation is idempotent.
  const publishToAudiobookshelf = async (
    integrationId: string,
    mediarrPath: string,
    mediaType: AbsMediaType
  ): Promise<{ published: boolean; itemId: string | null; note?: string }> => {
    const row = await db
      .selectFrom("integrations")
      .select(["kind", "settings", "enabled"])
      .where("id", "=", integrationId)
      .executeTakeFirst();
    if (!row || row.kind !== "audiobookshelf")
      return { published: false, itemId: null, note: "not an audiobookshelf integration" };
    const settings = openSettings(row.settings, secretBox) as {
      url?: string;
      apiKey?: string;
      pathMappings?: { mediarrPath: string; absPath: string }[];
    };
    const publisher = new AudiobookshelfPublisher(clientHttp, {
      url: settings.url ?? "",
      apiKey: settings.apiKey ?? "",
      ...(settings.pathMappings ? { pathMappings: settings.pathMappings } : {}),
    });
    const res = await publisher.publish({ mediarrPath, mediaType });
    return {
      published: res.published,
      itemId: res.itemId,
      ...(res.note ? { note: res.note } : {}),
    };
  };
  // Explicit metadata proposals share one local upstream budget across configured ABS instances.
  metadataGovernor.setPolicy("audiobookshelf", { minIntervalMs: 500, foregroundPerMinute: 12, backgroundPerMinute: 0 });
  const audiobookAudibleMetadata = async (integrationId: string, asin: string, region: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const row = await db.selectFrom("integrations").select(["kind", "settings", "enabled"])
      .where("id", "=", integrationId).executeTakeFirst();
    if (!row || row.kind !== "audiobookshelf" || row.enabled !== 1)
      throw new AppError(ErrorCode.CONFLICT, "Choose an enabled Audiobookshelf integration", 409);
    const settings = openSettings(row.settings, secretBox) as { url?: string; apiKey?: string };
    if (!settings.url || !settings.apiKey) throw new AppError(ErrorCode.CONFLICT, "Save the Audiobookshelf connection before requesting metadata", 409);
    const publisher = new AudiobookshelfPublisher(clientHttp, { url: settings.url, apiKey: settings.apiKey });
    return metadataGovernor.schedule("audiobookshelf", "foreground", () => publisher.audibleMetadata(asin, region, signal), signal);
  };
  metadataGovernor.setPolicy("reader-kavita", { minIntervalMs: 500, foregroundPerMinute: 12, backgroundPerMinute: 0 });
  metadataGovernor.setPolicy("reader-komga", { minIntervalMs: 500, foregroundPerMinute: 12, backgroundPerMinute: 0 });
  const readerProgress = async (integrationId: string, remoteItemId: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const row = await db.selectFrom("integrations").select(["kind", "settings", "enabled"]).where("id", "=", integrationId).executeTakeFirst();
    if (!row || (row.kind !== "kavita" && row.kind !== "komga") || row.enabled !== 1)
      throw new AppError(ErrorCode.CONFLICT, "Choose an enabled reading-progress integration", 409);
    const settings = openSettings(row.settings, secretBox);
    if (typeof settings.url !== "string" || typeof settings.apiKey !== "string" || typeof settings.userId !== "string" || !settings.url || !settings.apiKey || !settings.userId)
      throw new AppError(ErrorCode.CONFLICT, "Save the reader connection and its exact account before inspecting progress", 409);
    const kind = row.kind, client = new ReadingProgressClient(kind, clientHttp, { url: settings.url, apiKey: settings.apiKey, userId: settings.userId });
    return metadataGovernor.schedule(`reader-${kind}`, "foreground", () => client.read(remoteItemId, signal), signal);
  };
  metadataGovernor.setPolicy("music-play-counts", { minIntervalMs: 500, foregroundPerMinute: 12, backgroundPerMinute: 60 });
  const musicPlayCounts = async (integrationId: string, remoteItemId: string, signal?: AbortSignal, priority: "foreground" | "background" = "foreground") => {
    signal?.throwIfAborted();
    const row = await db.selectFrom("integrations").select(["kind", "settings", "enabled"]).where("id", "=", integrationId).executeTakeFirst();
    if (!row || row.enabled !== 1 || !["plex", "navidrome"].includes(row.kind)) throw new AppError(ErrorCode.CONFLICT, "Choose an enabled music-count connection", 409);
    const settings = openSettings(row.settings, secretBox);
    if (typeof settings.url !== "string" || typeof settings.userId !== "string" || !settings.url || !settings.userId) throw new AppError(ErrorCode.CONFLICT, "Configure the exact music server account before inspecting counts", 409);
    if (row.kind === "plex") {
      if (typeof settings.token !== "string" || !settings.token) throw new AppError(ErrorCode.CONFLICT, "Configure the Plex connection token before inspecting counts", 409);
      const client = new MediaServerClient(clientHttp, "plex", { url: settings.url, token: settings.token, userId: settings.userId });
      return metadataGovernor.schedule("music-play-counts", priority, () => client.musicPlayCount(remoteItemId, signal), signal);
    }
    if (settings.authMode !== undefined && settings.authMode !== "apiKey" && settings.authMode !== "password") throw new AppError(ErrorCode.CONFLICT, "Choose an explicit Navidrome authentication mode", 409);
    if (typeof settings.clientName !== "string" || !settings.clientName.trim() || typeof settings.playerId !== "string" || !settings.playerId.trim()) throw new AppError(ErrorCode.CONFLICT, "Configure the existing Navidrome player name and ID before inspecting counts", 409);
    if (settings.authMode === "password" ? typeof settings.password !== "string" || !settings.password : typeof settings.apiKey !== "string" || !settings.apiKey) throw new AppError(ErrorCode.CONFLICT, "Save credentials for the selected Navidrome authentication mode", 409);
    const client = new NavidromePlayCountClient(clientHttp, {
      url: settings.url, userId: settings.userId, clientName: settings.clientName, playerId: settings.playerId,
      apiKey: typeof settings.apiKey === "string" ? settings.apiKey : "", authMode: settings.authMode ?? "apiKey",
      ...(typeof settings.password === "string" ? { password: settings.password } : {}),
    });
    return metadataGovernor.schedule("music-play-counts", priority, () => client.musicPlayCount(remoteItemId, signal), signal);
  };
  metadataGovernor.setPolicy("lastfm", { minIntervalMs: 1000, foregroundPerMinute: 6, backgroundPerMinute: 0 });
  const musicListeningGaps: MusicListeningGapReads = {
    topArtists: async (integrationId, period, limit, signal) => {
      signal?.throwIfAborted();
      const row = await db.selectFrom("integrations").select(["kind", "enabled", "settings"]).where("id", "=", integrationId).executeTakeFirst();
      if (!row || row.kind !== "lastfm" || row.enabled !== 1) throw new AppError(ErrorCode.CONFLICT, "Choose an enabled Last.fm listening connection", 409);
      const settings = openSettings(row.settings, secretBox);
      if (typeof settings.apiKey !== "string" || typeof settings.username !== "string") throw new AppError(ErrorCode.CONFLICT, "Save the Last.fm key and exact username before requesting listening suggestions", 409);
      const client = new LastFmListeningClient(publicHttp, { apiKey: settings.apiKey, username: settings.username });
      return metadataGovernor.schedule("lastfm", "foreground", () => client.topArtists(period, limit, signal), signal);
    },
    artistProfile: (mbid, signal) => metadataGovernor.schedule("musicbrainz", "foreground", () => musicBrainz.artistProfile(mbid, signal), signal),
    releaseGroupsPage: (mbid, signal) => metadataGovernor.schedule("musicbrainz", "foreground", () => musicBrainz.listReleaseGroupsPage(mbid, 0, signal), signal),
    // The resilient registered provider already owns its one-wire governor admission.
    releaseGroup: (mbid, signal) => metadata.fetchProvider("musicbrainz", { domain: "music", aliasValue: mbid }, { priority: "foreground", fresh: true, ...(signal ? { signal } : {}) }),
  };
  metadataGovernor.setPolicy("music-playlists", { minIntervalMs: 500, foregroundPerMinute: 12, backgroundPerMinute: 30 });
  const privateMusicPlaylistNative = createMusicPlaylistNativeFactory(db, {
    http: clientHttp, governor: metadataGovernor, ...(secretBox ? { secretBox } : {}),
    authorize: () => effectBroker.require("EXTERNAL_MUTATION", "music.playlist-publish"),
  });
  const musicPlaylists = createMusicPlaylistService(db, {
    roots: () => workbenchRegisteredRoots, native: id => privateMusicPlaylistNative(id, "foreground"), read: musicPlayCounts,
  });
  const privateHomeAssistantMqtt = createHomeAssistantMqtt(db, {
    ...(secretBox ? { secretBox } : {}), allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [],
    authorize: transaction => effectBrokerForDatabase(transaction ?? db).require("EXTERNAL_MUTATION", "home-assistant.publish"),
  });
  engine.registerHandler("home-assistant.publish", privateHomeAssistantMqtt.run, { concurrency: 1 });
  metadataGovernor.setPolicy("trakt-watchlist", { minIntervalMs: 1000, foregroundPerMinute: 12, backgroundPerMinute: 30 });
  const privateTraktWatchlistPorts = {
    http: publicHttp, credentials: metadataCredentials, governor: metadataGovernor,
    authorize: () => effectBroker.require("EXTERNAL_MUTATION", "trakt.watchlist-publish"),
  };
  const traktWatchlist = createTraktWatchlistService(db, { open: createTraktWatchlistAccess(privateTraktWatchlistPorts, "foreground") });
  const enqueueTraktWatchlist: TraktWatchlistEnqueue = async (transaction, type, payload, enqueueOptions) => (await engine.enqueueInTransaction(transaction, type, payload, enqueueOptions)).id;
  const traktWatchlistWorker = (ctx: JobContext, effect: "DB_MUTATE" | "EXTERNAL_MUTATION", operation: string) => ({
    open: createTraktWatchlistAccess(privateTraktWatchlistPorts, "background"),
    authorize: async (transaction?: Db) => {
      if (!ctx.assertActive) throw new AppError(ErrorCode.CONFLICT, "Current Trakt watchlist generation is unavailable", 409);
      await ctx.assertActive(transaction);
      await effectBrokerForDatabase(transaction ?? db).require(effect, operation);
      ctx.signal.throwIfAborted();
    },
  });
  engine.registerHandler("trakt.watchlist-sweep", ctx => runTraktWatchlistSweep(db, ctx, { ...traktWatchlistWorker(ctx, "DB_MUTATE", "trakt.watchlist-sweep"), enqueue: enqueueTraktWatchlist }), { concurrency: 1 });
  engine.registerHandler("trakt.watchlist-import", ctx => runTraktWatchlistImport(db, ctx, {
    ...traktWatchlistWorker(ctx, "DB_MUTATE", "trakt.watchlist-import"),
    authorize: async (transaction?: Db) => {
      const guard = traktWatchlistWorker(ctx, "DB_MUTATE", "trakt.watchlist-import");
      await guard.authorize(transaction); await effectBrokerForDatabase(transaction ?? db).require("EXTERNAL_READ", "trakt.watchlist-import"); ctx.signal.throwIfAborted();
    },
  }), { concurrency: 1 });
  engine.registerHandler("trakt.watchlist-publish", ctx => runTraktWatchlistPublish(db, ctx, traktWatchlistWorker(ctx, "EXTERNAL_MUTATION", "trakt.watchlist-publish")), { concurrency: 1 });
  engine.registerHandler("trakt.watchlist-tick", async ctx => {
    if (!ctx.withActiveTransaction) throw new Error("Current Trakt watchlist schedule generation is unavailable");
    return ctx.withActiveTransaction(async trx => {
      const current = await currentTraktWatchlistWitness(trx); if (!current) return { skipped: "disabled" };
      const { actorUserId, ...payload } = current;
      const result = await engine.enqueueInTransaction(trx, "trakt.watchlist-sweep", payload, { actorUserId, idempotencyKey: `trakt-watchlist-tick:${payload.settingsRevision}`, resourceRef: "trakt-watchlist", maxAttempts: 1 });
      return { jobId: result.id };
    });
  }, { concurrency: 1 });
  metadataGovernor.setPolicy("media-collections", { minIntervalMs: 1000, foregroundPerMinute: 12, backgroundPerMinute: 12 });
  const privateMediaCollectionsNative = createMediaCollectionsNativeFactory(db, {
    http: clientHttp, governor: metadataGovernor, ...(secretBox ? { secretBox } : {}),
    authorize: () => effectBroker.require("EXTERNAL_MUTATION", "media-collections.publish"),
  });
  const mediaServerCollections = createMediaServerCollectionService(db, { native: privateMediaCollectionsNative });
  const collectionWorkerOptions = (ctx: JobContext) => ({
    native: (integrationId: string) => privateMediaCollectionsNative(integrationId, "background"),
    authorize: async (transaction?: Db) => {
      if (!ctx.assertActive) throw new AppError(ErrorCode.CONFLICT, "Current collection publication generation is unavailable", 409);
      await ctx.assertActive(transaction); await effectBrokerForDatabase(transaction ?? db).require("EXTERNAL_MUTATION", "media-collections.publish"); ctx.signal.throwIfAborted();
    },
  });
  engine.registerHandler("media-collections.publish", ctx => runMediaServerCollectionPublish(db, ctx, collectionWorkerOptions(ctx)), { concurrency: 1 });
  engine.registerHandler("media-collections.sweep", ctx => runMediaServerCollectionSweep(db, ctx, {
    ...collectionWorkerOptions(ctx), enqueue: async (transaction, operationId, ruleId, actorId) => (await engine.enqueueInTransaction(transaction, "media-collections.publish", { operationId }, { actorUserId: actorId, resourceRef: `media-collection:${ruleId}`, idempotencyKey: `media-collection:${operationId}`, maxAttempts: 1, timeoutMs: 1_800_000 })).id,
  }), { concurrency: 1 });
  const playlistWorkerOptions = (ctx: JobContext) => ({
    roots: () => workbenchRegisteredRoots, native: (id: string) => privateMusicPlaylistNative(id, "background"),
    read: (integrationId: string, remoteItemId: string, signal?: AbortSignal) => musicPlayCounts(integrationId, remoteItemId, signal, "background"),
    authorize: async (transaction?: Db) => {
      if (typeof ctx.assertActive !== "function") throw new AppError(ErrorCode.CONFLICT, "Current playlist job generation is unavailable", 409);
      await ctx.assertActive(transaction);
      await effectBrokerForDatabase(transaction ?? db).require("EXTERNAL_MUTATION", "music.playlist-publish");
      ctx.signal.throwIfAborted();
    },
  });
  engine.registerHandler("music.playlist-observe", ctx => runMusicPlaylistObservations(db, ctx, {
    ...playlistWorkerOptions(ctx),
    authorize: async (transaction?: Db) => {
      if (typeof ctx.assertActive !== "function") throw new AppError(ErrorCode.CONFLICT, "Current playlist observation generation is unavailable", 409);
      await ctx.assertActive(transaction);
      await effectBrokerForDatabase(transaction ?? db).require("EXTERNAL_READ", "music.playlist-observe");
      ctx.signal.throwIfAborted();
    },
  }), { concurrency: 1 });
  engine.registerHandler("telegram.configure-webhook", ctx => telegramDownloadActions.configureWebhook(ctx), { concurrency: 1 });
  engine.registerHandler("music.playlist-publish", ctx => runMusicPlaylistPublish(db, ctx, playlistWorkerOptions(ctx)), { concurrency: 1 });
  engine.registerHandler("music.playlist-sweep", ctx => runMusicPlaylistPolicySweep(db, ctx, playlistWorkerOptions(ctx), async (transaction, operationId, playlistId, actorId) => {
    const result = await engine.enqueueInTransaction(transaction, "music.playlist-publish", { operationId }, { actorUserId: actorId, resourceRef: `music-playlist:${playlistId}`, idempotencyKey: `music-playlist:${operationId}`, maxAttempts: 1 });
    return result.id;
  }), { concurrency: 1 });
  engine.registerHandler("music.play-counts-refresh", ctx => runMusicPlayCountRefresh(db, ctx, {
    roots: () => workbenchRegisteredRoots,
    read: (integrationId, remoteItemId, signal) => musicPlayCounts(integrationId, remoteItemId, signal, "background"),
    authorize: async transaction => {
      await effectBrokerForDatabase(transaction ?? db).require("EXTERNAL_READ", "music.play-counts-refresh");
    },
  }), { concurrency: 1 });
  engine.registerHandler("comics.creators-index", ctx => executeComicCreatorIndex(db, ctx, {
    creators: comicIssueCreators, roots: () => workbenchRegisteredRoots,
    authorize: async transaction => { await effectBrokerForDatabase(transaction ?? db).require("READ", "comics.creators-index"); },
  }), { concurrency: 1 });
  engine.registerHandler("audiobooks.publish", async (ctx) => {
    const { editionId, integrationId, folder } = ctx.payload as {
      editionId: string;
      integrationId: string;
      folder: string;
    };
    const result = await publishToAudiobookshelf(integrationId, folder, "book");
    await events.append(result.published ? "audiobook.published" : "audiobook.publish.skipped", {
      correlationId: ctx.correlationId,
      resourceRef: `audiobook-edition:${editionId}`,
      payload: { itemId: result.itemId, note: result.note },
    });
    return result;
  });

  // Podcast publishing residual (M38 → closed at M39): the SAME publisher publishes an episode file to
  // an Audiobookshelf podcast library — no PodcastAudiobookshelfService.
  engine.registerHandler("podcasts.publish", async (ctx) => {
    const { episodeId, integrationId, folder } = ctx.payload as {
      episodeId: string;
      integrationId: string;
      folder: string;
    };
    const result = await publishToAudiobookshelf(integrationId, folder, "podcast");
    await events.append(result.published ? "podcast.published" : "podcast.publish.skipped", {
      correlationId: ctx.correlationId,
      resourceRef: `podcast-episode:${episodeId}`,
      payload: { itemId: result.itemId, note: result.note },
    });
    return result;
  });

  // Reuse canonical bounded registration, including no-overwrite, ownership and
  // source identity fences. A comic job never walks an arbitrary caller root.
  engine.registerHandler("comics.library-scan", async (ctx) => {
    const { root: requestedRoot } = (ctx.payload ?? {}) as { root?: string };
    const contained = await containPath(requestedRoot ?? comicLibraryRoot,
      workbenchRegisteredRoots.filter((root) => root.kind === "library" && root.domain === "comic"));
    const root: RegisteredRoot = { ...contained.root, path: contained.absolutePath };
    const total: ExistingLibraryReport = {
      rootId: root.id, mode: "apply", examined: 0, matched: 0, registered: 0,
      ownershipReconciled: 0, review: 0, skipped: 0, cursor: null, complete: false, examples: [],
    };
    for (let pageNumber = 0; pageNumber < 200 && total.examined < 100000; pageNumber++) {
      await ctx.assertActive?.();
      const page = await scanExistingLibrary(db, root, {
        mode: "apply", cursor: total.cursor, signal: ctx.signal,
        onProgress: (progress) => ctx.setProgress(total.examined + progress.examined, null, "files",
          `${total.registered + progress.registered} registered; ${total.review + progress.review} need review`),
      });
      for (const key of ["examined", "matched", "registered", "ownershipReconciled", "review", "skipped"] as const)
        total[key] += page[key];
      total.cursor = page.cursor;
      total.complete = page.complete;
      total.examples.push(...page.examples.slice(0, Math.max(0, 100 - total.examples.length)));
      await ctx.checkpointResult?.(total);
      if (!total.cursor) break;
    }
    const result = { ...total, scanned: total.examined, imported: total.registered };
    await events.append("comics.library.scanned", {
      correlationId: ctx.correlationId,
      payload: { root: root.path, scanned: result.scanned, imported: result.imported,
        skipped: result.skipped, review: result.review, complete: result.complete },
    });
    // Newly scanned series may carry Mylar's cvinfo: link and follow them without waiting for the
    // next scheduled adoption run.
    await engine.enqueue("comics.adopt", {}, { idempotencyKey: `comics-adopt:${ctx.jobId}` });
    return result;
  });

  // Comics without Mylar: link series to ComicVine from Mylar's cvinfo files, follow them, and keep
  // one comic-series monitor source per followed series. The source records ComicVine's issues as
  // monitored issues; Hunt then searches the missing ones (GetComics first, then the indexers).
  engine.registerHandler("comics.adopt", async (ctx) => {
    if (!(await comicLibraryWritable(comicLibraryRoot)))
      return { waiting: "The comic library is read-only; Mediarr takes comics over once it can write there." };
    const adopted = await adoptComicSeriesFromCvinfo(db, { signal: ctx.signal });
    const sources = await syncComicSeriesMonitorSources(db, monitor);
    const huntCampaignCreated = await ensureComicsHuntCampaign(db, hunt);
    const result = { ...adopted, sources, huntCampaignCreated };
    if (adopted.linked > 0 || sources.created > 0)
      await events.append("comics.adopted", { correlationId: ctx.correlationId, jobId: ctx.jobId, payload: result });
    return result;
  });

  // monitor.tick (M26): ONE loop drives all recurring sources. Drain up to N due sources/run so
  // a backlog clears without a per-domain scheduler.
  engine.registerHandler("monitor.tick", async () => {
    let processed = 0;
    const summary = { sources: 0, discovered: 0, acquired: 0 };
    for (let i = 0; i < 20; i++) {
      const r = await monitor.tick();
      if (!r.sourceId) break;
      processed++;
      summary.sources++;
      summary.discovered += r.discovered;
      summary.acquired += r.acquired;
    }
    // V3-H10a: recover any acquisition intent whose inline onAcquire never completed (a crash between
    // the discovered-item commit and onAcquire). Exactly-once via the intent's CAS claim.
    const recovered = await monitor.dispatchAcquisitions();
    return { processed, ...summary, recoveredAcquisitions: recovered.acquired };
  });

  // R10.2: EXECUTE requested backfills. A separate loop from future ticks (history walks are their
  // own operation). Each run drives a bounded number of batches across sources with a pending
  // backfill; resumable — a source stays not-done until its history is exhausted / the bound is met.
  engine.registerHandler("monitor.backfill", async () => {
    const pending = await db
      .selectFrom("monitorable_sources")
      .select(["id"])
      .where("backfill_state", "is not", null)
      .execute();
    const summary = { sources: 0, acquired: 0, completed: 0 };
    for (const { id } of pending) {
      // drive a few batches per source per run so a long history clears without starving others
      for (let batch = 0; batch < 5; batch++) {
        const r = await monitor.runBackfill(id);
        summary.acquired += r.acquired; // r.acquired is per-batch; sum across batches
        if (r.done) {
          summary.completed++;
          break;
        }
      }
      summary.sources++;
    }
    return summary;
  });

  // S13: the bounded orphan walk behind POST /ownership/findings. Roots are re-constrained to the
  // managed library roots here too; the job result is the stored finding the route returns.
  engine.registerHandler("ownership.orphans", async (ctx) => {
    const nodePath = await import("node:path");
    const { roots, previousJobId } = (ctx.payload ?? {}) as {
      roots?: string[];
      previousJobId?: string | null;
    };
    const managed = [libraryRoots.movie, libraryRoots.series]
      .filter(Boolean)
      .map((root) => nodePath.resolve(root));
    const safeRoots = (Array.isArray(roots) ? roots : [])
      .filter((root): root is string => typeof root === "string")
      .map((root) => nodePath.resolve(root))
      .filter((root) =>
        managed.some((managedRoot) => root === managedRoot || root.startsWith(managedRoot + nodePath.sep))
      )
      .slice(0, 32);
    if (!safeRoots.length) throw new Error("Orphan inventory requires a managed root");
    let previous = null;
    if (previousJobId) {
      const last = await db.selectFrom("jobs").select(["id", "result"])
        .where("type", "=", "ownership.orphans")
        .where("idempotency_key", "=", orphanInventoryKey(safeRoots))
        .where("status", "=", "succeeded")
        .orderBy("queued_at", "desc")
        .executeTakeFirst();
      previous = readOrphanInventory(last?.result, safeRoots);
      if (previous && last?.id !== previousJobId) return previous;
      if (!previous?.nextCursor) throw new Error("Orphan inventory continuation is unavailable");
    }
    const result = await ownership.scanOrphans(safeRoots, {
      maxFiles: 250_000,
      maxOrphans: MAX_ORPHAN_FINDINGS,
      cursor: previous?.nextCursor ?? null,
      signal: ctx.signal,
    });
    return appendOrphanInventory(safeRoots, previous, result);
  });

  const completeDomainImportForRuntime = async (intent: DomainImportIntent, completionAuthority: DomainImportAuthority, resume = false) => {
        const importPolicy = withImportFloor({ preferHardlink: true, allowReflink: true, allowMove: true });
        if (intent.domain === "podcast") return new PodcastEpisodeImport(db, publicHttp, {
          importPolicy, podcastLibraryRoot, completionAuthority, authorizeWrite: authorizeFilesystemWrite,
        }).recover(intent.planId, completionAuthority.signal, resume);
        if (intent.domain === "periodical") return new PeriodicalIssueImport(db, publicHttp, {
          importPolicy, libraryRoot: periodicalLibraryRoot, completionAuthority, authorizeWrite: authorizeFilesystemWrite,
        }).recover(intent.planId, completionAuthority.signal, resume);
        if (intent.domain === "creator") return new CreatorAcquisition(db, creatorExtractor, {
          importPolicy, libraryRoot: creatorLibraryRoot, completionAuthority, authorizeWrite: authorizeFilesystemWrite,
        }).recover(intent.planId, resume);
        const sourceRoot = domainImportString(intent.data.sourceRoot);
        if (!workbenchRegisteredRoots.some(root => root.kind === "downloads" && path.resolve(root.path) === path.resolve(sourceRoot)))
          throw new DomainImportCompletionConflict("original Comic download root is no longer registered", intent.planId);
        const witness = domainImportRecord(intent.data.acquisitionWitness);
        const acquisitionWitness = await readComicImportAcquisitionWitness(db, domainImportString(witness.grabId));
        const tagSetting = await db.selectFrom("app_settings").select("value").where("key", "=", "comics.writeComicInfo").executeTakeFirst();
        return recoverComicImport(db, intent.planId, {
          sourceRoot, outputPath: sourceRoot, resourceRef: domainImportString(intent.data.resourceRef),
          libraryRoot: comicLibraryRoot, importPolicy, completionAuthority, acquisitionWitness,
          preserveSource: acquisitionWitness.preserveSource === true, writeComicInfo: tagSetting?.value === "true",
        }, resume);
  };
  engine.registerHandler("domain.import-recover", async ctx => {
    const input = domainImportRecoveryJob.parse(ctx.payload);
    if (!ctx.assertActive) throw new DomainImportCompletionConflict("current recovery job fence is unavailable", input.planId);
    await ctx.assertActive();
    const record = await readDomainImport(db, input.planId);
    if (record.row.payload_sha256 !== input.payloadSha256 ||
      (await readDomainImportRecoveryState(db, input.planId)).evidenceRevision !== input.evidenceRevision)
      throw new DomainImportCompletionConflict("reviewed original import evidence changed before recovery", input.planId);
    if (!(await db.selectFrom("domain_import_completion_reviews").select("id").where("id", "=", input.reviewId)
      .where("plan_id", "=", input.planId).where("job_id", "=", ctx.jobId).where("actor_id", "=", input.actorId)
      .where("payload_sha256", "=", input.payloadSha256).where("review_revision", "=", input.reviewRevision)
      .where("evidence_revision", "=", input.evidenceRevision).executeTakeFirst()))
      throw new DomainImportCompletionConflict("immutable recovery review binding changed", input.planId);
    const job = await db.selectFrom("jobs").select("id").where("id", "=", ctx.jobId)
      .where("type", "=", "domain.import-recover").where("actor_user_id", "=", input.actorId)
      .where("payload", "=", JSON.stringify(input)).where("status", "=", "running").where("cancel_requested", "=", 0).executeTakeFirst();
    if (!job) throw new DomainImportCompletionConflict("recovery job binding changed", input.planId);
    const resourceRef = ({ podcast: "podcast-episode", periodical: "periodical-issue", creator: "creator-media", comic: "comic-issue" } as const)[record.intent.domain] + ":" + record.intent.entityId;
    await ctx.setPhase("verifying-original-domain-import");
    const result = await completeDomainImportForRuntime(record.intent, { ...domainImportAuthority(ctx, resourceRef), reviewId: input.reviewId }, true);
    return { planId: input.planId, domain: record.intent.domain, recovered: true, result };
  }, { concurrency: 1 });

  // S4: retire import executions a crash interrupted — release their space reservations and
  // remove the `.mediarr-partial` files the journal recorded by exact (dev, ino).
  engine.registerHandler("import.sweep-interrupted", async (ctx) => {
    const interrupted = await sweepInterruptedImports(db, { authorizeWrite: authorizeFilesystemWrite, signal: ctx.signal });
    const completions = await recoverDomainImportCompletions(db, ctx, {
      review: async (planId, payloadSha256, reason) => {
        const changed = await db.transaction().execute(async trx => {
          await assertDomainImportAuthority(trx, domainImportAuthority(ctx, `import-plan:${planId}`, false));
          const result = await trx.updateTable("domain_import_completions").set({ status: "needs_review",
            result: JSON.stringify({ planId, reason }) })
            .where("plan_id", "=", planId).where("payload_sha256", "=", payloadSha256).where("status", "=", "pending").executeTakeFirst();
          await assertDomainImportAuthority(trx, domainImportAuthority(ctx, `import-plan:${planId}`, false));
          return Number(result.numUpdatedRows) === 1;
        }).catch(() => false);
        return changed;
      },
      reportInvalid: async (planId, reason) => { await events.append("import.domain-completion.needs_review", {
        correlationId: ctx.correlationId, payload: { planId, reason, attachmentsChanged: false } }); },
      authority: intent => domainImportAuthority(ctx, ({ podcast: "podcast-episode", periodical: "periodical-issue",
        creator: "creator-media", comic: "comic-issue" } as const)[intent.domain] + ":" + intent.entityId),
      complete: (intent, authority) => completeDomainImportForRuntime(intent, authority),
      report: async (intent, outcome, reason) => {
        const resourceRef = ({ podcast: "podcast-episode", periodical: "periodical-issue", creator: "creator-media", comic: "comic-issue" } as const)[intent.domain] + ":" + intent.entityId;
        await events.append("import.domain-completion." + outcome, { correlationId: ctx.correlationId, resourceRef,
          payload: { planId: intent.planId, originalJobId: intent.originJobId, domain: intent.domain, outcome, reason } });
      },
    });
    return { ...interrupted, completions };
  });

  // M29: reconcile torrent-client state into the ownership graph. Torrents arrive in the payload
  // (from a qBittorrent-class reconciliation source); a client outage simply means no re-ingest — it
  // NEVER produces an unsafe decision, because deletion planning re-verifies filesystem identity.
  engine.registerHandler("ownership.reconcile", async (ctx) => {
    const { torrents, full, clientId } = (ctx.payload ?? {}) as {
      torrents?: TorrentInfo[];
      full?: boolean;
      clientId?: string;
    };
    // R12: a full snapshot for a client also deactivates its vanished torrents (stale-owner cleanup)
    if (full && clientId) {
      const res = await ownership.reconcileClientSnapshot(clientId, torrents ?? []);
      await events.append("ownership.reconciled", {
        correlationId: ctx.correlationId,
        payload: { ...res, full: true, clientId },
      });
      return res;
    }
    let ingested = 0;
    let missing = 0;
    for (const t of torrents ?? []) {
      const res = await ownership.ingestTorrent(t);
      ingested += 1;
      if (res.missing) missing += 1;
    }
    await events.append("ownership.reconciled", {
      correlationId: ctx.correlationId,
      payload: { ingested, missing },
    });
    return { ingested, missing };
  });

  // TODO 340 — the generic Library Integrity repair-plan executor. Every finding class registers its
  // read-only planner, per-step precondition re-check and idempotent step effect; the executor owns
  // durable plans/tokens, drift refusal, per-step status, resume and gating. Execution is this job.
  const integrityRepairs = new IntegrityRepairExecutor({
    db,
    enqueue: (type, payload, options) => engine.enqueue(type, payload, options),
    jobStatus: async (jobId) => (await engine.get(jobId))?.status ?? null,
    appendEvent: (type, options) => events.append(type, options),
    publishCommitted: (event) => events.publishCommitted(event),
    authorize: async (connection, op) => (await authorizeDatabaseMutation(connection, op)) !== null,
  });
  registerIntegrityRepairClasses(integrityRepairs, db, {
    corruption: { commands, mode, authorizeDatabaseMutation, workbench },
    roots: () => workbench.roots(),
    outbox,
    attention,
    ...(secretBox ? { secretBox } : {}),
  });
  const authorizeIntegrityRepair = async (connection: Db, op: string) =>
    (await authorizeDatabaseMutation(connection, op)) !== null;
  integrityRepairs.register(staleFileRecordRepair({
    roots: () => workbench.roots(), authorize: authorizeIntegrityRepair,
  }));
  integrityRepairs.register(audiobookCorruptionRepair({
    roots: () => workbench.roots(), recycler: guardedRecycle,
    authorize: authorizeIntegrityRepair,
    allowsDestructive: async () => (await mode.semantics()).allowsDestructive,
  }));
  integrityRepairs.register(podcastCorruptionRepair({
    roots: () => workbench.roots(), recycler: guardedRecycle,
    authorize: authorizeIntegrityRepair,
    allowsDestructive: async () => (await mode.semantics()).allowsDestructive,
  }));
  integrityRepairs.register(musicCorruptionRepair({
    roots: () => workbench.roots(), recycler: guardedRecycle,
    authorize: authorizeIntegrityRepair,
    allowsDestructive: async () => (await mode.semantics()).allowsDestructive,
    allowsRegisteredRootWrites: () => !options.appConfig?.mediaRootsReadOnly,
    removalBlocked: async (connection, albumId, editionId) =>
      (await commands.musicRenditionRemovalBlockerView(albumId, editionId, connection)) !== null,
  }));
  engine.registerHandler("integrity.repair-execute", (ctx) => integrityRepairs.run(ctx));

  // M30 — execute a DURABLE reviewed plan by id. The plan (and the evidence it was reviewed against)
  // lives in the database, so the job payload carries no mappings a caller could have tampered with.
  engine.registerHandler("workbench.scan", ctx => runWorkbenchScan(ctx, db, workbench), { concurrency: 1 });
  engine.registerHandler("cleanup.observe-weekly", ctx => observeWeeklyCleanup({ ctx, db, roots: () => workbench.roots(), attention }), { concurrency: 1 });
  engine.registerHandler("periodicals.archive-retention", async ctx => {
    const input = periodicalRetentionArchivePayloadSchema.parse(ctx.payload);
    const result = await queuePeriodicalRetentionArchives(db, { workbench, libraryRoots, effectBroker, effectBrokerForDatabase, authorizeDatabaseMutation }, { ...input, ctx });
    const current = await db.selectFrom("periodical_publications").select(["retention_action", "retention_revision"]).where("identity_id", "=", input.publicationId).executeTakeFirst();
    if (current?.retention_action === "archive" && current.retention_revision === input.policyRevision) {
      const fingerprint = `periodical-archive-policy:${input.publicationId}`;
      if (result.held) await attention.raise({ fingerprint, kind: "periodical-archive-policy-held", severity: "warning",
        title: "Periodical archive policy needs review", detail: "Some issue archives need fresh review. Verified queued moves retain their journal and recovery path; no recycle fallback was used.",
        source: "periodicals", affected: { publicationId: input.publicationId }, actions: ["resolve"] });
      else await attention.recover(fingerprint);
    }
    return result;
  }, { concurrency: 1 });
  const clientVpn = new DownloadClientVpn(db, new SafeHttpClient({ allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [], retries: 0, maxRedirects: 0 }), secretBox);
  engine.registerHandler("download-clients.vpn-observe", ctx => observeDownloadClientVpns({ ctx, db, service: clientVpn, attention }), { concurrency: 1 });
  engine.registerHandler("workbench.executePlan", async (ctx) => {
    const { planId, safeMode } = ctx.payload as { planId: string; safeMode?: boolean };
    // R5 central mutation boundary: Safe Mode / Observe forces plan-only regardless of the request.
    const decision = await mutationGuard.authorize("workbench.executePlan", "destructive");
    const forced = safeMode === true || decision.planOnly;
    const result = await workbench.executePlan(planId, { safeMode: forced, jobId: ctx.jobId });
    await events.append("workbench.planExecuted", {
      correlationId: ctx.correlationId,
      payload: {
        planId,
        imported: result.imported,
        failed: result.failed,
        planOnly: result.planOnly,
        stale: result.stale,
        conflicts: result.conflicts.map((c) => c.code),
      },
    });
    // A stale plan is operator-actionable: surface it rather than letting it die inside a job result.
    if (result.stale) {
      await attention.raise({
        fingerprint: `workbench:plan:${planId}:stale`,
        kind: "import-reconciliation",
        severity: "warning",
        title: "A reviewed Workbench plan needs renewed review",
        explanation: {
          what: "The remaining Workbench import steps were stopped for renewed review.",
          why: "The source files or library changed after review, so the plan no longer matches.",
          impact: "Unfinished steps remain blocked; previously completed imports remain recorded.",
          dataSafety: "Review the retained completion receipts as well as the remaining steps before choosing recovery.",
          attempted: "Mediarr re-checked retained output and unfinished work, then stopped further effects.",
          recommended: "Open the Workbench and inspect the conflicts. Resume only while retained target evidence is valid; otherwise review a new plan for unfinished items.",
        },
        detail: result.conflicts.map((c) => `${c.code}: ${c.message}`).join("\n"),
        source: "workbench",
        affected: result.conflicts.map((c) => c.sourcePath ?? planId),
        actions: ["snooze", "resolve"],
      });
    }
    return result;
  });

  /**
   * Import List sync (§7). An EXTERNAL fetch, so it is guarded like any other: suppressed modes stop
   * it. Health, last/next run and the error are always recorded — a list that fails silently is
   * indistinguishable from one with nothing new, which is exactly how a library quietly stops growing.
   */
  // Queues a sync for every list whose interval has elapsed. Each sync is the same guarded job the
  // "sync now" button queues; one job per list at a time.
  engine.registerHandler("lists.sweep", async () => {
    const due = await listSync.dueSources();
    let queued = 0;
    for (const sourceId of due) {
      try {
        await engine.enqueue("lists.sync", { sourceId }, { idempotencyKey: `lists-sync:${sourceId}` });
        queued++;
      } catch {
        // refused at admission (runtime mode): the guard recorded it; the next sweep tries again
      }
    }
    return { due: due.length, queued };
  });

  engine.registerHandler("lists.sync", async (ctx) => {
    const { sourceId } = ctx.payload as { sourceId: string };
    const decision = await mutationGuard.authorize("lists.sync", "mutate");
    if (!decision.allowed) {
      await listSync.recordRun(sourceId, { items: 0, error: `suppressed: ${decision.reason}` });
      return { skipped: decision.reason };
    }
    if (!(await isExtensionEnabled(db, "mediarr.lists.url"))) {
      await listSync.recordRun(sourceId, { items: 0, error: "suppressed: the list extension is disabled" });
      return { skipped: "the list extension is disabled" };
    }
    try {
      const source = await db
        .selectFrom("list_sources")
        .selectAll()
        .where("id", "=", sourceId)
        .executeTakeFirstOrThrow();
      if (Number(source.enabled) !== 1) return { skipped: "List is paused" };
      const result = await listSync.sync(sourceId, { signal: ctx.signal });
      const materialized = await materializeListSource(db, sourceId, {
        signal: ctx.signal,
        resolveBookAuthor: createListBookAuthorResolver(
          db,
          (query, limit, signal) =>
            metadataGovernor.schedule(
              "openlibrary",
              "background",
              () => openLibrary?.searchWorks(query, limit, signal) ?? Promise.resolve([]),
              signal
            ),
          { signal: ctx.signal }
        ),
      });
      if (source.domain === "book") {
        for (const item of materialized.items) {
          ctx.signal.throwIfAborted();
          if (!item.identityId || item.status === "skipped") continue;
          // New Work + default format creation already committed atomically in materialization.
          // Replays derive fulfillment without replacing operator-managed format targets.
          await bookMonitoring.recompute(item.identityId);
        }
      }
      // ST063: apply the list's own choice to titles that left it (never a deletion)
      const removals = await applyListRemovals(db, sourceId);
      if (source.domain === "book")
        for (const item of removals.unmonitored) {
          ctx.signal.throwIfAborted();
          if (item.identityId) await bookMonitoring.recompute(item.identityId);
        }
      if (removals.flagged.length > 0)
        await attention.raise({
          fingerprint: `lists:${sourceId}:removed-review`,
          kind: "integration",
          severity: "info",
          title: `Titles left list "${source.name}"`,
          detail: `${removals.flagged.length} title(s) are no longer on this list and wait for your review: ${removals.flagged
            .slice(0, 5)
            .map((item) => (item.year ? `${item.title} (${item.year})` : item.title))
            .join(", ")}${removals.flagged.length > 5 ? ", …" : ""}. Nothing was changed in the library.`,
          source: "import-lists",
          affected: [sourceId],
          actions: ["open:/import-lists", "snooze", "resolve"],
        });
      const partialError = materialized.errors.length
        ? materialized.errors.slice(0, 5).join("; ")
        : null;
      await listSync.recordRun(sourceId, {
        items: result.added.length + result.stillPresent + result.returned.length,
        error: partialError,
      });
      // ST062: say when the per-run limit held titles back; clear it once a run fits
      if (materialized.held > 0)
        await attention.raise({
          fingerprint: `lists:${sourceId}:run-limit`,
          kind: "integration",
          severity: "info",
          title: `List "${source.name}" reached its per-run limit`,
          detail: `${materialized.added} titles were added; ${materialized.held} more wait for the next runs. Raise "Maximum per run" on the list to add them sooner.`,
          source: "import-lists",
          affected: [sourceId],
          actions: ["open:/import-lists"],
        });
      else await attention.recover(`lists:${sourceId}:run-limit`);
      if (partialError)
        await attention.raise({
          fingerprint: `lists:${sourceId}:failing`,
          kind: "integration",
          severity: "warning",
          title: "Some list items need review",
          detail: partialError,
          source: "import-lists",
          affected: [sourceId],
          actions: ["retest", "snooze", "resolve"],
        });
      // SN091: a clean run closes the list's earlier failure incident by itself
      else await attention.recover(`lists:${sourceId}:failing`);
      await events.append("lists.synced", {
        correlationId: ctx.correlationId,
        payload: {
          sourceId,
          added: result.added.length,
          absent: result.newlyAbsent.length,
          removal: {
            choice: removals.choice,
            unmonitored: removals.unmonitored.length,
            flagged: removals.flagged.length,
            handled: removals.items.length,
          },
          materialized: {
            added: materialized.added,
            monitored: materialized.monitored,
            existing: materialized.existing,
            skipped: materialized.skipped,
          },
        },
      });
      return { ...result, materialized, removals: { choice: removals.choice, items: removals.items } };
    } catch (err) {
      const message = (err as Error).message;
      await listSync.recordRun(sourceId, { items: 0, error: message });
      await attention.raise({
        fingerprint: `lists:${sourceId}:failing`,
        kind: "integration",
        severity: "warning",
        title: "An import list is failing",
        detail: message,
        source: "import-lists",
        affected: [sourceId],
        actions: ["retest", "snooze", "resolve"],
      });
      throw err;
    }
  });

  // Bandwidth windows (master TODO 163): push the active window's limits into each client that
  // supports them, only when the window changes. A client never given a schedule is never touched.
  // Torrent-client discovery for the ownership graph (TODO 127): read-only client listings, so
  // cross-seeded torrents sharing an inode are known before any deletion is planned.
  engine.registerHandler("ownership.client-sync", async (ctx) => {
    const summary = await syncClientOwnership({
      db,
      ownership,
      adapterFor: (kind) => {
        try {
          return clientRegistry.get(kind);
        } catch {
          return null;
        }
      },
      configFor: (client) => toClientConfig(client, secretBox),
      mapPath: async (client, reportedPath) => {
        const mapper = new RemotePathMapper(
          importPathMappings(client.kind, toClientConfig(client, secretBox).settings)
        );
        const contained = await mapper.resolveContained(reportedPath);
        if (contained) return contained.path;
        // A file that no longer exists cannot be realpath-contained, but it is still evidence: map it
        // lexically (no dot segments) so the graph records it as missing data.
        const lexical = mapper.toLocal(reportedPath);
        if (!lexical || lexical.replace(/\\/g, "/").split("/").includes("..")) return null;
        const absent = await lstat(lexical).then(
          () => false,
          () => true
        );
        return absent ? path.resolve(lexical) : null;
      },
    });
    await events.append("ownership.client-synced", {
      correlationId: ctx.correlationId,
      payload: { clients: summary },
    });
    for (const client of summary) {
      const fingerprint = `ownership:client-inventory:${client.clientId}`;
      if (!client.complete) await attention.raise({
        fingerprint, kind: "download-reconciliation", severity: "warning", title: "Client ownership inventory is incomplete",
        detail: "The client inventory could not prove a complete current view. Existing ownership claims are retained; inspect client connectivity, file mappings and inventory support before cleanup.",
        source: "ownership.client-sync", affected: { clientId: client.clientId }, actions: ["resolve"],
      });
      else {
        const incidents = await db.selectFrom("attention_incidents").select("id")
          .where("fingerprint", "=", fingerprint).where("state", "in", ["open", "snoozed"]).execute();
        for (const incident of incidents) await attention.resolve(incident.id);
      }
    }
    return { clients: summary };
  });

  const torrentRetirement = new TorrentRetirementService({ db, engine, registry: clientRegistry,
    ...(secretBox ? { secretBox } : {}), brokerFor: effectBrokerForDatabase, ownership, privateCorrelations });
  engine.registerHandler("torrent.retire", (ctx) => torrentRetirement.execute(ctx), { concurrency: 1 });
  engine.registerHandler("torrent.retire-reconcile", async (ctx) => {
    const result = await torrentRetirement.reconcile(ctx);
    if (result.status === "needs_review" && "reason" in result && result.reason === "target_present_after_dispatch")
      await attention.raise({
        fingerprint: `torrent-retirement:review-again:${result.id}`, kind: "download-reconciliation", severity: "warning",
        title: "Torrent still present after an uncertain removal",
        detail: "Fresh complete client observations still contain the reviewed torrent. Open the retirement review again before choosing a new removal attempt.",
        source: "download-recovery", affected: { retirementId: result.id, correlationId: ctx.correlationId }, actions: ["resolve"],
      });
    return result;
  }, { concurrency: 1 });

  engine.registerHandler("clients.bandwidth", async () => {
    // FE010: a remote stream asks for a stricter limit; the same guarded pass applies it
    const override = await remoteStreamOverride(db);
    const result = await applyBandwidthSchedules({
      db,
      override,
      adapterFor: (kind) => {
        try {
          return clientRegistry.get(kind);
        } catch {
          return null;
        }
      },
      authorize: async () => {
        const grant = await effectBroker.authorize("EXTERNAL_MUTATION", "download.setTransferLimits");
        return grant.granted ? grant.capability : null;
      },
      configFor: (client) => toClientConfig(client, secretBox),
    });
    if (!("skipped" in result) && result.failed.length === 0)
      await recordRemoteStreamApplied(db, override !== null);
    return result;
  });

  // Seed handoff: each open seed contract's goal is pushed into the torrent client holding it and
  // re-asserted after a Mediarr restart (new boot id) or every few hours (client restarts).
  const seedHandoffBootId = randomUUID();
  engine.registerHandler("downloads.seed-handoff", async () =>
    runSeedHandoff({
      db,
      bootId: seedHandoffBootId,
      adapterFor: (kind) => {
        try {
          return clientRegistry.get(kind);
        } catch {
          return null;
        }
      },
      configFor: (client) => toClientConfig(client, secretBox),
      authorizeExternal: async () => {
        const grant = await effectBroker.authorize("EXTERNAL_MUTATION", "download.setSeedPolicy");
        return grant.granted ? grant.capability : null;
      },
      authorizeRecord: (trx) => authorizeDatabaseMutation(trx, "download.seed-handoff.record"),
    }), { concurrency: 1 });

  // FE010: reads the media servers' live sessions (nothing external changes) and asks for a
  // bandwidth pass when a remote stream starts or stops; that pass is the guarded mutation.
  engine.registerHandler("clients.remote-stream", async () =>
    runRemoteStreamCheck({
      db,
      servers: async () => {
        const rows = await db
          .selectFrom("integrations")
          .selectAll()
          .where("kind", "in", ["plex", "jellyfin", "emby"])
          .where("enabled", "=", 1)
          .execute();
        return rows.map((row) => ({
          sessions: async () => {
            const client = buildIntegrationClient(clientHttp, row, secretBox);
            if (!(client instanceof MediaServerClient)) return [];
            return client.liveSessions();
          },
        }));
      },
      externalChangesAllowed: async () =>
        (await effectBroker.authorize("EXTERNAL_MUTATION", "download.setTransferLimits")).granted,
      requestBandwidthPass: async () => {
        await engine.enqueue("clients.bandwidth", null, { idempotencyKey: "clients-bandwidth-now" });
      },
    })
  );

  /**
   * Notification sweep (§4): deliver digests that have accumulated, and release anything quiet hours
   * deferred once its window has closed. Both are bounded — a digest caps its lines and summarizes
   * the overflow rather than dumping everything that happened.
   */
  // Livestream lifecycle: re-probe waiting streams and acquire each final VOD once it exists.
  engine.registerHandler("creator.live-sweep", async () =>
    sweepPendingVods({
      db,
      extractor: creatorExtractor,
      enqueueAcquire: async (mediaId, representation) => {
        await engine.enqueue(
          "creator.acquire",
          { mediaId, representation, resolveSourcePolicy: true },
          { idempotencyKey: `creator:${mediaId}` }
        );
      },
    })
  );

  engine.registerHandler("notifications.sweep", async (ctx) => {
    const digitalReleases = await sweepDigitalReleaseReminders(db, { ctx, authorize: async trx => {
      if (!await authorizeDatabaseMutation(trx, "notifications.digital-release.observe")) throw new AppError(ErrorCode.EFFECT_DENIED, "Digital release reminders are held by the current runtime mode", 503);
    } });
    let digestsSent = 0;
    let deferredSent = 0;

    for (const targetId of await notificationDigests.pendingTargets()) {
      const digest = await notificationDigests.build(targetId);
      if (!digest) continue;
      const rendered = renderDigest(digest);
      await outbox.enqueue(
        "notification",
        {
          targetId,
          message: {
            event: "DIGEST",
            title: rendered.title,
            body: rendered.body,
            resourceRef: null,
            occurredAt: digest.until,
          },
          digestIncidentIds: digest.incidentIds,
        },
        { dedupeKey: `digest:${targetId}:${digest.until}` }
      );
      await notificationDigests.markDelivered(digest.incidentIds);
      digestsSent++;
    }

    for (const due of await notificationRouter.dueDeferred()) {
      const payload = await notificationRouter.messageFor(due.id);
      if (!payload) continue;
      await outbox.enqueue(
        "notification",
        {
          targetId: due.targetId,
          message: {
            event: payload.eventClass,
            title: `Mediarr: ${payload.title}`,
            body: payload.body,
            resourceRef: payload.resourceRef,
            occurredAt: payload.occurredAt,
            severity: payload.severity,
          },
          incidentId: due.id,
        },
        { dedupeKey: `incident:${due.id}` }
      );
      await notificationRouter.markDelivered(due.id);
      deferredSent++;
    }

    return { digestsSent, deferredSent, digitalReleases };
  });

  // M35 Operations sweep: run the Health Coach and reconcile its findings into the deduplicated
  // Attention Inbox (repeat findings increment one incident; cleared findings auto-resolve).
  engine.registerHandler("operations.sweep", async () => {
    const observedBefore=nowIso();
    const diagnoses = await healthCoach.diagnose();
    const active = new Set<string>();
    for (const d of diagnoses) {
      active.add(d.id);
      await attention.raise({
        fingerprint: d.id,
        kind: d.repair?.kind.split(":")[0] ?? "health",
        severity: d.id.startsWith("integration:") ? "warning" : "warning",
        title: d.problem,
        explanation: {
          what: d.problem,
          why: d.likelyCause,
          impact: d.impact,
          dataSafety: d.dataSafety,
          attempted: d.attempted,
          recommended: d.recommended,
        },
        detail: `${d.likelyCause}\nImpact: ${d.impact}\nData safety: ${d.dataSafety}`,
        source: "health-coach",
        affected: d.evidence,
        actions: [
          ...(d.id.startsWith("integration:") || d.id.startsWith("path-mapping:") ? ["open:/integrations"] : []),
          ...(d.id === "import-silence:episodes" ? ["open:/wanted?domain=series&state=missing"] : []),
          ...(d.id.startsWith("subtitle-cookie-expiry:") ? ["open:/subtitles"] : []),
          ...(d.repair ? ["retest", "snooze", "resolve"] : ["snooze", "resolve"]),
        ],
      });
    }
    // Only complete current diagnosis evidence closes older health findings; no page/500 cap.
    await attention.recoverAbsent("health-coach",[...active],observedBefore);
    // ledger #279: finish or revoke Music rendition release grants an interruption left active
    const renditionReleases = await commands.reconcileMusicRenditionReleases().catch(() => null);
    return { diagnoses: diagnoses.length, renditionReleases };
  });
  engine.registerHandler("operations.completion-observe", async (ctx) => {
    try {
      const result = await queueCompletionWebhooks(db, async (trx) => {
        ctx.signal.throwIfAborted();
        if (!ctx.assertActive) throw new Error("Completion observation requires a current execution fence");
        await ctx.assertActive(trx);
      });
      await attention.recover("operations:completion-monitor-unavailable");
      return result;
    } catch {
      ctx.signal.throwIfAborted();
      await attention.raise({ fingerprint: "operations:completion-monitor-unavailable", kind: "integration", severity: "warning",
        title: "Completion monitoring is unavailable", detail: "Check the completion targets, encryption key and current execution state. No successful external ping is inferred.",
        source: "completion-monitor", affected: [], actions: ["open:/system"] });
    }
    return { unavailable: true };
  }, { concurrency: 1 });

  // RSS sync: push-based acquisition — latest feed items matched to monitored targets.
  engine.registerHandler("rss.sync", async (ctx) => {
    await prepareIndexers();
    const policy = await loadDefaultPolicy(db);
    // M32: durable feed catch-up — restart-safe cursors + cross-run dedupe + gap detection.
    return orchestrator.rssSyncOnce(policy, {
      correlationId: ctx.correlationId,
      feedCatchup: true,
      signal: ctx.signal,
    });
  });

  // A denied sweep never touches the ledger. Due intents survive Observe and process restarts.
  engine.registerHandler("acquisition.delays", async (ctx) => {
    await prepareIndexers();
    return resumeAcquisitionDelays(
      db,
      orchestrator,
      async (resourceRef, slot, transaction) => {
        const guardDb = transaction ?? db;
        if (await new TombstoneService(guardDb).blockFor(resourceRef, slot)) return false;
        const guard = createMutationGuard(guardDb);
        const decision = await guard.authorize("acquisition.delays", "acquire");
        return decision.allowed;
      },
      ctx.signal,
      // P3-6 — tombstoned targets retire their delayed intent instead of rechecking forever.
      async (resourceRef, slot) => Boolean(await new TombstoneService(db).blockFor(resourceRef, slot))
    );
  });

  // FE082: grabs held while their download client was down get a fresh durable search once the
  // client answers again (never a replay of the held release). Rows stay held under Observe.
  // A failed import or download schedules a re-hunt with backoff (RecoveryService.scheduleRehunt),
  // but nothing ever started it: the item stayed missing while Attention said a re-hunt was planned.
  // This takes the re-hunts whose backoff has elapsed and queues the ordinary guarded search for
  // each. The due time is cleared once queued; the next failure of that item plans the next one.
  engine.registerHandler("recovery.rehunt-sweep", async (ctx) => {
    if (!(await createMutationGuard(db).authorize("recovery.rehunt-sweep", "acquire")).allowed)
      return { skipped: "acquisition is not allowed in the current runtime mode" };
    const due = await recovery.dueRehunts();
    // Each domain re-hunts through the same acquisition job as its manual "re-Hunt now" (routes/
    // recovery.ts): books by format through books.acquire, every other searchable kind through
    // acquire.search. A kind without an automatic search (or the adult domain while it is off)
    // stays due and untouched (audit 2026-12-24, finding 4).
    const adultOn = await adultEnabled(db);
    let queued = 0;
    let unsupported = 0;
    for (const rehunt of due) {
      const dispatch = rehuntDispatchFor(rehunt.resourceRef, rehunt.representation, adultOn);
      if (!dispatch) {
        unsupported++;
        continue;
      }
      try {
        const jobId = await queueRehuntOnce(db, rehunt, async (tx) =>
          (await engine.enqueueInTransaction(tx, dispatch.type, dispatch.payload, {
            resourceRef: rehunt.resourceRef,
            // an adult re-hunt never shares the sweep's correlation with the other domains
            correlationId: dispatch.adult ? randomUUID() : ctx.correlationId,
            idempotencyKey: `rehunt:${rehunt.resourceRef}:${rehunt.attempts}`,
          })).id
        );
        if (jobId !== null) queued++;
      } catch {
        continue; // refused at admission: stays due and is tried again on the next sweep
      }
    }
    return { due: due.length, queued, unsupported };
  });

  engine.registerHandler("acquisition.held-grabs", async () =>
    releaseHeldGrabs(db, {
      registry: clientRegistry,
      cipher: secretBox,
      allowed: async () => (await createMutationGuard(db).authorize("acquisition.held-grabs", "acquire")).allowed,
      enqueueSearch: (resourceRef, representationSlot, correlationId) =>
        engine.enqueue("acquire.search", { resourceRef, ...(representationSlot ? { representationSlot } : {}) }, { resourceRef, correlationId }),
    })
  );

  // Durable search for one resource (compat gateway / Seerr requests / manual commands).
  /**
   * Books acquisition (§6). Distinct from `acquire.search` only because the "representation" of a
   * book is its FORMAT and is supplied explicitly rather than enumerated from quality slots — the
   * rest of the path (guard, policy, orchestrator, journal) is the shared one.
   */
  engine.registerHandler("books.enrich", async (ctx) => {
    const { workIdentityId, title, year } = ctx.payload as {
      workIdentityId: string;
      title: string;
      year: number | null;
      provider: "openlibrary";
    };
    const report = await metadata.refresh(
      workIdentityId,
      "book",
      { title, ...(year != null ? { year } : {}) },
      { providerPriority: [...METADATA_REFRESH_CHAINS.book!] },
      "background"
    );
    // MetadataOrchestrator reports provider failures instead of throwing so the identity stays
    // usable. For this durable background job, turn that report into a bounded retry signal: the
    // already imported file remains successful, while transient provider downtime gets another
    // governed attempt rather than silently ending enrichment forever.
    if (report.providersFailed.some((failure) => failure.provider === "openlibrary")) {
      throw new Error("governed Open Library enrichment is temporarily unavailable");
    }
    return report;
  });

  engine.registerHandler("library.enrich", async (ctx) => {
    const { identityId, kind, title, year } = ctx.payload as {
      identityId: string;
      kind: "movie" | "series";
      title: string;
      year: number | null;
    };
    // Movies/series were the only library domains never wired for metadata enrichment, so their
    // artwork (poster/backdrop/overview) was never fetched. This durable background job runs the
    // same governed, cached, provenance-respecting orchestrator the other domains use. TMDB is the
    // primary source; TheTVDB is a secondary for series. With no provider credential configured the
    // orchestrator reports the provider as skipped and the item keeps its typographic fallback.
    const report = await metadata.refresh(
      identityId,
      kind,
      { title, ...(year != null ? { year } : {}) },
      { providerPriority: [...METADATA_REFRESH_CHAINS[kind]!] },
      "background"
    );
    // A refused key is the operator's to fix, not an outage to retry: say so once in Attention and
    // finish the job. The enrichment sweep picks the item up again a day later.
    for (const provider of ["tmdb", "tvdb"] as const) {
      const label = provider === "tmdb" ? "TMDB" : "TheTVDB";
      const fingerprint = `enrichment:credential-rejected:${provider}`;
      if (report.providersSkipped.some((f) => f.provider === provider && f.reason === "credential rejected"))
        await attention.raise({
          fingerprint,
          kind: "metadata-provider-credential-rejected",
          severity: "warning",
          title: `${label} rejects the configured API key`,
          detail: `${label} refused the API key${provider === "tvdb" ? " or PIN" : ""} under Integrations → Metadata providers, so it adds no artwork or episode data until the key is replaced.`,
          source: "library.enrich",
          actions: ["resolve"],
        });
      else if (
        METADATA_REFRESH_CHAINS[kind]!.includes(provider) &&
        !report.providersFailed.some((f) => f.provider === provider) &&
        !report.providersSkipped.some((f) => f.provider === provider && f.reason === "not configured")
      )
        await attention.recover(fingerprint);
    }
    if (report.providersFailed.some((f) => f.provider === "tmdb")) {
      throw new Error("governed TMDB enrichment is temporarily unavailable");
    }
    if (
      report.providersFailed.some((f) => f.provider === "tvdb") &&
      report.providersSkipped.some(
        (f) =>
          f.provider === "tmdb" &&
          (f.reason === "not configured" || f.reason === "no matching catalog entry")
      )
    ) {
      throw new Error("governed TheTVDB enrichment is temporarily unavailable");
    }
    // FE009: genres are known now; new-item rules run once, in their own guarded DB_MUTATE job.
    const ruleRef = `${kind}:${identityId}`;
    if (await newItemRulesMayApply(db, ruleRef).catch(() => false))
      await engine.enqueue("automation.new-item-rules", { resourceRef: ruleRef }, {
        resourceRef: ruleRef,
        correlationId: ctx.correlationId,
        idempotencyKey: `new-item-rules:${ruleRef}`,
      });
    return report;
  });

  engine.registerHandler("automation.new-item-rules", async (ctx) => {
    const { resourceRef } = ctx.payload as { resourceRef: string };
    const result = await applyNewItemRules(db, resourceRef);
    if (result.applied > 0)
      await events.append("automation.new_item_rules_applied", {
        correlationId: ctx.correlationId,
        jobId: ctx.jobId,
        resourceRef,
        payload: result,
      });
    return result;
  });

  /**
   * Provider-backed collection refresh. The provider response is only used to reconcile membership;
   * movie identities and their files remain independent aggregates. A partial or failed refresh
   * records an attention item and leaves the previous membership intact.
   */
  engine.registerHandler("collections.refresh", async (ctx) => {
    const { collectionId } = ctx.payload as { collectionId: string };
    // Bind even failure reporting to the aggregate the job actually started with. A provider
    // outage must not overwrite a newer operator edit with an obsolete refresh error.
    const refreshRevision = (await new MediaCollectionRepository(db).get(collectionId))?.revision;
    try {
      const result = await refreshMediaCollection({
        db,
        metadata,
        collectionId,
        signal: ctx.signal,
      });
      for (const movie of result.newMovies) {
        await engine.enqueue(
          "library.enrich",
          { identityId: movie.identityId, kind: "movie", title: movie.title, year: movie.year },
          {
            idempotencyKey: `library-enrich:${movie.identityId}`,
            resourceRef: `movie:${movie.identityId}`,
            workload: "enrichment",
            maxAttempts: 5,
          }
        );
      }
      await events.append("collection.refreshed", {
        correlationId: ctx.correlationId,
        jobId: ctx.jobId,
        resourceRef: `collection:${collectionId}`,
        payload: {
          collectionId,
          members: result.members,
          created: result.created,
          linked: result.linked,
          fieldsApplied: result.report.fieldsApplied,
          conflicts: result.report.conflicts,
        },
      });
      await attention.recover(`collections:${collectionId}:refresh`);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : "collection refresh failed";
      // A stale job is not a provider failure. Do not stamp an obsolete error onto the newer
      // aggregate; every actual refresh outcome is itself revision-fenced by the repository.
      if (!(error instanceof MediaCollectionConflictError) && refreshRevision !== undefined) {
        await new MediaCollectionRepository(db)
          .recordRefresh(collectionId, message, refreshRevision)
          .catch(() => undefined);
      }
      await attention.raise({
        fingerprint: `collections:${collectionId}:refresh`,
        kind: "metadata-provider",
        severity: "warning",
        title: "A collection refresh needs attention",
        detail: message,
        source: "collections.refresh",
        affected: [collectionId],
        actions: ["retest", "resolve"],
      });
      await events.append("collection.refresh.failed", {
        correlationId: ctx.correlationId,
        jobId: ctx.jobId,
        resourceRef: `collection:${collectionId}`,
        payload: { collectionId, error: message },
      });
      throw error;
    }
  });

  /**
   * A series collection is an aggregate of series identities, not a searchable release target by
   * itself. Once its episode structure exists, fan the missing aired episodes into the same
   * representation-aware acquisition path used by Hunt. The 50-episode bound keeps a single
   * operator action governed and resumable; the result reports the remainder instead of hiding a
   * potentially large search storm.
   */
  engine.registerHandler("collections.acquire-series", async (ctx) => {
    const { collectionId, seriesId } = ctx.payload as { collectionId: string; seriesId: string };
    const seriesRef = `series:${seriesId}`;
    const collection = await new MediaCollectionRepository(db).get(collectionId);
    if (!collection) {
      return {
        collectionId,
        seriesId,
        status: "skipped" as const,
        reason: "collection no longer exists or is archived", reasonMessage: successDescriptor("successMessage.runtime.collectionUnavailable"),
      };
    }
    if (
      collection.domain === "movie" ||
      !collection.monitored ||
      collection.monitorMode !== "all" ||
      !collection.members.some((member) => member.resourceRef === seriesRef)
    ) {
      return {
        collectionId,
        seriesId,
        status: "skipped" as const,
        reason: "collection no longer monitors this series member", reasonMessage: successDescriptor("successMessage.runtime.collectionMemberUnmonitored"),
      };
    }
    const blocked = await acquisitionExclusions.find({ resourceRef: seriesRef });
    if (blocked) {
      const reason = `acquisition blocked by ${blocked.kind} ${blocked.id} (${blocked.reason})`;
      await events.append("acquire.suppressed", {
        correlationId: ctx.correlationId,
        resourceRef: seriesRef,
        payload: { reason, exclusionId: blocked.id, scopeType: blocked.scopeType, collectionId },
      });
      return {
        collectionId,
        seriesId,
        status: "blocked" as const,
        reason,
        reasonMessage: successDescriptor(blocked.kind === "exclusion" ? "successMessage.command.exclusion" : "successMessage.command.tombstone", { apiValue0: blocked.id, apiValue1: blocked.reason }),
        attempted: 0,
        grabbed: 0,
      };
    }
    const series = await db
      .selectFrom("series")
      .select("identity_id")
      .where("identity_id", "=", seriesId)
      .executeTakeFirst();
    if (!series)
      return {
        collectionId,
        seriesId,
        status: "skipped" as const,
        reason: "series no longer exists", reasonMessage: successDescriptor("successMessage.runtime.seriesUnavailable"),
      };
    const episodes = await db
      .selectFrom("episodes")
      .select(["identity_id", "air_date"])
      .where("series_identity_id", "=", seriesId)
      .orderBy("season_number")
      .orderBy("episode_number")
      .execute();
    if (episodes.length === 0) {
      return {
        collectionId,
        seriesId,
        status: "skipped" as const,
        reason: "series structure is not synchronized; add a provider mapping and refresh it first", reasonMessage: successDescriptor("successMessage.runtime.seriesUnsynchronized"),
      };
    }
    const [live, liveRepresentations] = await Promise.all([
      db
        .selectFrom("episode_file_mappings")
        .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
        .select("episode_file_mappings.episode_identity_id")
        .where(
          "episode_file_mappings.episode_identity_id",
          "in",
          episodes.map((episode) => episode.identity_id)
        )
        .where("file_assets.missing_since", "is", null)
        .execute(),
      db
        .selectFrom("episode_representations")
        .innerJoin(
          "episode_representation_files",
          "episode_representation_files.representation_id",
          "episode_representations.id"
        )
        .innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id")
        .select("episode_representations.episode_identity_id")
        .where(
          "episode_representations.episode_identity_id",
          "in",
          episodes.map((episode) => episode.identity_id)
        )
        .where("file_assets.missing_since", "is", null)
        .execute(),
    ]);
    const liveIds = new Set(
      [...live, ...liveRepresentations].map((row) => row.episode_identity_id)
    );
    const today = new Date().toISOString().slice(0, 10);
    const pending = episodes.filter(
      (episode) =>
        !liveIds.has(episode.identity_id) && (!episode.air_date || episode.air_date <= today)
    );
    const batch = pending.slice(0, 50);
    if (batch.length === 0) {
      return {
        collectionId,
        seriesId,
        status: "succeeded" as const,
        attempted: 0,
        grabbed: 0,
        remaining: 0,
      };
    }
    await prepareIndexers();
    const policy = await loadDefaultPolicy(db);
    let grabbed = 0;
    for (let index = 0; index < batch.length; index += 1) {
      ctx.signal.throwIfAborted();
      const episode = batch[index]!;
      const result = await orchestrator.acquireItem(`episode:${episode.identity_id}`, policy, {
        trigger: "interactive",
        correlationId: ctx.correlationId,
        signal: ctx.signal,
      });
      if (result.perSlot.some((slot) => slot.result.grabbed)) grabbed += 1;
      await ctx.setProgress(index + 1, batch.length, "episodes", "acquiring collection members");
    }
    const remaining = Math.max(0, pending.length - batch.length);
    await events.append("collection.series.acquisition.completed", {
      correlationId: ctx.correlationId,
      jobId: ctx.jobId,
      resourceRef: seriesRef,
      payload: { collectionId, seriesId, attempted: batch.length, grabbed, remaining },
    });
    return {
      collectionId,
      seriesId,
      status: "succeeded" as const,
      attempted: batch.length,
      grabbed,
      remaining,
    };
  });

  // OM063: covers for every comic series without one, in one job with progress and a report.
  engine.registerHandler("comics.artwork-sweep", async (ctx) => {
    const [comicVine, metronUser] = await Promise.all([
      metadataCredentials.isConfigured("comicvine", ["COMICVINE_API_KEY"]),
      metadataCredentials.isConfigured("metron", ["METRON_USERNAME"]),
    ]);
    const comics = new ComicMetadataService(db, metadata);
    const report = await runComicArtworkSweep({
      db,
      providerReady: comicVine || metronUser,
      enrich: (seriesId) => comics.enrichSeries(seriesId, "background"),
      signal: ctx.signal,
      setProgress: (done, total) => ctx.setProgress(done, total, "series", "fetching covers"),
    });
    await events.append("comics.artwork-sweep.completed", {
      correlationId: ctx.correlationId,
      jobId: ctx.jobId,
      payload: report,
    });
    return report;
  });

  engine.registerHandler("library.enrich-sweep", async (ctx) => {
    const retryFailed = (ctx.payload as { retryFailed?: boolean } | null)?.retryFailed === true;
    // Zero-touch backfill: enqueue enrichment for every movie/series that has no poster yet, so an
    // imported or migrated library populates its artwork on its own. Bounded per tick and idempotent
    // (library.enrich carries a per-identity idempotency key), so it converges without duplicating
    // work or hammering the provider — the metadata governor still paces the fetches.
    const BATCH = 200;
    // Bounded and truthful (P-033/034/035): without a configured artwork provider every enrich job
    // is a no-op "success", so the sweep would re-queue the whole library every 15 minutes. Skip the
    // sweep, say so once in Attention, and never re-queue an item that already ran in the last day.
    const [tmdbReady, tvdbReady] = await Promise.all([
      metadataCredentials.isConfigured("tmdb", ["TMDB_API_KEY"]),
      metadataCredentials.isConfigured("tvdb", ["TVDB_API_KEY"]),
    ]);
    if (!tmdbReady && !tvdbReady) {
      await attention.raise({
        fingerprint: "enrichment:no-provider",
        kind: "metadata-provider-missing",
        severity: "warning",
        title: "Artwork and metadata enrichment is paused",
        detail:
          "No TMDB or TheTVDB credential is configured, so posters, backdrops and overviews cannot be fetched. Add a TMDB API key under Integrations → Metadata providers.",
        source: "library.enrich-sweep",
        actions: ["resolve"],
      });
      return { queued: 0, remaining: null, skipped: "no metadata provider configured" };
    }
    // A provider is configured (again): the paused-enrichment incident is no longer true.
    await attention.recover("enrichment:no-provider");
    // Audit A19: the sweep runs every 15 minutes, so it no longer loads every poster row, every
    // recent enrich job and the whole movie + series tables into memory to filter them in JS. The
    // database answers "not enriched and not tried in the last 24 h" with correlated NOT EXISTS
    // probes (metadata_fields PK, jobs(type, resource_ref, queued_at)) and returns one batch.
    const recentCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const pendingIn = (table: "movies" | "series", kind: "movie" | "series") =>
      db
        .selectFrom(table)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("metadata_fields")
                .select("metadata_fields.identity_id")
                .where("metadata_fields.identity_id", "=", eb.ref(`${table}.identity_id`))
                .where("metadata_fields.field", "=", "poster")
            )
          )
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("jobs")
                .select("jobs.id")
                .where("jobs.type", "=", "library.enrich")
                .where(
                  "jobs.resource_ref",
                  "=",
                  eb(eb.val(`${kind}:`), "||", eb.ref(`${table}.identity_id`))
                )
                .where("jobs.finished_at", ">=", recentCutoff)
                .$if(retryFailed, (query) => query.where("jobs.status", "=", "succeeded"))
            )
          )
        );
    const movieRows = tmdbReady
      ? await pendingIn("movies", "movie")
          .select(["movies.identity_id", "movies.title", "movies.year"])
          .orderBy("movies.identity_id")
          .limit(BATCH)
          .execute()
      : [];
    const seriesRows =
      movieRows.length < BATCH
        ? await pendingIn("series", "series")
            .select(["series.identity_id", "series.title", "series.year"])
            .orderBy("series.identity_id")
            .limit(BATCH - movieRows.length)
            .execute()
        : [];
    const pending = [
      ...movieRows.map((m) => ({ ...m, kind: "movie" as const })),
      ...seriesRows.map((s) => ({ ...s, kind: "series" as const })),
    ];
    // Only a full batch can leave work behind; count the rest in the database, not in memory.
    const countPending = async (table: "movies" | "series", kind: "movie" | "series") =>
      Number(
        (
          await pendingIn(table, kind)
            .select((eb) => eb.fn.countAll<number | string>().as("n"))
            .executeTakeFirst()
        )?.n ?? 0
      );
    const totalPending =
      pending.length < BATCH
        ? pending.length
        : (tmdbReady ? await countPending("movies", "movie") : 0) +
          (await countPending("series", "series"));
    let queued = 0;
    let reused = 0;
    for (const item of pending) {
      const registration = await engine.enqueueWithOutcome(
        "library.enrich",
        { identityId: item.identity_id, kind: item.kind, title: item.title, year: item.year },
        {
          idempotencyKey: `library-enrich:${item.identity_id}`,
          resourceRef: `${item.kind}:${item.identity_id}`,
          workload: "enrichment",
          maxAttempts: 5,
        }
      );
      if (registration.disposition === "queued") queued += 1;
      else reused += 1;
    }
    return { queued, reused, remaining: Math.max(0, totalPending - queued - reused) };
  });

  engine.registerHandler("books.acquire", async (ctx) => {
    const { resourceRef, format, targetId } = ctx.payload as {
      resourceRef: string;
      format: string;
      targetId?: string | null;
    };
    // C1/B6 defense-in-depth: a queued book search must not dispatch while acquisition is suppressed.
    const blocked = await acquisitionExclusions.find({ resourceRef, representationSlot: format });
    if (blocked) {
      const reason = `acquisition blocked by ${blocked.kind} ${blocked.id} (${blocked.reason})`;
      await events.append("acquire.suppressed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { reason, exclusionId: blocked.id, scopeType: blocked.scopeType, format },
      });
      return { grabbed: false, suppressed: reason, format };
    }
    const acq = await mutationGuard.authorize("books.acquire", "acquire");
    if (!acq.allowed) {
      await events.append("acquire.suppressed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { reason: acq.reason, mode: acq.mode },
      });
      return { grabbed: false, suppressed: acq.reason };
    }
    await prepareIndexers();
    const result = await orchestrator.acquireBook(resourceRef, format, targetId ?? null, true, {
      trigger: "interactive",
      correlationId: ctx.correlationId,
      signal: ctx.signal,
    });
    return {
      grabbed: result.grabbed,
      format,
      winnerTitle: result.winnerTitle,
      reason: result.reason,
      ...(result.pendingUntil ? { pendingUntil: result.pendingUntil } : {}),
      ...(result.deferredBy ? { deferredBy: result.deferredBy } : {}),
      ...(typeof result.searchComplete === "boolean" ? { searchComplete: result.searchComplete } : {}),
    };
  });

  engine.registerHandler("acquire.search", async (ctx) => {
    const { resourceRef, representationSlot, seriesSearchRequestId, qualityRelaxationId, telegramActionId } = ctx.payload as {
      resourceRef: string;
      representationSlot?: string | null;
      seriesSearchRequestId?: string;
      qualityRelaxationId?: string;
      telegramActionId?: string;
    };
    if (telegramActionId !== undefined) {
      if (typeof telegramActionId !== "string") throw new AppError(ErrorCode.VALIDATION_FAILED, "Invalid delegated Telegram action", 400);
      const proof = await telegramDownloadActions.assertRetryCurrent(telegramActionId, ctx);
      if (proof.resourceRef !== resourceRef || proof.representationSlot !== representationSlot) throw new AppError(ErrorCode.CONFLICT, "Delegated Telegram search target changed", 409);
    }
    try {
    if (seriesSearchRequestId !== undefined) {
      const target = await db
        .selectFrom("series_search_targets")
        .innerJoin(
          "series_search_requests",
          "series_search_requests.id",
          "series_search_targets.request_id"
        )
        .select([
          "series_search_targets.resource_ref",
          "series_search_targets.representation_slot",
          "series_search_requests.series_identity_id",
          "series_search_requests.status",
        ])
        .where("series_search_targets.job_id", "=", ctx.jobId)
        .where("series_search_targets.request_id", "=", seriesSearchRequestId)
        .executeTakeFirst();
      if (
        !target ||
        target.status === "cancelled" ||
        target.resource_ref !== resourceRef ||
        target.representation_slot !== (representationSlot ?? null) ||
        !(await seriesSearchTargetStillWanted(db, target.series_identity_id, {
          resourceRef,
          ...(representationSlot != null ? { representationSlot } : {}),
        }))
      )
        return {
          grabbed: false,
          suppressed: "Series search target is no longer current or wanted",
        };
    }
    const tombstone = await tombstones.blockFor(resourceRef, representationSlot);
    if (tombstone) {
      const reason = `reacquisition blocked by deletion tombstone ${tombstone.id} (${tombstone.reason})`;
      await events.append("acquire.suppressed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: {
          reason,
          tombstoneId: tombstone.id,
          representationSlot: representationSlot ?? null,
        },
      });
      return { grabbed: false, suppressed: reason };
    }
    const blocked = await acquisitionExclusions.find({
      resourceRef,
      ...(representationSlot !== undefined ? { representationSlot } : {}),
    });
    if (blocked) {
      const reason = `acquisition blocked by ${blocked.kind} ${blocked.id} (${blocked.reason})`;
      await events.append("acquire.suppressed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: {
          reason,
          exclusionId: blocked.id,
          scopeType: blocked.scopeType,
          representationSlot: representationSlot ?? null,
        },
      });
      return { grabbed: false, suppressed: reason };
    }
    // C1/B6 defense-in-depth: even an already-enqueued search must not dispatch to a download client
    // when acquisition is suppressed (Paused/Maintenance/Drain/Observe). Search is an acquisition.
    const acq = await mutationGuard.authorize("acquire.search", "acquire");
    if (!acq.allowed) {
      await events.append("acquire.suppressed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { reason: acq.reason, mode: acq.mode },
      });
      return { grabbed: false, suppressed: acq.reason };
    }
    // OP082: an operator-approved one-search quality exception rides on this job only.
    let relaxation: { id: string; extraQuality: string } | null = null;
    if (qualityRelaxationId !== undefined) {
      const admitted = await admitRelaxedSearch(db, qualityRelaxationId, resourceRef, representationSlot ?? null);
      if ("refused" in admitted) {
        await events.append("acquire.suppressed", {
          correlationId: ctx.correlationId,
          resourceRef,
          payload: { reason: admitted.refused, qualityRelaxationId },
        });
        return { grabbed: false, suppressed: admitted.refused };
      }
      relaxation = admitted;
      await events.append("acquire.quality_relaxed", {
        correlationId: ctx.correlationId,
        resourceRef,
        payload: { qualityRelaxationId, extraQuality: admitted.extraQuality, representationSlot: representationSlot ?? null },
      });
    }
    await prepareIndexers();
    const policy = await loadDefaultPolicy(db);
    let perSlot: Awaited<ReturnType<typeof orchestrator.acquireItem>>["perSlot"];
    try {
      ({ perSlot } = await orchestrator.acquireItem(resourceRef, policy, {
        trigger: "auto",
        correlationId: ctx.correlationId,
        ...(representationSlot != null ? { representationSlot } : {}),
        signal: ctx.signal,
        ...(relaxation ? { qualityRelaxation: relaxation } : {}),
        ...(telegramActionId ? { beforeGrab: async () => { await telegramDownloadActions.assertRetryCurrent(telegramActionId, ctx); return true; } } : {}),
      }));
    } catch (error) {
      if (relaxation)
        await finishRelaxedSearch(db, relaxation.id, { grabbed: false, grabId: null, reason: "the search failed" }).catch(() => undefined);
      throw error;
    }
    if (relaxation) {
      const won = perSlot.find((s) => s.result.grabbed);
      await finishRelaxedSearch(db, relaxation.id, {
        grabbed: Boolean(won),
        grabId: won?.result.grabId ?? null,
        reason: won ? (won.result.winnerTitle ?? null) : (perSlot[0]?.result.reason ?? null),
      });
    }
    return {
      grabbed: perSlot.some((s) => s.result.grabbed),
      perSlot: perSlot.map((s) => ({
        slot: s.slot,
        grabbed: s.result.grabbed,
        reason: s.result.reason,
        ...(s.result.pendingUntil ? { pendingUntil: s.result.pendingUntil } : {}),
        ...(s.result.deferredBy ? { deferredBy: s.result.deferredBy } : {}),
        ...(typeof s.result.searchComplete === "boolean" ? { searchComplete: s.result.searchComplete } : {}),
      })),
    };
    } finally {
      if (telegramActionId) await telegramDownloadActions.finishRetry(telegramActionId, ctx);
    }
  });

  engine.registerHandler(
    "media.analyze",
    async (ctx) => {
      const payload = ctx.payload as { paths?: string[] } | null;
      let targets: { id: string; path: string }[];
      if (payload?.paths?.length) {
        targets = await db
          .selectFrom("file_assets")
          .select(["id", "path"])
          .where("path", "in", payload.paths)
          .execute();
      } else {
        // Incremental sweep (bounded batch, I/O-friendly): files not yet analysed, walked by id
        // from a cursor, skipping files whose recorded failure is still inside its backoff (A14).
        targets = await nextMediaAnalysisBatch(db, 10);
      }
      let analyzed = 0;
      let failed = 0;
      let documentsAnalyzed = 0;
      let documentsHandled = 0;
      const analyzedPaths: string[] = [];
      const assertAnalysisCurrent = async (trx?: Db) => {
        if (!ctx.assertActive) throw new Error("Media analysis requires a current execution fence");
        await ctx.assertActive(trx); ctx.signal.throwIfAborted();
        const grant = await effectBrokerForDatabase(trx ?? db).authorize("DB_MUTATE", "media.analyze");
        if (!grant.granted) throw new JobDeferredError(new Date(Date.now() + SUPPRESSED_DEFER_MS).toISOString(), "Media analysis is held by the current runtime mode");
      };
      for (const target of targets) {
        if (ctx.signal.aborted) break;
        try {
          const document = await analyzeBookDocumentFile(db, target, {
            roots: () => workbenchRegisteredRoots,
            signal: ctx.signal,
            assertActive: assertAnalysisCurrent,
          });
          if (document.handled) {
            documentsHandled++;
            if (document.analyzed) {
              await db.transaction().execute(async (trx) => {
                await assertAnalysisCurrent(trx);
                await trx.deleteFrom("media_analysis_failures").where("file_asset_id", "=", target.id).execute();
              });
              analyzed++; documentsAnalyzed++;
            }
            continue; // Document page/encryption facts are not ffmpeg decode-integrity evidence.
          }
          await analyzeCurrentMediaAsset(db, target, { signal: ctx.signal, assertActive: assertAnalysisCurrent }, options.ffprobeRunner);
          analyzed++;
          analyzedPaths.push(target.path);
        } catch (error) {
          if (ctx.signal.aborted) break;
          if (error instanceof JobDeferredError) throw error;
          // ffprobe missing/unreadable file — retried after a growing backoff, never every sweep
          failed++;
          // A file removed meanwhile has no failure to record (its row cascaded away).
          await recordMediaAnalysisFailure(db, target.id, error).catch(() => undefined);
        }
      }
      // Reuse the existing durable analysis cadence as a lightweight enqueuer. The expensive
      // verification remains a separate low-priority job; when no files were newly analyzed it
      // advances the bounded legacy-media cursor instead.
      if (analyzedPaths.length > 0 || documentsHandled === 0) await ctx.enqueueChild(
        "media.integrity",
        analyzedPaths.length > 0 ? { paths: analyzedPaths } : null,
        {
          priority: -20,
          idempotencyKey: `media-integrity:analysis:${ctx.jobId}`,
          workload: "integrity",
          timeoutMs: 35 * 60 * 1000,
        }
      );
      return { analyzed, failed, documentsAnalyzed, total: targets.length };
    },
    { concurrency: 1 } // I/O-heavy: one analysis job at a time
  );

  engine.registerHandler(
    "media.integrity",
    async (ctx) => {
      const payload = ctx.payload as { paths?: string[] } | null;
      const cursorKey = "media.integrityCursor";
      let targets: { id: string; path: string; media_info: string | null }[];

      if (payload?.paths?.length) {
        targets = await db
          .selectFrom("file_assets")
          .select(["id", "path", "media_info"])
          .where("path", "in", payload.paths.slice(0, 10))
          .where("missing_since", "is", null)
          .execute();
      } else {
        const cursor = await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", cursorKey)
          .executeTakeFirst();
        const loadBatch = async (afterId: string | null) => {
          let query = db
            .selectFrom("file_assets")
            .select(["id", "path", "media_info"])
            .where("missing_since", "is", null);
          if (afterId) query = query.where("id", ">", afterId);
          return query.orderBy("id", "asc").limit(10).execute();
        };
        targets = await loadBatch(cursor?.value || null);
        if (targets.length === 0 && cursor?.value) targets = await loadBatch(null);

        if (targets.length > 0) {
          const value = targets.at(-1)!.id;
          const existing = await db
            .selectFrom("app_settings")
            .select("key")
            .where("key", "=", cursorKey)
            .executeTakeFirst();
          if (existing) {
            await db
              .updateTable("app_settings")
              .set({ value, updated_at: new Date().toISOString() })
              .where("key", "=", cursorKey)
              .execute();
          } else {
            await db
              .insertInto("app_settings")
              .values({ key: cursorKey, value, updated_at: new Date().toISOString() })
              .execute();
          }
        }
      }

      const result = {
        checked: 0,
        persisted: 0,
        fresh: 0,
        sourceChanged: 0,
        databaseChanged: 0,
        skippedUnanalyzed: 0,
        unavailable: 0,
        corrupt: 0,
        healthy: 0,
      };
      for (const target of targets) {
        if (ctx.signal.aborted) break;
        if (!target.media_info) {
          result.skippedUnanalyzed++;
          continue;
        }

        let mediaInfo: Record<string, unknown>;
        try {
          mediaInfo = JSON.parse(target.media_info) as Record<string, unknown>;
        } catch {
          result.skippedUnanalyzed++;
          continue;
        }

        try {
          const current = await mediaIntegritySourceSnapshot(target.path);
          if (canReuseMediaIntegrityEvidence(mediaInfo.integrity, current)) {
            result.fresh++;
            continue;
          }

          const captured = await captureDurableMediaIntegrityEvidence(target.path, {
            hasAudio: Array.isArray(mediaInfo.audio) && mediaInfo.audio.length > 0,
            signal: ctx.signal,
          });
          result.checked++;
          if (captured.status === "source_changed") {
            result.sourceChanged++;
            continue;
          }

          // Final freshness fence immediately before the optimistic database write.
          const finalSnapshot = await mediaIntegritySourceSnapshot(target.path);
          ctx.signal.throwIfAborted();
          if (!isMediaIntegrityEvidenceFresh(captured.record, finalSnapshot)) {
            result.sourceChanged++;
            continue;
          }
          const updated = await db
            .updateTable("file_assets")
            .set({ media_info: JSON.stringify({ ...mediaInfo, integrity: captured.record }) })
            .where("id", "=", target.id)
            .where("path", "=", target.path)
            .where("media_info", "=", target.media_info)
            .where("missing_since", "is", null)
            .executeTakeFirst();
          if (Number(updated.numUpdatedRows) !== 1) {
            result.databaseChanged++;
            continue;
          }
          result.persisted++;
          result[captured.record.evidence.status]++;
        } catch {
          ctx.signal.throwIfAborted();
          result.unavailable++;
        }
        await ctx.setProgress(result.checked, targets.length, "files", "Media Truth integrity");
      }
      ctx.signal.throwIfAborted();
      return { ...result, total: targets.length };
    },
    { concurrency: 1 }
  );

  // Library Integrity (M15): read-only reconciliation of inventory vs the real filesystem.
  // Marks vanished files missing, reports unknown on-disk files and case-fold collisions.
  // NEVER deletes or moves anything.
  const writeAppSetting = async (key: string, value: string) => {
    const exists = await db
      .selectFrom("app_settings")
      .select("key")
      .where("key", "=", key)
      .executeTakeFirst();
    if (exists)
      await db
        .updateTable("app_settings")
        .set({ value, updated_at: new Date().toISOString() })
        .where("key", "=", key)
        .execute();
    else
      await db
        .insertInto("app_settings")
        .values({ key, value, updated_at: new Date().toISOString() })
        .execute();
  };
  engine.registerHandler("library.integrity", async (ctx) => {
    const nodePath = await import("node:path");
    // Only include roots with an existing evidence-backed Workbench matcher. A cross-domain
    // Integrity observation must never promote a domain into recovery merely because its folder
    // happens to contain files; the later Workbench handoff stays capability-driven and read-only.
    const integrityRoots = workbenchRegisteredRoots.filter(
      (root) => unregisteredMediaDomainForRoot(root) !== null
    );
    const scan = await scanIntegrityRoots(integrityRoots.map((root) => root.path), ctx.signal);
    try {
      const { collisions } = scan;

      // TODO 259: the adult library root is scanned in the same walk but reported separately. Every
      // path whose most specific registered root is the adult root, and every adult file asset, is
      // private: the public report, job result and completion event never contain or count it (also
      // when the adult root is nested inside another library root). A private pass records adult
      // findings in their own app setting and marks vanished adult files missing.
      const adultRoot = integrityRoots.find((root) => root.id === ADULT_ROOT_ID) ?? null;
      const adultAssetIds = await adultFileAssetIds(db);

      const assets = await db
        .selectFrom("file_assets")
        .select(["id", "path", "device_id", "size_bytes", "mtime", "inode"])
        .where("missing_since", "is", null)
        .execute();
      const { publicAssets, privateAssets, isPrivatePath, isPrivateFinding, collectPublic } =
        integrityInventory(integrityRoots, adultRoot, adultAssetIds, assets, scan, ctx.signal);
      const reconcileInventory = async (group: typeof assets) => {
        let missing = 0;
        let unavailable = 0;
        const missingIds: string[] = [];
        // Each classification re-proves the file through its parent folders (about ten share calls);
        // one at a time that was most of the 25-minute scan for 90,000 files. Sixteen run side by
        // side; every check, and every missing mark, is exactly the same as before.
        let next = 0;
        const worker = async () => {
          for (;;) {
            const asset = group[next++];
            if (!asset) return;
            const presence = await scan.classify(asset.path, asset.device_id);
            if (presence === "unknown") unavailable++;
            if (presence === "missing") {
              ctx.signal.throwIfAborted();
              const changed = await db
                .updateTable("file_assets")
                .set({ missing_since: new Date().toISOString() })
                .where("id", "=", asset.id)
                .where("path", "=", asset.path)
                .where("missing_since", "is", null)
                .executeTakeFirst();
              missing += Number(changed.numUpdatedRows);
              if (Number(changed.numUpdatedRows) === 1) missingIds.push(asset.id);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(16, group.length) }, () => worker()));
        return { markedMissing: missing, unavailableAssets: unavailable, missingIds };
      };
      // A restart can renumber every mount. The recorded number is repaired first, and only for files
      // that are provably the same (path, inode, size, modification time), so the missing-file check
      // below and every later identity guard compare against the number the storage has now.
      const currentDevice = (assetPath: string) => {
        const dev = scan.device(nodePath.resolve(assetPath));
        return dev === undefined ? undefined : String(dev);
      };
      const deviceRoots = integrityRoots.map((root) => root.path);
      const deviceNumbers = await refreshRenumberedDevices(db, publicAssets, {
        currentDevice,
        roots: deviceRoots,
        signal: ctx.signal,
      });
      // The private scope is repaired as well; its counts stay out of the public report.
      if (privateAssets.length)
        await refreshRenumberedDevices(db, privateAssets, { currentDevice, roots: deviceRoots, signal: ctx.signal });
      const {
        markedMissing,
        unavailableAssets,
        missingIds: newlyMissing,
      } = await reconcileInventory(publicAssets);
      // Ledger #269 G6: optional (default off) unmonitoring of the movies/episodes those files backed.
      // Only public assets: the adult scope is never touched or reported here.
      const unmonitoredDeleted = await unmonitorDeletedAfterMissing(
        db,
        newlyMissing,
        async (trx) => Boolean(await authorizeDatabaseMutation(trx, "library.unmonitor-deleted")),
        { inventorySize: publicAssets.length, correlationId: ctx.correlationId }
      );
      // The event is the undo list: monitoring is never restored automatically.
      if (unmonitoredDeleted.movies.length || unmonitoredDeleted.episodes.length)
        await events.append("library.unmonitored-deleted", {
          correlationId: ctx.correlationId,
          payload: {
            movies: unmonitoredDeleted.movies,
            episodes: unmonitoredDeleted.episodes,
            missingFileAssets: newlyMissing,
          },
        });
      const { unknownFiles, publicCount, privateCount, privateCandidates } = await collectPublic();

      // M29: reconcile present library files into the ownership graph and surface physical-ownership
      // findings HERE (not a disconnected torrent-health UI): broken hardlinks / duplicate-copy waste.
      // S12 — re-ingest only assets whose on-disk identity differs from their active library
      // claim; an unchanged file (same dev, ino, size, link count) would only rewrite last_seen_at.
      // Bound the SQL result and pipe backlog. Apply only changed files, in asset order.
      for (let offset = 0; offset < assets.length; offset += 256) {
        ctx.signal.throwIfAborted();
        const page = assets.slice(offset, offset + 256).filter((asset) =>
          scan.onDisk.has(nodePath.resolve(asset.path))
        );
        if (!page.length) continue;
        const rows = await db
          .selectFrom("ownership_claims as claim")
          .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
          .select([
            "claim.owner_ref",
            "claim.path",
            "physical.device_id",
            "physical.inode",
            "physical.size_bytes",
            "physical.link_count",
          ])
          .where("claim.owner_kind", "=", "library")
          .where("claim.active", "=", 1)
          .where("claim.owner_ref", "in", page.map((asset) => asset.id))
          .execute();
        const claims = new Map<string, (typeof rows)[number]>();
        for (const row of rows) claims.set(row.owner_ref, row);
        const same = await Promise.all(page.map((asset) => {
          const claim = claims.get(asset.id);
          return claim && claim.path === asset.path ? scan.unchanged(claim) : false;
        }));
        for (const [i, asset] of page.entries()) {
          if ((await scan.classify(asset.path, asset.device_id)) !== "present" || same[i]) continue;
          await ownership.ingestLibraryFile(asset.id, asset.path).catch(() => undefined);
        }
      }
      // A failed detector is recorded as unavailable, never as a clean zero.
      let brokenHardlinksUnavailable = false;
      const brokenHardlinks = (
        await ownership.detectBrokenHardlinks().catch(() => {
          brokenHardlinksUnavailable = true;
          return [];
        })
      ).filter(
        (entry) => !isPrivateFinding(entry.libraryPath) && !isPrivateFinding(entry.torrentPath)
      );
      const ownershipWasteBytes = brokenHardlinks.reduce((x, y) => x + y.wasteBytes, 0);

      // Bounded operator visibility: verify at most 250 stored evidence snapshots per daily sweep.
      // Status counts include only evidence still fresh for the current file identity/content snapshot.
      const mediaTruth = {
        sampleLimit: 250,
        sampled: 0,
        fresh: 0,
        stale: 0,
        notChecked: 0,
        healthy: 0,
        corrupt: 0,
        unavailable: 0,
      };
      for (const asset of publicAssets) {
        if (mediaTruth.sampled >= mediaTruth.sampleLimit) break;
        if (!scan.onDisk.has(nodePath.resolve(asset.path))) continue;
        if ((await scan.classify(asset.path, asset.device_id)) !== "present") continue;
        mediaTruth.sampled++;
        let record: unknown = null;
        // Read per sampled file: the bulk select above no longer carries the analysis of all files.
        const analysis = await db
          .selectFrom("file_assets")
          .select("media_info")
          .where("id", "=", asset.id)
          .executeTakeFirst();
        try {
          record = (JSON.parse(analysis?.media_info ?? "{}") as { integrity?: unknown }).integrity;
        } catch {
          // malformed legacy metadata is reported as not checked, never treated as evidence
        }
        if (!isDurableMediaIntegrityEvidence(record)) {
          mediaTruth.notChecked++;
          continue;
        }
        try {
          const current = await mediaIntegritySourceSnapshot(asset.path);
          if (!isMediaIntegrityEvidenceFresh(record, current)) {
            mediaTruth.stale++;
            continue;
          }
          mediaTruth.fresh++;
          mediaTruth[record.evidence.status]++;
        } catch {
          mediaTruth.stale++;
        }
      }

      const publicCollisions = collisions.filter(
        (entry) => !isPrivatePath(entry.a) && !isPrivatePath(entry.b)
      );
      const report = {
        scannedAt: new Date().toISOString(),
        filesOnDisk: publicCount,
        inventorySize: publicAssets.length,
        markedMissing,
        deviceNumbers,
        unmonitoredDeleted: {
          movies: unmonitoredDeleted.movies.length,
          episodes: unmonitoredDeleted.episodes.length,
          ...(unmonitoredDeleted.skipped ? { skipped: unmonitoredDeleted.skipped } : {}),
          ...(unmonitoredDeleted.withoutDevice
            ? { withoutDevice: unmonitoredDeleted.withoutDevice }
            : {}),
        },
        unavailableAssets,
        unavailablePaths: scan.unavailable
          .filter((entry) => !isPrivatePath(entry.path))
          .slice(0, 100),
        unknownFiles,
        caseFoldCollisions: publicCollisions.slice(0, 100),
        brokenHardlinks: brokenHardlinks.slice(0, 100),
        brokenHardlinkTotal: brokenHardlinks.length,
        ...(brokenHardlinksUnavailable ? { brokenHardlinksUnavailable: true } : {}),
        // Stale database records: present file records no library item, import, rename,
        // derivation or subtitle references (read-only finding; nothing is removed).
        // A failed sweep is recorded as unavailable, never as a clean zero. Records under the adult
        // root never count here (the public report carries nothing about the adult domain).
        staleFileRecords: await findStaleFileRecords(db, 100, Date.now(), {
          excludeRoots: adultRoot ? [adultRoot.path] : [],
        }).catch(() => ({ unavailable: true })),
        ownershipWasteBytes,
        mediaTruth,
      };

      // The private pass: written only to its own setting, never into the job result or an event.
      if (adultRoot) {
        const privateInventory = await reconcileInventory(privateAssets);
        const privateUnknown: string[] = [];
        for (const candidate of privateCandidates) {
          if (privateUnknown.length >= 500) break;
          if ((await scan.classify(candidate)) === "present") privateUnknown.push(candidate);
        }
        const adultReport = {
          scannedAt: report.scannedAt,
          filesOnDisk: privateCount,
          inventorySize: privateAssets.length,
          markedMissing: privateInventory.markedMissing,
          unavailableAssets: privateInventory.unavailableAssets,
          unknownFiles: privateUnknown,
        };
        ctx.signal.throwIfAborted();
        await writeAppSetting(ADULT_INTEGRITY_REPORT_KEY, JSON.stringify(adultReport));
      }
      ctx.signal.throwIfAborted();
      await writeAppSetting("integrity.lastReport", JSON.stringify(report));
      ctx.signal.throwIfAborted();
      await events.append("library.integrity.completed", {
        correlationId: ctx.correlationId,
        payload: {
          markedMissing,
          unknownFiles: unknownFiles.length,
          collisions: publicCollisions.length,
          mediaTruth,
        },
      });
      return report;
    } finally {
      await scan.close();
    }
  });
  // P0C — donor file reconciliation. Reads Radarr/Sonarr file inventories, verifies each file
  // read-only on Mediarr's own mounts and records the observed truth (file_assets + edition/episode
  // links + realized representation slots). Never moves, renames or deletes anything. The donor API
  // key travels sealed in the job payload and is opened only here.
  engine.registerHandler("library.scan-existing", async (ctx) => {
    const payload = ctx.payload as { rootId: string; mode: "preview" | "apply"; cursor?: string };
    const root = workbenchRegisteredRoots.find((candidate) => candidate.id === payload.rootId);
    if (!root) throw new Error("Library root is no longer registered");
    await ctx.setPhase(`${payload.mode}: inspecting existing files`);
    if (root.domain === "rom") {
      const newPlatforms = new Set<string>();
      const report = await scanExistingGames(db, root, {
        mode: payload.mode,
        signal: ctx.signal,
        onNewRomEdition: (platform) => newPlatforms.add(platform),
        onProgress: async (progress) => {
          await ctx.setProgress(
            progress.examined,
            null,
            "games",
            `${progress.registered} registered; ${progress.review} need review`
          );
          await ctx.checkpointResult?.(progress);
        },
      });
      await ctx.checkpointResult?.(report);
      // RomM (optional): new games in a platform folder are handed over as one rescan of those
      // platforms. The job is gated like any outbound effect and skipped without a RomM connection.
      if (payload.mode === "apply" && newPlatforms.size) {
        const romm = await db.selectFrom("integrations").select("id").where("kind", "=", "romm").where("enabled", "=", 1).executeTakeFirst();
        if (romm)
          await engine.enqueue("romm.scan", { platforms: [...newPlatforms].sort() }, { correlationId: ctx.correlationId });
      }
      return report;
    }
    const total: ExistingLibraryReport = {
      rootId: root.id,
      mode: payload.mode,
      examined: 0,
      matched: 0,
      registered: 0,
      ownershipReconciled: 0,
      review: 0,
      skipped: 0,
      cursor: payload.cursor ?? null,
      complete: false,
      examples: [],
    };
    for (let pageNumber = 0; pageNumber < 200 && total.examined < 100000; pageNumber++) {
      const page = await scanExistingLibrary(db, root, {
        mode: payload.mode,
        cursor: total.cursor,
        signal: ctx.signal,
        onProgress: async (report) => {
          await ctx.setProgress(
            total.examined + report.examined,
            null,
            "files",
            `${total.registered + report.registered} registered; ${total.review + report.review} need review`
          );
        },
      }).catch((error: unknown) => {
        // a continuation whose signed position no longer verifies: the operator rescans
        if (error instanceof WorkbenchPathError && error.detail === "CURSOR_INVALID")
          throw new Error(EXISTING_SCAN_CURSOR_INVALID);
        throw error;
      });
      for (const key of [
        "examined",
        "matched",
        "registered",
        "ownershipReconciled",
        "review",
        "skipped",
      ] as const)
        total[key] += page[key];
      total.cursor = page.cursor;
      total.complete = page.complete;
      total.examples.push(...page.examples.slice(0, 100 - total.examples.length));
      // Durable UI checkpoint; interrupted/retried registration is idempotent at file identity.
      ctx.signal.throwIfAborted();
      await ctx.checkpointResult?.(total);
      if (!total.cursor) break;
    }
    // Albums filed in disc folders ("CD 01", "CD 02") are one album: join any disc editions an
    // earlier scan created into the album folder's edition.
    if (root.domain === "music" && payload.mode === "apply" && !total.cursor) {
      const discEditions = await mergeDiscFolderEditions(db);
      await reportHeldDiscFolders(attention, discEditions);
      return { ...total, discEditions };
    }
    return total;
  });
  // A folder keeps changing outside Mediarr: an album ripped to the share, a comic another app
  // finished. Every folder Mediarr already has files in is read again, so a new file is known
  // before Mediarr would search for it. A folder without registered files stays untouched.
  engine.registerHandler("library.scan-sweep", async (ctx) => {
    const queued: string[] = [];
    for (const root of workbenchRegisteredRoots) {
      if (root.kind !== "library" || !existingDomains.some((domain) => domain === root.domain)) continue;
      const folder = `${root.path.replace(/[\\/]+$/, "")}${path.sep}`;
      const registered = await db.selectFrom("file_assets").select("id")
        .where(sql<boolean>`substr(path, 1, ${folder.length}) = ${folder}`).limit(1).executeTakeFirst();
      if (!registered) continue;
      await engine.enqueue("library.scan-existing", { rootId: root.id, mode: "apply" }, {
        idempotencyKey: root.id, resourceRef: root.id, correlationId: ctx.correlationId, workload: "archival",
      });
      queued.push(root.id);
    }
    return { queued };
  });
  engine.registerHandler("library.reconcile-donor-files", async (ctx) => {
    const payload = ctx.payload as {
      app: "radarr" | "sonarr" | "lidarr";
      url: string;
      apiKeySealed: string;
      mode: "preview" | "apply";
      pathMappings?: DonorPathMapping[];
    };
    if (!secretBox) throw new Error("secrets are locked; cannot open the donor API key");
    const fsp = await import("node:fs/promises");
    const donorHttp = new SafeHttpClient({
      allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [],
      timeoutMs: 60_000,
    });
    await ctx.setPhase("reading donor inventory");
    const connection = { app: payload.app, url: payload.url, apiKey: secretBox.decrypt(payload.apiKeySealed) };
    const snapshot = await readDonorFiles(
      donorHttp,
      connection,
      {
        signal: ctx.signal,
        ...(payload.app === "sonarr" ? { reviewSonarrEpisodes: true as const, includeSonarrHistoryIdentity: true as const } : {}),
        onProgress: (done, total) =>
          void ctx.setProgress(done, total, "items", "reading donor inventory"),
      }
    );
    await ctx.setPhase(`${payload.mode}: verifying files`);
    const sonarr = payload.app === "sonarr" ? await import("./sonarrFileEvidence.js") : null;
    const historicalImports = sonarr
      ? await (await import("./sonarrHistoricalAlternates.js")).readSonarrHistoricalImports(donorHttp, connection, snapshot, ctx.signal)
      : undefined;
    const reconcile = sonarr?.verifySonarrFileEvidence ?? reconcileDonorFiles;
    const heldFindings: ReconcileFinding[] = [];
    const report = await reconcile(db, snapshot, {
      ...(sonarr ? { onHeldFinding: (finding: ReconcileFinding) => heldFindings.push(finding) } : {}),
      ...(historicalImports ? { historicalImports } : {}),
      mode: payload.mode,
      pathMappings: payload.pathMappings ?? [],
      signal: ctx.signal,
      batchSize: 200,
      stat: sonarr?.inspectSonarrEvidenceFile ?? (async (filePath) => {
        try {
          const st = await fsp.stat(filePath, { bigint: true });
          if (!st.isFile()) return null;
          return {
            sizeBytes: Number(st.size),
            mtime: new Date(Number(st.mtimeMs)).toISOString(),
            deviceId: String(st.dev),
            inode: String(st.ino),
            linkCount: Number(st.nlink),
          };
        } catch {
          return null;
        }
      }),
      rootExists: async (dir) => {
        try {
          return (await fsp.stat(dir)).isDirectory();
        } catch {
          return false;
        }
      },
      onProgress: (done, total, phase) => void ctx.setProgress(done, total, "files", phase),
    });
    const reportId = randomUUID();
    await storeFileReconciliation(db, reportId, report, heldFindings);
    await events.append("library.reconciled", {
      correlationId: ctx.correlationId,
      jobId: ctx.jobId,
      payload: {
        reportId,
        source: snapshot.source.app,
        mode: payload.mode,
        counts: report.counts,
        changes: report.changes,
      },
    });
    return {
      reportId,
      counts: report.counts,
      changes: report.changes,
      unmountedRoots: report.unmountedRoots,
      ...(report.sonarrIdentity ? { sonarrIdentity: report.sonarrIdentity } : {}),
      ...(report.sonarrHistoricalAlternates !== undefined ? { sonarrHistoricalAlternates: report.sonarrHistoricalAlternates } : {}),
    };
  });

  // Owner decision 2026-12-16: repeat the reviewed import of every kept source link (an opted-in
  // donor whose sealed key Mediarr keeps) so the library and the takeover evidence stay current
  // while the old apps keep changing. Exactly the Migration Center's apply: recovery snapshot first
  // when anything changes, then migration.arr.apply; files and Prowlarr are compared read-only.
  engine.registerHandler("migration.source-sync", async (ctx) => {
    const payload = (ctx.payload ?? {}) as { linkId?: string };
    const database = options.appConfig?.database;
    const sourceHttp = new SafeHttpClient({
      allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [],
      timeoutMs: 30_000,
    });
    const authorizeEffect = async (effectClass: "FILESYSTEM_WRITE" | "CONFIG_MUTATION", operation: string) => {
      const grant = await effectBroker.authorize(effectClass, operation);
      if (!grant.granted)
        throw new AppError(ErrorCode.EFFECT_DENIED, `${operation} is not allowed now (${grant.reason})`, 503);
    };
    await ctx.setPhase("syncing kept sources");
    return syncSourceLinks({
      db,
      cipher: secretBox,
      http: sourceHttp,
      authorizeEffect,
      backupDatabase: async () => {
        if (!database) throw new Error("no database configured for the recovery snapshot");
        await authorizeEffect("FILESYSTEM_WRITE", "migration.arr.backup");
        // Marked as a sync snapshot: its own small retention, never counted against the daily ones.
        const backup = await createBackup(db, { dataDir, database }, { purpose: "source-sync" });
        pruneSourceSyncBackups({ dataDir });
        return path.join(dataDir, "backups", backup.dbFile);
      },
      applyOptions: {
        beforeConfigurationMutation: (trx: Db, items: readonly PlanItem[]) =>
          beginMigrationConfigRestorePoint(trx, items, secretBox),
        authorizeSettingsMutation: (trx: Db) => authorizeDatabaseMutation(trx, "migration.arr.subtitle-default"),
      },
      reloadNaming,
      appendApplied: async (applied) => {
        await events.append("migration.applied", { correlationId: ctx.correlationId, payload: { ...applied, sync: true } });
      },
      enqueueFileReconcile: ({ idempotencyKey, ...input }) =>
        engine.enqueue("library.reconcile-donor-files", { ...input, mode: "apply" }, {
          idempotencyKey, correlationId: ctx.correlationId,
        }),
      enqueueLibraryScan: async (domains) => {
        const jobIds: string[] = [];
        for (const domain of domains) {
          if (domain === "comic") {
            // Same job as "Scan library" on the Comics page; registers files and releases Mylar holds.
            jobIds.push(await engine.enqueue("comics.library-scan", {}, {
              idempotencyKey: "source-sync:comics-library-scan", correlationId: ctx.correlationId,
            }));
            continue;
          }
          // Same job and key as the Existing libraries scan, so a manual scan and a sync coalesce.
          for (const root of workbenchRegisteredRoots.filter((r) => r.kind === "library" && r.domain === domain))
            jobIds.push(await engine.enqueue("library.scan-existing", { rootId: root.id, mode: "apply" }, {
              idempotencyKey: root.id, resourceRef: root.id, correlationId: ctx.correlationId, workload: "archival",
            }));
        }
        return jobIds;
      },
      compareProwlarr: async (input) =>
        (await storeProwlarrComparison(db, sourceHttp, (id) => indexerServices.planner.observatory.health(id), input)).reportId,
      reportFailure: async (link, detail) => {
        const fingerprint = `source-sync:${link.id}`;
        if (detail === null) return void (await attention.recover(fingerprint));
        await attention.raise({
          fingerprint,
          kind: "source-sync-failed",
          severity: "warning",
          title: `Keeping ${link.app} in sync failed`,
          detail: `${link.location}: ${detail}`,
          source: "migration.source-sync",
          actions: ["resolve"],
        });
      },
      reportRemoved: async (link, removed) => {
        const named = removed.items.slice(0, 10).map((item) =>
          item.children ? `${item.title} (+${item.children} ${item.kind === "artist" ? "albums" : "seasons"})` : item.title);
        const more = removed.total - named.length;
        await attention.raise({
          // one notice per sync run: a later run that removes more items raises its own
          fingerprint: `source-items-removed:${link.id}:${ctx.jobId}`,
          kind: "source-items-removed",
          severity: "info",
          title: `${removed.total} item(s) removed in ${link.app} are no longer monitored`,
          detail: `${link.location}: ${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}`.slice(0, 1000),
          source: "migration.source-sync",
          actions: ["resolve"],
        });
        await events.append("migration.source_items_unmonitored", {
          correlationId: ctx.correlationId,
          payload: { linkId: link.id, app: link.app, total: removed.total, items: removed.items },
        });
      },
      isEffectDenied: (error) => error instanceof AppError && error.code === ErrorCode.EFFECT_DENIED,
    }, { linkId: payload.linkId, runId: ctx.jobId, signal: ctx.signal });
  });

  // Subtitle evaluation shared by the scheduled sweep and import-triggered searches (M10
  // obligation): inventory → wanted, by each file's effective profile (item → slot → tag/foreign
  // rule → domain default → first profile) → provider search → placement. Without configured
  // providers it still computes WANTED honestly. Every evaluated file records its search time and
  // what it still wants: that drives the sweep order and the library-wide Wanted report.
  const evaluateSubtitleFiles = async (
    ctx: JobContext,
    files: readonly { id: string; path: string; media_info: string | null }[],
    trigger: SubtitleSearchTrigger
  ) => {
    if (!(await isExtensionEnabled(db, "mediarr.subtitles")))
      return { skipped: "the subtitle extension is disabled" as const };
    const { SubtitleInventory, isUpgrade } = await import("@mediarr/subtitles");
    // ST072: the first profile is only the last step of the shared order; the inventory applies
    // slot profile → domain default per file before falling back to it.
    const profileRow = await selectFirstLanguageProfile(db);
    if (!profileRow) return { skipped: "no language profile configured" as const };
    const domainDefaults = await readSubtitleDomainDefaults(db);
    const invalidDomainDefaults = Object.entries(domainDefaults)
      .filter(([, value]) => value.state === "invalid")
      .map(([domain]) => domain);
    const profile = {
      id: profileRow.id,
      name: profileRow.name,
      requirements: JSON.parse(profileRow.requirements) as never[],
      audioExclusions: JSON.parse(profileRow.audio_exclusions) as string[],
      equivalences: JSON.parse(profileRow.equivalences) as Record<string, string[]>,
    };
    const { engine: subEngine, activeProviderCount } = await createSubtitleEngine();
    // C1/B6: writing a subtitle to disk is a side effect — suppressed under the deny-all (Observe)
    // profile. Discovery/inventory/search still run; only the placement is withheld.
    const canPlaceSubtitles = (await mutationGuard.authorize("subtitles.place", "mutate"))
      .allowed;
    const inventory = new SubtitleInventory(db);
    let wantedTotal = 0;
    let placed = 0;
    let failures = 0;
    let evaluated = 0;
    const failureSample: { fileAssetId: string; stage: string; code: string }[] = [];
    const failed = (fileAssetId: string, stage: string, error?: unknown) => {
      ctx.signal.throwIfAborted();
      failures++;
      const code = error && typeof error === "object" && "code" in error &&
        typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code)
        ? error.code : `SUBTITLE_${stage.toUpperCase()}_FAILED`;
      if (failureSample.length < 10) failureSample.push({ fileAssetId, stage, code });
    };
    const wantedSample: unknown[] = [];
    for (const file of files) {
      if (ctx.signal.aborted) break;
      // an operator's audio-language correction wins while it still describes the file (TODO 142)
      const audioLanguages = await effectiveAudioLanguages(db, file.id, file.media_info);
      try {
        await inventory.syncEmbedded(file.id);
        await inventory.discoverExternal(file.id, file.path);
      } catch (error) {
        failed(file.id, "inventory", error);
        // the attempt still counts for the order: an unreadable file must not hold the queue's head
        await recordSubtitleEvaluation(db, file.id, trigger, null).catch(() => undefined);
        continue;
      }
      const wanted = await inventory.wanted(file.id, file.path, profile as never, audioLanguages);
      wantedTotal += wanted.length;
      if (wantedSample.length < 50)
        wantedSample.push(...wanted.slice(0, 50 - wantedSample.length));
      let stillWanted = wanted;
      const resolved = activeProviderCount > 0 && wanted.length > 0
        ? await resolveSubtitleSearchContext(db, file.id, file.path)
        : null;
      if (resolved) {
        let placedHere = 0;
        for (const entry of wanted) {
          let report: Awaited<ReturnType<typeof subEngine.search>>;
          try {
            report = await subEngine.search(entry.requirement, resolved.context,
              { equivalences: entry.equivalences }, resolved.query);
          } catch (error) {
            failed(file.id, "search", error);
            continue;
          }
          report.providerErrors.forEach(() => failed(file.id, "provider"));
          const best = report.candidates.find(
            (candidate) =>
              candidate.eligible &&
              isUpgrade(entry.existingScore, candidate.score, entry.requirement)
          );
          if (best && canPlaceSubtitles) {
            try {
              await subEngine.downloadAndPlace(best, file.id, file.path, entry.requirement);
              placed++;
              placedHere++;
            } catch (error) {
              failed(file.id, "placement", error);
            }
          }
        }
        // what a placement satisfied leaves the report; a below-cutoff one stays an upgrade
        if (placedHere > 0)
          stillWanted = await inventory.wanted(file.id, file.path, profile as never, audioLanguages);
      }
      try {
        await recordSubtitleEvaluation(db, file.id, trigger, stillWanted);
        evaluated++;
      } catch (error) {
        failed(file.id, "record", error);
      }
    }
    return {
      evaluated,
      wantedTotal,
      wantedSample,
      placed,
      failures,
      failureSample,
      providersConfigured: activeProviderCount,
      invalidDomainDefaults,
    };
  };

  // Scheduled sweep: never-evaluated files first (newest first, so fresh imports win), then the
  // files evaluated longest ago. The old cursor walked random UUID order, so a new file in a large
  // library could wait weeks; imports additionally queue `subtitles.search-files` for their files.
  engine.registerHandler(
    "subtitles.sweep",
    async (ctx) => {
      if (!(await isExtensionEnabled(db, "mediarr.subtitles")))
        return { skipped: "the subtitle extension is disabled" };
      const mediaFiles = await selectSubtitleSweepBatch(db, SUBTITLE_SWEEP_BATCH);
      const result = await evaluateSubtitleFiles(ctx, mediaFiles, "sweep");
      if ("skipped" in result) return result;
      const { wantedTotal: batchWantedTotal, placed, failures, failureSample, wantedSample,
        providersConfigured, invalidDomainDefaults } = result;
      // the library-wide total, not the sum over this batch
      const library = await readSubtitleWanted(db, { limit: 1 });
      const sweepReport = {
        sweptAt: new Date().toISOString(),
        filesChecked: mediaFiles.length,
        wanted: wantedSample,
        wantedTotal: library.total,
        wantedFiles: library.files,
        batchWantedTotal,
        placed,
        failures,
        failureSample,
        providersConfigured,
        // A default that names a deleted profile skips that media type rather than guessing.
        ...(invalidDomainDefaults.length ? { invalidDomainDefaults } : {}),
      };
      const key = "subtitles.lastSweep";
      const value = JSON.stringify(sweepReport);
      await db
        .insertInto("app_settings")
        .values({ key, value, updated_at: new Date().toISOString() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: new Date().toISOString() }))
        .execute();
      await events.append("subtitles.swept", {
        correlationId: ctx.correlationId,
        payload: { filesChecked: mediaFiles.length, wantedTotal: library.total, placed, failures, failureSample },
      });
      if (failures > 0) await attention.raise({
        fingerprint: "subtitles:sweep-failures", kind: "integration", severity: "warning",
        title: "Subtitle sweep completed with failures",
        detail: `${failures} inventory, provider or placement operations failed. The sweep report contains bounded error codes; affected files will be revisited by later sweeps.`,
        source: "subtitles.sweep", affected: failureSample.map((failure) => `file:${failure.fileAssetId}`),
        actions: ["resolve"],
      });
      return sweepReport;
    },
    { concurrency: 1 }
  );

  // Import-triggered search for the files one import placed. It waits (bounded) for the import's
  // Media Truth analysis, because embedded subtitles and audio languages come from it; a file
  // still unanalysed after that is left to the sweep, which takes never-searched files first.
  engine.registerHandler(
    "subtitles.search-files",
    async (ctx) => {
      const { fileAssetIds } = subtitleSearchFilesJobSchema.parse(ctx.payload);
      const recentlyEvaluated = new Date(Date.now() - SUBTITLE_RECENT_EVALUATION_MS).toISOString();
      const rows = await db
        .selectFrom("file_assets")
        .leftJoin("subtitle_search_state as state", "state.file_asset_id", "file_assets.id")
        .select([
          "file_assets.id",
          "file_assets.path",
          "file_assets.media_info",
          "file_assets.created_at",
          "state.last_searched_at as lastSearchedAt",
        ])
        .where("file_assets.id", "in", fileAssetIds)
        .where("file_assets.missing_since", "is", null)
        .where(hideAdultFile("file_assets.id"))
        .orderBy("file_assets.id")
        .execute();
      // a sweep that just evaluated the file already searched for it
      const pending = rows.filter((row) => !row.lastSearchedAt || row.lastSearchedAt < recentlyEvaluated);
      const unanalysed = pending.filter((row) => row.media_info === null);
      if (unanalysed.some((row) => Date.now() - Date.parse(row.created_at) < SUBTITLE_IMPORT_ANALYSIS_WAIT_MS))
        throw new JobDeferredError(
          new Date(Date.now() + SUBTITLE_IMPORT_ANALYSIS_RETRY_MS).toISOString(),
          "waiting for the imported files' media analysis"
        );
      const ready = pending.filter((row) => row.media_info !== null);
      const result = await evaluateSubtitleFiles(ctx, ready, "import");
      if ("skipped" in result) return result;
      const outcome = {
        files: ready.length,
        alreadyEvaluated: rows.length - pending.length,
        leftToSweep: unanalysed.length,
        wantedTotal: result.wantedTotal,
        placed: result.placed,
        failures: result.failures,
        failureSample: result.failureSample,
        providersConfigured: result.providersConfigured,
      };
      await events.append("subtitles.searched", {
        correlationId: ctx.correlationId,
        jobId: ctx.jobId,
        payload: { trigger: "import", ...outcome },
      });
      return outcome;
    },
    { concurrency: 1 }
  );

  /** Queue the import-triggered subtitle search for the video files an import placed. */
  const queueImportSubtitleSearch = async (
    ctx: JobContext,
    target: { paths?: readonly string[]; fileAssetIds?: readonly string[] },
    key: string
  ): Promise<string[]> => {
    if (!(await isExtensionEnabled(db, "mediarr.subtitles"))) return [];
    if (!(await selectFirstLanguageProfile(db))) return [];
    const ids = await importedVideoFileAssetIds(db, target);
    const jobIds: string[] = [];
    for (let offset = 0; offset < ids.length; offset += SUBTITLE_IMPORT_SEARCH_MAX_FILES)
      jobIds.push(await ctx.enqueueChild(
        "subtitles.search-files",
        { fileAssetIds: ids.slice(offset, offset + SUBTITLE_IMPORT_SEARCH_MAX_FILES) },
        {
          idempotencyKey: `subtitles-import:${key}:${offset}`,
          correlationId: ctx.correlationId,
          // the import's Media Truth analysis runs first; the job re-checks and waits if needed
          runAt: new Date(Date.now() + SUBTITLE_IMPORT_SEARCH_DELAY_MS).toISOString(),
        }
      ));
    return jobIds;
  };
  const queueImportSubtitleSearchSafely = async (
    ctx: JobContext,
    target: { paths?: readonly string[]; fileAssetIds?: readonly string[] },
    key: string
  ) => {
    try {
      return await queueImportSubtitleSearch(ctx, target, key);
    } catch (error) {
      // the import already succeeded; the sweep still picks never-searched files first
      await events.append("subtitles.import-search-skipped", {
        correlationId: ctx.correlationId,
        payload: { key, reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) },
      }).catch(() => undefined);
      return [];
    }
  };

  engine.registerHandler("subtitles.place", async (ctx) => {
    const payload = subtitlePlaceJobSchema.parse(ctx.payload);
    const media = await db
      .selectFrom("file_assets")
      .select(["id", "path"])
      .where("id", "=", payload.mediaFileAssetId)
      .where("missing_since", "is", null)
      .executeTakeFirstOrThrow();
    // Re-search at execution time and bind only the provider/ref pair that the server itself
    // returned. The queued payload may carry no client-controlled score, eligibility or path.
    const report = await subtitle.search({
      requirement: payload.requirement,
      mediaPath: media.path,
      mediaFileAssetId: media.id,
      query: {
        mediaTitle: payload.query.mediaTitle,
        ...(payload.query.season === undefined ? {} : { season: payload.query.season }),
        ...(payload.query.episode === undefined ? {} : { episode: payload.query.episode }),
        ...(payload.query.fileHash === undefined ? {} : { fileHash: payload.query.fileHash }),
      },
    });
    const selected = report.candidates.find(
      (candidate) =>
        candidate.candidate.provider === payload.candidate.provider &&
        candidate.candidate.downloadRef === payload.candidate.downloadRef
    );
    if (!selected)
      throw new Error("subtitle candidate is no longer available; search again before placing");
    await ctx.assertActive?.();
    const result = await subtitle.downloadAndPlace(
      selected,
      media.id,
      media.path,
      payload.requirement
    );
    await events.append("subtitle.placed", {
      correlationId: ctx.correlationId,
      jobId: ctx.jobId,
      resourceRef: `subtitle:${media.id}`,
      payload: {
        artifactId: result.artifactId,
        provider: selected.candidate.provider,
        score: selected.score,
        backedUp: Boolean(result.backedUp),
      },
    });
    return result;
  });

  engine.registerHandler("subtitles.sync", async (ctx) => {
    const payload = ctx.payload as { artifactId?: unknown; offsetMs?: unknown };
    if (typeof payload?.artifactId !== "string" || typeof payload?.offsetMs !== "number")
      throw new Error("invalid subtitle synchronization job payload");
    const { SubtitleEngine } = await import("@mediarr/subtitles");
    await ctx.assertActive?.();
    const result = await new SubtitleEngine(
      db,
      guardedRecycle,
      authorizeFilesystemWrite
    ).synchronize(payload.artifactId, payload.offsetMs);
    await events.append("subtitle.synchronized", {
      correlationId: ctx.correlationId,
      jobId: ctx.jobId,
      resourceRef: `subtitle:${result.sourceArtifactId}`,
      payload: {
        artifactId: result.artifactId,
        sourceArtifactId: result.sourceArtifactId,
        offsetMs: result.offsetMs,
        cueCount: result.cueCount,
        clampedCueCount: result.clampedCueCount,
        backedUp: Boolean(result.backedUp),
      },
    });
    return result;
  });

  engine.registerHandler("subtitles.extract", async (ctx) => {
    const payload = ctx.payload as { artifactId?: unknown };
    if (typeof payload?.artifactId !== "string")
      throw new Error("invalid subtitle extraction job payload");
    const source = await db
      .selectFrom("subtitle_artifacts")
      .innerJoin("file_assets", "file_assets.id", "subtitle_artifacts.media_file_asset_id")
      .select([
        "subtitle_artifacts.kind",
        "subtitle_artifacts.stream_index as streamIndex",
        "file_assets.path as mediaPath",
        "subtitle_artifacts.media_file_asset_id as mediaFileAssetId",
        "subtitle_artifacts.format",
        "file_assets.media_info as mediaInfo",
      ])
      .where("subtitle_artifacts.id", "=", payload.artifactId)
      .where("subtitle_artifacts.superseded_at", "is", null)
      .executeTakeFirstOrThrow();
    if (
      source.kind !== "embedded" ||
      source.streamIndex === null ||
      !Number.isInteger(source.streamIndex) ||
      source.streamIndex < 0
    )
      throw new Error("only an active embedded subtitle stream can be extracted");
    const { SubtitleEngine } = await import("@mediarr/subtitles");
    const ffmpeg = options.audiobookFfmpeg ?? spawnFfmpeg();
    await ctx.assertActive?.();
    const subtitleEngine = new SubtitleEngine(db, guardedRecycle, authorizeFilesystemWrite);
    // stream_index counts subtitle streams only, so ffmpeg selects it with `0:s:<n>`.
    const copyStream = async (mediaPath: string, streamIndex: number, outputPath: string, codec: string[]) => {
      const run = await ffmpeg(
        ["-nostdin", "-v", "error", "-y", "-i", mediaPath, "-map", `0:s:${streamIndex}`, ...codec, outputPath],
        { signal: ctx.signal, timeoutMs: 30 * 60 * 1000, maxOutputBytes: 1024 * 1024 }
      );
      if (run.code !== 0)
        throw new Error(`ffmpeg subtitle extraction failed (exit ${run.code ?? "unknown"})`);
    };
    let codec: string | null = null;
    try {
      const info = source.mediaInfo
        ? (JSON.parse(source.mediaInfo) as { subtitles?: { codec?: string | null }[] })
        : null;
      codec = info?.subtitles?.[source.streamIndex]?.codec ?? null;
    } catch {
      codec = null;
    }
    const extracted =
      source.format === "bitmap"
        ? await subtitleEngine.ocrEmbedded(payload.artifactId, source.mediaPath, {
            codec,
            signal: ctx.signal,
            extractSup: (mediaPath, streamIndex, outputPath) =>
              copyStream(mediaPath, streamIndex, outputPath, ["-c:s", "copy"]),
            recognize: (imagePath, language) =>
              (options.subtitleOcr ?? tesseractOcr)(imagePath, language, ctx.signal),
          })
        : await subtitleEngine.extractEmbedded(
            payload.artifactId,
            source.mediaPath,
            (mediaPath, streamIndex, outputPath) =>
              copyStream(mediaPath, streamIndex, outputPath, ["-c:s", "srt"])
          );
    await events.append("subtitle.extracted", {
      correlationId: ctx.correlationId,
      jobId: ctx.jobId,
      resourceRef: `subtitle:${payload.artifactId}`,
      payload: {
        artifactId: extracted.id,
        parentArtifactId: extracted.parent_artifact_id,
        mediaFileAssetId: extracted.media_file_asset_id,
      },
    });
    return extracted;
  });

  // Speech-to-text subtitles for Movies/Series (TODO 187): ffmpeg extracts a small mono audio
  // track to a private temp file, the owner's Whisper-compatible service returns SRT, and the
  // SubtitleEngine places it beside the media through the journaled sidecar path.
  engine.registerHandler("subtitles.transcribe", async (ctx) => {
    const payload = ctx.payload as { mediaFileAssetId?: unknown; language?: unknown };
    if (typeof payload?.mediaFileAssetId !== "string" || typeof payload.language !== "string")
      throw new Error("invalid subtitle transcription job payload");
    const settings = await readTranscriptionSettings(db);
    if (!settings.endpoint) return { skipped: "no transcription service is configured" };
    const media = await db
      .selectFrom("file_assets")
      .select(["id", "path"])
      .where("id", "=", payload.mediaFileAssetId)
      .where("missing_since", "is", null)
      .executeTakeFirstOrThrow();
    const transcriptionRoots = [libraryRoots.movie, libraryRoots.series].map((root, index) => ({
      id: `transcription:${index}`, kind: "library" as const, path: root, writable: false,
    }));
    const resolveMedia = async () => {
      const contained = await containPath(media.path, transcriptionRoots);
      if (!contained.relativePath || !(await lstat(contained.realPath)).isFile())
        throw new Error("the transcription source is not a regular library file");
      return contained.realPath;
    };
    await resolveMedia();
    const { SubtitleEngine } = await import("@mediarr/subtitles");
    const ffmpeg = options.audiobookFfmpeg ?? spawnFfmpeg();
    const apiKey = await metadataCredentials.resolve("whisper", "WHISPER_API_KEY");
    await ctx.assertActive?.();
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "mediarr-transcribe-"));
    try {
      const placed = await new SubtitleEngine(db, guardedRecycle, authorizeFilesystemWrite).transcribe(
        media.id,
        media.path,
        payload.language,
        async (_mediaPath, language) => {
          ctx.signal.throwIfAborted();
          const realMediaPath = await resolveMedia();
          const audio = path.join(tempDir, "audio.ogg");
          const run = await ffmpeg(
            ["-nostdin", "-v", "error", "-y", "-i", realMediaPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "24k", audio],
            { signal: ctx.signal, timeoutMs: 60 * 60 * 1000, maxOutputBytes: 1024 * 1024 }
          );
          if (run.code !== 0) throw new Error(`ffmpeg audio extraction failed (exit ${run.code ?? "unknown"})`);
          return transcribeAudio(
            clientHttp,
            { endpoint: settings.endpoint!, model: settings.model, apiKey },
            audio,
            { format: "srt", language, signal: ctx.signal }
          );
        }
      );
      await events.append("subtitle.transcribed", {
        correlationId: ctx.correlationId,
        jobId: ctx.jobId,
        resourceRef: `subtitle:${placed.id}`,
        payload: { artifactId: placed.id, mediaFileAssetId: media.id, model: settings.model },
      });
      return placed;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  // Translation is a durable, provider-backed transformation: the job pins the selected provider
  // rather than silently falling through to a different endpoint after a configuration change.
  // SubtitleEngine keeps the source/artifact lineage and filesystem publication guarantees; the
  // provider service owns provider health around actual egress only, so local source and write
  // errors never falsely mark a healthy endpoint as down.
  engine.registerHandler("subtitles.translate", async (ctx) => {
    const payload = subtitleTranslateJobSchema.parse(ctx.payload);
    const { SubtitleEngine } = await import("@mediarr/subtitles");
    await ctx.assertActive?.();
    const translated = await new SubtitleEngine(
      db,
      guardedRecycle,
      authorizeFilesystemWrite
    ).translate(payload.artifactId, payload.targetLanguage, (text, from, to, format) =>
      subtitleTranslation.translateDocument(
        payload.providerId,
        text,
        from,
        to,
        format,
        ctx.signal,
        payload.providerConfigRevision
      )
    );
    await events.append("subtitle.translated", {
      correlationId: ctx.correlationId,
      jobId: ctx.jobId,
      resourceRef: `subtitle:${payload.artifactId}`,
      payload: {
        artifactId: translated.id,
        sourceArtifactId: payload.artifactId,
        providerId: payload.providerId,
        targetLanguage: translated.language,
      },
    });
    return translated;
  });

  engine.registerHandler("backup.create", async (ctx) => {
    const database = options.appConfig?.database;
    if (!database) return { skipped: "no database configured" };
    // ST104: the operator's retention, and the next run realigned to the chosen time of day.
    const backupPolicy = await readBackupPolicy(db);
    // A volume without room for the snapshot is pruned by policy first (never the newest complete
    // backup); otherwise a full disk failed every later backup, as the prune only ran after one.
    const space = await ensureBackupSpace({ dataDir, database }, backupPolicy);
    if (space.removed)
      await events.append("backup.pruned_for_space", {
        payload: { removed: space.removed, freeBytes: space.freeBytes, expectedBytes: space.expectedBytes },
      });
    // R19: SQLite → VACUUM INTO snapshot; PostgreSQL → portable logical archive. Both are real.
    const backup = await createBackup(db, { dataDir, database });
    const pruned = pruneBackups({ dataDir }, backupPolicy);
    await alignBackupSchedule(db, backupPolicy);
    await events.append("backup.created", {
      payload: { name: backup.name, sizeBytes: backup.sizeBytes, pruned },
    });
    let drill: Awaited<ReturnType<typeof automaticRestoreDrill>>;
    try {
      drill = await automaticRestoreDrill({ dataDir, database }, backup.name, ctx);
    } catch {
      // Lease/cancellation failures stay engine-owned. Active storage/evidence failures are visible,
      // but filesystem/driver error text (which can name private paths or hosts) is never published.
      await ctx.assertActive!();
      await attention.raise({
        fingerprint: "backup-automatic-restore-drill", kind: "backup-restore-drill-failed", severity: "warning",
        title: "Automatic backup restore drill failed",
        detail: "The automatic disposable restore result could not be recorded. Review Backups and the storage configuration; the live database was not restored.",
        explanation: {
          what: "The automatic disposable restore has no recorded outcome.",
          why: "The restore evidence could not be read or saved to backup storage.",
          impact: "This backup is not proven restorable by this attempt; the existing offsite upload still runs.",
          dataSafety: "The live database and library files were not restored or replaced.",
          attempted: "Mediarr created the local backup and attempted its disposable restore and atomic proof recording.",
          recommended: "Administrator: check backup storage availability and permissions, then open System → Backups and run Test disposable restore.",
        },
        source: "backup", affected: { backup: backup.name }, actions: ["resolve"],
      });
      // Preserve the existing local backup/offsite path; this receipt carries no positive proof.
      drill = { attempted: false, lastAttempt: null };
    }
    if (drill.attempted) {
      await ctx.assertActive!();
      await events.append("backup.restore_drilled", {
        correlationId: ctx.correlationId, jobId: ctx.jobId,
        payload: { name: backup.name, ok: drill.record.ok, counts: drill.record.counts },
      });
    }
    // Reconcile persisted outcomes even when not due, covering a restart after proof but before incident.
    const lastDrill = drill.attempted ? drill.record : drill.lastAttempt;
    if (lastDrill) {
      await ctx.assertActive!();
      if (lastDrill.ok) await attention.recover("backup-automatic-restore-drill");
      else await attention.raise({
        fingerprint: "backup-automatic-restore-drill", kind: "backup-restore-drill-failed", severity: "warning",
        title: "Automatic backup restore drill failed",
        detail: "The disposable restore could not be verified. Review Backups and run a new disposable restore test; the live database was not restored.",
        explanation: {
          what: "The automatic disposable restore did not prove this backup restorable.",
          why: "Backup verification, disposable migration, table-count evidence or backup-presence checks failed.",
          impact: "The failed proof remains visible; the next daily backup retries the test and the existing offsite upload still runs.",
          dataSafety: "The live database and library files were not restored or replaced; earlier passing backup proofs are retained.",
          attempted: "Mediarr tested a disposable target and recorded the failed outcome without publishing private driver errors.",
          recommended: "Administrator: inspect System → Backups, check the backup and disposable database permissions, then run Test disposable restore before relying on this backup.",
        },
        source: "backup", affected: { backup: lastDrill.backupName }, actions: ["resolve"],
      });
    }
    // Encrypted offsite copy when configured; a bucket outage is an incident, not a failed backup.
    // The backup itself is reviewed maintenance; leaving the system is not, so the upload asks the
    // broker on its own and Observe/deny-all keeps the copy local.
    const offsiteGrant = await effectBroker.authorize("EXTERNAL_MUTATION", "backup.offsite-upload");
    const offsite = !offsiteGrant.granted ? null : await (async () => {
      try {
        return await uploadAfterBackup(
          {
            dataDir,
            allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [],
            offsiteBackup: await resolveOffsiteBackupSettings(db, { offsiteBackup: options.appConfig?.offsiteBackup ?? null }, secretBox),
          },
          backup.name
        );
      } catch {
        return { ok: false as const, error: "Offsite backup settings could not be read. Review the target and encryption key." };
      }
    })();
    if (offsite?.ok === false) {
      await events.append("backup.offsite_failed", {
        payload: { name: backup.name, error: offsite.error },
      });
      await attention.raise({
        fingerprint: "backup-offsite-upload",
        kind: "backup-offsite-failed",
        severity: "warning",
        title: "Offsite backup upload failed",
        detail: `${offsite.error}. The local backup ${backup.name} is intact.`,
        source: "backup",
        affected: { backup: backup.name },
        actions: ["resolve"],
      });
    } else if (offsite?.ok) {
      await events.append("backup.offsite_uploaded", {
        payload: { name: backup.name, key: offsite.key, sizeBytes: offsite.sizeBytes },
      });
      await attention.recover("backup-offsite-upload");
    }
    return {
      name: backup.name,
      sizeBytes: backup.sizeBytes,
      pruned,
      ...(drill.attempted ? { restoreDrill: { ok: drill.record.ok, counts: drill.record.counts } } : {}),
      ...(offsite ? { offsite } : {}),
    };
  }, { concurrency: 1 });

  // FE004: free-space measurement per library root for the "disk full in N days" forecast. Stats
  // the filesystem and writes only its own samples table. Owner-approved reviewed MAINTENANCE
  // (DECISION_LOG 2026-11-11), so the forecast also fills under Observe.
  engine.registerHandler("storage.sample", async () =>
    recordStorageSamples({ db, roots: workbench.roots() })
  );
  // OM095: opt-in libretro box art for games without any image (a no-op until enabled).
  engine.registerHandler("games.libretro-boxart", async () => fillLibretroBoxart(db, publicHttp));
  // FE092: watched state from the linked Trakt account (a no-op until an account is linked).
  const recordTraktAccountHealth = async () => {
    const fingerprint = "trakt:account-relink";
    if (await traktRelinkRequired(metadataCredentials)) await attention.raise({
      fingerprint, kind: "integration", severity: "warning", title: "Trakt account needs to be linked again",
      detail: "Trakt rejected the account credentials. Open the Trakt integration and link the account again to resume synchronization.",
      source: "trakt", actions: ["resolve"],
    });
    else {
      const incidents = await db.selectFrom("attention_incidents").select("id")
        .where("fingerprint", "=", fingerprint).where("state", "in", ["open", "snoozed"]).execute();
      for (const incident of incidents) await attention.resolve(incident.id);
    }
  };
  engine.registerHandler("trakt.watched-sync", async () => {
    const result = await syncTraktWatched(db, publicHttp, metadataCredentials);
    await recordTraktAccountHealth();
    return result;
  });
  // FE094: report the collection to Trakt; EXTERNAL_MUTATION, so Observe refuses it, and a no-op
  // until the operator switches reporting on.
  engine.registerHandler("trakt.collection-report", async () => {
    const result = await reportTraktCollection(db, publicHttp, metadataCredentials);
    await recordTraktAccountHealth();
    return result;
  });
  // ST110: opt-in daily update check against the operator's own release source; a new version
  // becomes one Attention notice (deduplicated per version), which the notification routes carry.
  engine.registerHandler("updates.auto-check", async () => {
    if (!(await readAutoCheck(db))) return { enabled: false };
    const { release, error } = await fetchAvailableRelease(db, clientHttp);
    if (release) {
      await attention.raise({
        fingerprint: `update-available:${release.version}`,
        kind: "update_available",
        severity: "info",
        title: `Mediarr ${release.version} is available`,
        detail: `The configured release source offers ${release.version} on the ${release.channel} channel. Mediarr does not update itself; the Updates panel shows the readiness checks and the steps.`,
        source: "updates",
        affected: { version: release.version },
        actions: ["open:/system"],
        explanation: {
          what: `A newer Mediarr version (${release.version}) is published by the configured release source.`,
          why: "The daily update check is enabled and found a version newer than the running one.",
          impact: "Nothing changes until you apply the update yourself.",
          dataSafety: "Mediarr does not download or install anything.",
          attempted: "One read of the release manifest you configured.",
          recommended: "Open System → Updates, review the readiness checks, take a backup and apply it with your deployment tooling.",
        },
      });
    }
    return { enabled: true, available: release?.version ?? null, error };
  });
  // FE071: retest indexers paused by a failure streak once their cool-off ends (capabilities read).
  engine.registerHandler("indexers.retest", async (ctx) =>
    retestPausedIndexers({
      db,
      observatory: indexerServices.planner.observatory,
      fetchCapabilities: async (row) => (await indexerServices.clientFor(row)).fetchCapabilities(),
      signal: ctx.signal,
    })
  );
  engine.registerHandler("indexers.reenable", async (ctx) => {
    const result = await reenableExpiredIndexers(db);
    for (const id of result.reenabled) indexerServices.invalidate?.(id);
    if (result.reenabled.length)
      await events
        .append("indexers.reenabled", {
          correlationId: ctx.correlationId,
          jobId: ctx.jobId,
          payload: { indexerIds: result.reenabled },
        })
        .catch(() => undefined);
    return result;
  });
  engine.registerHandler("retention.prune", async (ctx) => {
    const report = await pruneRetention(db);
    // D2/A1: a failing step no longer aborts the run; it is recorded so it stays visible.
    if (report.failedSteps.length)
      await events
        .append("retention.step_failed", {
          correlationId: ctx.correlationId,
          jobId: ctx.jobId,
          payload: { failedSteps: report.failedSteps },
        })
        .catch(() => undefined);
    return report;
  });
  // S2 — identity-checked purge of expired recycle items, re-authorized FILESYSTEM_DESTRUCTIVE.
  // Owner-configurable (recycle.autoPurge, default ON after 30 days): when disabled it is a no-op.
  engine.registerHandler("recycle.purge", async () => {
    const setting = await readRecycleAutoPurge(db);
    if (!setting.enabled) return { enabled: false, purged: 0 };
    const report = await guardedRecycle.purgeExpired({ olderThanDays: setting.days });
    if (report.review.length > 0) {
      // ONE fingerprinted incident (occurrences accumulate) — paths stay out of the payload.
      await attention.raise({
        fingerprint: "recycle:purge-identity-review",
        kind: "recycle-purge-review",
        severity: "warning",
        title: "Recycled files need review before purge",
        detail: `${report.review.length} recycled item(s) no longer match their recorded identity`,
        source: "recycle-purge",
        affected: { recycleItemIds: report.review.slice(0, 50).map((item) => item.id) },
        actions: ["resolve"],
        explanation: {
          what: "The recycle purge found items whose recycle path no longer holds the recycled file.",
          why: "The file was replaced, resized or moved after it was recycled.",
          impact: "These items are kept and excluded from automatic purge.",
          dataSafety: "Nothing was deleted; the current files were left untouched.",
          attempted: "The recorded device, inode and size were compared before any unlink.",
          recommended: "Inspect the recycle items and restore or remove them manually.",
        },
      });
    }
    return { enabled: true, days: setting.days, ...report, review: report.review.length };
  });
  engine.registerHandler("representation.retention.prune", async (ctx) =>
    commands.executeRepresentationRetention(ctx.payload as RepresentationRetentionJobInput, ctx)
  );

  /**
   * §6 — a broken notification channel is itself an operational problem, and the one problem the
   * notification system cannot tell you about by notifying you. So a target that reaches FAILING
   * raises an Attention incident (deduplicated on the target fingerprint, so N retries increment one
   * item), and the first success clears it.
   */
  const noteNotificationHealth = async (
    targetId: string,
    targetName: string,
    health: DeliveryHealth,
    error?: string
  ): Promise<void> => {
    const fingerprint = `notification-target-unhealthy:${targetId}`;
    if (health.health === "healthy") {
      await attention.recover(fingerprint);
      return;
    }
    if (health.health !== "failing") return; // one blip is not an incident
    await attention.raise({
      fingerprint,
      kind: "notification_delivery_failing",
      severity: "warning",
      title: `Notification target "${targetName}" is not delivering`,
      detail: health.pausedNow
        ? `${health.consecutiveFailures} consecutive delivery failures${error ? `: ${error}` : ""}. The target is now paused: nothing is sent to it until you resume it on the Integrations page.`
        : `${health.consecutiveFailures} consecutive delivery failures${error ? `: ${error}` : ""}. Notifications routed to this target are being retried but are not reaching you.`,
      source: "notifications",
      affected: { targetId },
      actions: ["open:/integrations"],
    });
  };

  // -- integration outbox deliverers ----------------------------------------
  const deliverScopedOutbox = async <T>(
    kind: string,
    payload: unknown,
    send: () => Promise<T>
  ): Promise<T> =>
    migrationExecution.runOutbox(kind, payload, async () => {
      const grant = await effectBroker.authorize("EXTERNAL_MUTATION", `outbox:${kind}`);
      if (!grant.granted)
        throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.outbox_delivery_scope_was_revoked_5ff28db6da"), 503);
      return send();
    });
  const completionPingHttp = new SafeHttpClient({ allowPrivateHosts: options.appConfig?.allowPrivateHosts ?? [], timeoutMs: 5000, retries: 0, maxRedirects: 0 });
  outbox.registerDeliverer("operations.completion-ping", async (_kind, payload) => {
    // The existing outbox authorizer is checked again immediately before this external effect.
    const grant = await effectBroker.authorize("EXTERNAL_MUTATION", "outbox:operations.completion-ping");
    if (!grant.granted) throw new Error("Completion ping is blocked by the current runtime mode");
    return deliverCompletionWebhook(db, completionPingHttp, secretBox, payload);
  });
  outbox.registerDeliverer("notification", async (_kind, payload) => {
    const { targetId, incidentId, digestIncidentIds } = payload as {
      targetId: string;
      message: NotificationMessage;
      incidentId?: string;
      digestIncidentIds?: string[];
    };
    const target = await db
      .selectFrom("notification_targets")
      .selectAll()
      .where("id", "=", targetId)
      .executeTakeFirst();
    // Settled without sending; the delivery history says so instead of showing a delivery.
    if (!target) return { notSent: "the target was deleted" };
    if (target.enabled !== 1) return { notSent: "the target is disabled" };
    if (target.paused_at) return { notSent: "the target is paused" }; // ST087: until the operator resumes
    if (!(await isExtensionEnabled(db, "mediarr.notifications")))
      return { notSent: "notifications are switched off" };
    const targetKind = target.kind;
    // A custom script runs a program on this host: it is a side effect the runtime mode must allow.
    if (targetKind === "custom-script") {
      const grant = await mutationGuard.authorize("notifications.custom-script", "mutate");
      if (!grant.allowed) return { notSent: `custom scripts are not run now (${grant.reason})` };
    }
    // ST089: a target set to "compact" gets the title and one short line
    const message =
      notificationMessageFormat(target.message_format) === "compact"
        ? compactNotificationMessage((payload as { message: NotificationMessage }).message)
        : (payload as { message: NotificationMessage }).message;
    try {
      if (targetKind === "webpush") {
        // Per-person channel: each subscription gets the push only if its user could see the
        // incident(s) in the app right now. A partial success is never retried (no duplicates on
        // the devices that got it); nothing delivered with a transient failure drives a retry.
        const incidentIds = incidentId ? [incidentId] : (digestIncidentIds ?? []);
        // SN094: lead with the media title. Only movie:/episode: refs resolve, so a private (adult-*)
        // ref or a privacy-scoped attention incident never gains a title here.
        const mediaTitle = message.resourceRef
          ? ((await resourceLabels(db, [message.resourceRef])).get(message.resourceRef)?.title ?? null)
          : null;
        // VI085: an import push shows the title's poster, only through Mediarr's own artwork route
        // and only for a title that resolved above (so never for a private item).
        const image =
          message.event === "IMPORT_COMPLETED" && mediaTitle && message.resourceRef
            ? pushImagePath(
                (await posterUrlsForRefs(db, [message.resourceRef]).catch(() => new Map<string, string>())).get(message.resourceRef)
              )
            : undefined;
        const openUrl = resourcePath(message.resourceRef);
        const summary = await deliverScopedOutbox("notification", payload, () =>
          webPush.deliver(
            {
              title: titleFirstPushTitle(mediaTitle, message.title),
              body: message.body,
              tag: incidentId ?? `digest:${message.occurredAt}`,
              url: openUrl,
              // SN086: buttons only open pages; "search again" asks for confirmation in the app
              actions: pushActionsFor(message.event, mediaTitle ? message.resourceRef : null, openUrl),
              ...(image ? { image } : {}),
            },
            incidentIds
          )
        );
        if (summary.sent === 0 && summary.failed > 0)
          throw new Error(`Web Push delivery failed for ${summary.failed} subscription(s)`);
      } else
      await deliverScopedOutbox("notification", payload, async () =>
        deliverToNotificationTarget(
          { db, http: clientHttp, scriptsDir: notificationScriptsDir(dataDir), applicationUrl: await notificationLinkBase(db, options.appConfig?.publicUrl) },
          targetKind,
          openSettings(target.settings, secretBox),
          // Links are resolved at delivery, so every enqueue path (live, deferred, digest) gets one.
          // ST124: the address set for notification links wins over the deployment's public URL.
          { ...message, telegramActions: targetKind === "telegram" ? await telegramDownloadActions.buttons(targetId, incidentId, message) : [], link: resourceLink(await notificationLinkBase(db, options.appConfig?.publicUrl), message.resourceRef) }
        )
      );
      await notificationRouter.recordDelivery(targetId, { ok: true });
      await noteNotificationHealth(targetId, target.name, {
        health: "healthy",
        consecutiveFailures: 0,
      });
    } catch (err) {
      // Health is recorded on BOTH paths: a channel that quietly stopped working is otherwise
      // indistinguishable from one with nothing to say. The throw still drives the Outbox retry.
      const health = await notificationRouter.recordDelivery(targetId, {
        ok: false,
        error: (err as Error).message,
      });
      await noteNotificationHealth(targetId, target.name, health, (err as Error).message);
      throw err;
    }
  });

  // Acquisition sources (TODO 198): every way Mediarr obtains media, behind one typed seam.
  const acquisitionSources: AcquisitionSource[] = [
    {
      key: "indexers",
      kind: "indexed-release",
      displayName: "Indexer search (Torznab, Newznab, RSS, definitions)",
      displayNameMessage: successDescriptor("successMessage.source.indexers"),
      resourceKinds: ["movie", "episode", "season", "series", "album", "book", "audiobook-edition", "comic-issue", "comic-series"],
      available: async () => {
        const row = await db.selectFrom("indexers").select("id").where("enabled", "=", 1).executeTakeFirst();
        return row ? { available: true, reason: null } : { available: false, reason: "no enabled indexer", reasonMessage: successDescriptor("successMessage.list.noIndexer") };
      },
    },
    {
      key: "soulseek",
      kind: "peer-search",
      displayName: "Soulseek (slskd)",
      resourceKinds: ["album"],
      available: async () => {
        const row = await db.selectFrom("integrations").select("id").where("kind", "=", "slskd").where("enabled", "=", 1).executeTakeFirst();
        return row ? { available: true, reason: null } : { available: false, reason: "no enabled slskd integration", reasonMessage: successDescriptor("successMessage.list.noSoulseek") };
      },
    },
    {
      key: "yt-dlp",
      kind: "extractor",
      displayName: "yt-dlp extractor",
      displayNameMessage: successDescriptor("successMessage.source.extractor"),
      resourceKinds: ["creator-media", "creator"],
      available: async () => {
        const caps = await creatorExtractor.capabilities();
        return caps.reachable
          ? { available: true, reason: null }
          : { available: false, reason: caps.detail ?? "yt-dlp is not reachable", ...(caps.detail == null ? { reasonMessage: successDescriptor("successMessage.list.ytdlpUnavailable") } : {}) };
      },
    },
    {
      key: "direct-media",
      kind: "direct-media",
      displayName: "Direct media URLs",
      displayNameMessage: successDescriptor("successMessage.source.direct"),
      resourceKinds: ["creator-media", "creator"],
      available: async () => ({ available: true, reason: null }),
    },
  ];

  // Tdarr secondary representations (TODO 49): only for a Tdarr integration whose `secondary`
  // settings name a folder-to-folder library; the library setting is re-checked before staging.
  const tdarrSecondaryDeps = async (integrationId: string): Promise<TdarrSecondaryDeps | null> => {
    const row = await db
      .selectFrom("integrations")
      .selectAll()
      .where("id", "=", integrationId)
      .executeTakeFirst();
    if (!row || row.enabled !== 1 || row.kind !== "tdarr") return null;
    const settings = openSettings(row.settings, secretBox) as { secondary?: TdarrSecondaryDeps["settings"];
    };
    const secondary = settings.secondary;
    if (!secondary?.libraryId || !secondary.slotKey || !secondary.stageDir || !secondary.outputDir || !secondary.tdarrStageDir)
      return null;
    const client = buildIntegrationClient(clientHttp, row, secretBox);
    if (!(client instanceof TdarrClient)) return null;
    return {
      db,
      integrationId,
      settings: secondary,
      requestScan: async (libraryId, paths) => {
        const library = (await client.libraries()).find((entry) => entry.id === libraryId);
        if (!library) throw new Error(`Tdarr library ${libraryId} does not exist`);
        // in-place conversion would write next to the staged hardlink's name; only folder-to-folder
        // libraries keep Tdarr's output apart from anything Mediarr placed
        if (!library.folderToFolderConversion)
          throw new Error(`Tdarr library "${library.name}" must convert folder-to-folder`);
        await client.requestScanIn(libraryId, paths);
      },
      authorizeWrite: async (operation) => {
        const grant = await effectBroker.authorize("FILESYSTEM_WRITE", operation);
        if (!grant.granted) throw new Error(grant.reason ?? "filesystem writes are not allowed");
      },
      analyze: (filePath) => analyzeFile(filePath, options.ffprobeRunner),
      importIntoSlot: (input) =>
        orchestrator.importLocalMovieRepresentation({ ...input, preserveSource: false }),
    };
  };
  engine.registerHandler("tdarr.secondary.request", async (ctx) => {
    const { integrationId, movieId } = ctx.payload as { integrationId: string; movieId: string };
    const deps = await tdarrSecondaryDeps(integrationId);
    if (!deps) return { skipped: "no Tdarr secondary-representation configuration" };
    return requestSecondary(deps, movieId);
  });
  engine.registerHandler("tdarr.secondary.collect", async (ctx) => {
    const rows = await db.selectFrom("integrations").select("id").where("kind", "=", "tdarr").where("enabled", "=", 1).execute();
    const reports: unknown[] = [];
    for (const row of rows) {
      const deps = await tdarrSecondaryDeps(row.id);
      if (!deps) continue;
      const importedSecondaries: string[] = [];
      reports.push(await collectSecondaries({
        ...deps,
        onImported: async (fileAssetId) => void importedSecondaries.push(fileAssetId),
      }));
      // a Tdarr version is a new video file of its own: search its subtitles like an import's
      if (importedSecondaries.length)
        await queueImportSubtitleSearchSafely(ctx, { fileAssetIds: importedSecondaries }, `tdarr:${ctx.jobId}:${row.id}`);
      if (deps.settings.auto) {
        await enqueueEligibleSecondaries(deps, async (movieId) => {
          ctx.signal.throwIfAborted();
          await ctx.assertActive?.();
          return engine.enqueue(
            "tdarr.secondary.request",
            { integrationId: row.id, movieId },
            { idempotencyKey: `tdarr-secondary:${movieId}:${deps.settings.slotKey}`, correlationId: ctx.correlationId }
          );
        });
      }
    }
    return { integrations: reports.length, reports };
  });

  // RomM (optional): ask each enabled RomM connection (or the one named) for a quick rescan of the
  // platforms Mediarr registered games in, and keep RomM's answer for the integration card.
  engine.registerHandler("romm.scan", async (ctx) => {
    const payload = ctx.payload as { integrationId?: string; platforms?: unknown };
    const platforms = Array.isArray(payload.platforms)
      ? payload.platforms.filter((name): name is string => typeof name === "string").slice(0, 200)
      : [];
    if (!platforms.length) return { skipped: "no platforms to hand over" };
    let query = db.selectFrom("integrations").selectAll().where("kind", "=", "romm").where("enabled", "=", 1);
    if (payload.integrationId) query = query.where("id", "=", payload.integrationId);
    const handoffs = [];
    for (const row of await query.orderBy("name").execute()) {
      ctx.signal.throwIfAborted();
      const client = buildIntegrationClient(clientHttp, row, secretBox);
      if (!(client instanceof RommClient)) continue;
      const handoff = await handOverToRomm(client, platforms);
      await recordRommHandoff(db, row.id, handoff);
      handoffs.push({ integration: row.name, ...handoff });
    }
    return { integrations: handoffs.length, handoffs };
  });

  outbox.registerDeliverer("tdarr.scan", async (_kind, payload) => {
    const { integrationId, paths } = payload as { integrationId: string; paths: string[] };
    const currentPaths = (await postImportHandoffPaths(db, paths)).tdarr;
    if (currentPaths.length === 0) return;
    const row = await db
      .selectFrom("integrations")
      .selectAll()
      .where("id", "=", integrationId)
      .executeTakeFirst();
    if (!row || row.enabled !== 1) return;
    const client = buildIntegrationClient(clientHttp, row, secretBox);
    if (client instanceof TdarrClient) {
      await deliverScopedOutbox("tdarr.scan", payload, () => client.requestScan(currentPaths));
      // race guard: while Tdarr may be rewriting these files, upgrades must not replace them
      const holdUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await db
        .updateTable("file_assets")
        .set({ post_processing_until: holdUntil })
        .where("path", "in", currentPaths)
        .execute();
    }
  });

  // Optional cross-seed handoff: one search request per imported torrent. The outcome is recorded
  // as an event on the integration (shown in its detail panel); an unauthorized answer fails the
  // delivery so it ends visible in Attention instead of silently succeeding.
  outbox.registerDeliverer("crossseed.notify", async (_kind, payload) => {
    const { integrationId, infoHash } = payload as { integrationId: string; infoHash: string };
    const row = await db.selectFrom("integrations").selectAll().where("id", "=", integrationId).executeTakeFirst();
    if (!row || row.enabled !== 1 || row.kind !== "cross-seed") return;
    const client = buildIntegrationClient(clientHttp, row, secretBox);
    if (!(client instanceof CrossSeedClient)) return;
    const outcome = await deliverScopedOutbox("crossseed.notify", payload, () => client.notifyCompleted(infoHash));
    await events.append("crossseed.notified", {
      resourceRef: `integration:${integrationId}`,
      payload: { integrationId, infoHash: infoHash.toLowerCase(), outcome },
    });
    if (outcome === "unauthorized") throw new Error("cross-seed refused the API key; check the cross-seed connection");
  });

  outbox.registerDeliverer("mediaserver.refresh", async (_kind, payload) => {
    const { integrationId, paths } = payload as { integrationId: string; paths: string[] };
    const currentPaths = (await postImportHandoffPaths(db, paths)).mediaServer;
    if (currentPaths.length === 0) return;
    if (!(await isExtensionEnabled(db, "mediarr.media-servers"))) return;
    const row = await db
      .selectFrom("integrations")
      .selectAll()
      .where("id", "=", integrationId)
      .executeTakeFirst();
    if (!row || row.enabled !== 1) return;
    const client = buildIntegrationClient(clientHttp, row, secretBox);
    if (client instanceof MediaServerClient) {
      const settings = openSettings(row.settings, secretBox) as { pathMappings?: unknown };
      const rawMappings = settings.pathMappings;
      if (rawMappings !== undefined && (!Array.isArray(rawMappings) || rawMappings.some((mapping) =>
        !mapping || typeof mapping !== "object" || typeof mapping.mediarrPath !== "string" || typeof mapping.serverPath !== "string")))
        throw new Error("Media-server path mappings are invalid; targeted refresh refused");
      const mappings = (rawMappings ?? []) as MediaServerPathMapping[];
      // Validate every target before sending any; partial mapping failures never trigger a broad scan.
      const serverPaths = currentPaths.map((file) => toServerPath(file, mappings));
      for (const p of serverPaths)
        await deliverScopedOutbox("mediaserver.refresh", payload, () =>
          // ST079: the card shows the last targeted scan with its time and duration
          timedScan(db, integrationId, "targeted", () => client.publishFilePath(p), (r) => r.target)
        );
    }
  });

  // Kavita/Komga/BookLore: rescan exactly the library holding the imported book (opt-in for
  // Kavita/Komga). The outbox authorizer withholds it under deny-all; deliverScopedOutbox re-checks
  // the effect right before the request, and the outcome is the integration's recorded last scan.
  outbox.registerDeliverer(READER_LIBRARY_REFRESH_TOPIC, async (_kind, payload) => {
    await deliverReaderLibraryRefresh({ db, http: clientHttp, cipher: secretBox,
      send: (work) => deliverScopedOutbox(READER_LIBRARY_REFRESH_TOPIC, payload, work) }, payload);
  });

  // -- persisted events → DURABLE notification fan-out (awaited append hook) --
  // Registered as an EventLog append hook so the outbox enqueue happens inside append() —
  // durable (never lost to a detached promise) and deterministic (observable once append
  // resolves). Replaces the former fire-and-forget emitter callback (root cause of the PG
  // notification-outbox test flake and a crash-window durability hole).
  events.setAppendHook(async (event) => {
    // §1 — normalize FIRST. The job engine emits far more than a person wants to hear about, and an
    // event with no user-meaningful class is dropped here rather than forwarded "just in case".
    const normalized = normalizeEvent({
      type: event.type,
      resourceRef: event.resourceRef ?? null,
      correlationId: event.correlationId ?? null,
      occurredAt: event.occurredAt,
      payload: (event.payload ?? null) as Record<string, unknown> | null,
    });
    if (!normalized) return;

    // FE066 / SN088: imports of one title bundle into one notification per grouping window
    const group =
      normalized.class === "IMPORT_COMPLETED"
        ? await notificationGroupFor(db, normalized.resourceRef)
        : undefined;
    const routed = await notificationRouter.route(group ? { ...normalized, group } : normalized);
    // a deferred bundle (or quiet-hours hold) is delivered by the sweep; make sure it runs
    if (routed.decisions.some((decision) => decision.action === "defer"))
      await scheduler.define(
        "notifications-sweep",
        "notifications.sweep",
        { kind: "interval", everyMs: 60_000 },
        null
      );
    for (const decision of routed.decisions) {
      // digest/defer/grouped are all "do not send now"; a later digest or deferral sweep delivers
      // them, and `grouped` means an equivalent incident was already sent.
      if (decision.action !== "deliver") continue;
      const payload = await notificationRouter.messageFor(decision.incidentId);
      if (!payload) continue;
      const message: NotificationMessage = {
        event: payload.eventClass,
        title: `Mediarr: ${payload.title}`,
        body: payload.body,
        resourceRef: payload.resourceRef,
        occurredAt: payload.occurredAt,
        severity: payload.severity,
      };
      // The INCIDENT id is the dedupe key: an Outbox retry re-delivers the same incident rather than
      // manufacturing a second user-visible notification.
      await outbox.enqueue(
        "notification",
        { targetId: decision.targetId, message, incidentId: decision.incidentId },
        { dedupeKey: `incident:${decision.incidentId}` }
      );
      await notificationRouter.markDelivered(decision.incidentId);
    }
  });

  const approveAudiobookRecoveryPhysicalRoot = async (root: string) => {
    // Historical recovery verifies existing bytes and changes metadata only.
    await containPath(
      root,
      workbenchRegisteredRoots.filter(
        (entry) => entry.kind === "library" && entry.domain === "audiobook"
      )
    );
  };

  return {
    engine,
    notificationScriptsDir: notificationScriptsDir(dataDir),
    scheduler,
    homeAssistantMqtt: privateHomeAssistantMqtt.api,
    traktWatchlist,
    telegramDownloadActions,
    mediaServerCollections,
    events,
    privateCorrelations,
    outbox,
    clientRegistry,
    extensions,
    acquisitionSources,
    clientRouter,
    orchestrator,
    hunt,
    seriesSearch,
    indexerServices,
    recycleBin: guardedRecycle,
    orphanRemediation,
    torrentRetirement,
    renameOperations,
    libraryRoots,
    musicLibraryRoot,
    metadata,
    musicBrainz,
    musicCatalog,
    clientSpeedModes,
    downloadMoveCompleted,
    comicIssueCreators,
    enqueueComicCreatorIndex,
    tmdb,
    creatorFollow,
    seriesAliasCorrection: {
      seriesStructureByTvdb: (tvdbId, signal) =>
        metadataGovernor.schedule("tmdb", "foreground", () => tmdb.seriesStructureByTvdb(tvdbId, signal), signal),
    },
    seriesEpisodeOrders: {
      list: (seriesId, signal) => metadataGovernor.schedule("tmdb", "foreground", () => tmdb.seriesEpisodeOrders(seriesId, signal), signal),
      details: (orderId, signal) => metadataGovernor.schedule("tmdb", "foreground", () => tmdb.episodeOrderDetails(orderId, signal), signal),
    },
    openLibrary,
    audiobookAudibleMetadata,
    readerProgress,
    musicPlayCounts,
    musicListeningGaps,
    musicPlaylists,
    registerMetadataProvider,
    monitor,
    registerMonitorProvider,
    creatorExtractor,
    ytdlpUpdates,
    directMediaExtractor,
    policy,
    ownership,
    workbench,
    integrityRepairs,
    musicDeduplication,
    ...(secretBox ? { secretBox } : {}),
    effectBroker,
    authorizeDatabaseMutation,
    authorizeFilesystemMutation,
    effectBrokerForDatabase,
    audiobookImports: {
      libraryRoot: audiobookLibraryRoot,
      authorizeMetadata: authorizeAudiobookMetadata,
      list: (editionId) =>
        listAudiobookImportFulfillments(db, editionId, audiobookLibraryRoot, async (root) => {
          await approveAudiobookImportRecoveryRoot(
            db,
            root,
            audiobookLibraryRoot,
            approveAudiobookRecoveryPhysicalRoot
          );
          return true;
        }),
      recover: async (planId, editionId, authorize = authorizeAudiobookMetadata) => {
        const review = await reviewAudiobookImportRecoveryRoot(
          db,
          planId,
          editionId,
          audiobookLibraryRoot,
          approveAudiobookRecoveryPhysicalRoot
        );
        return fulfillAudiobookImport(db, planId, editionId, review.libraryRoot, async (trx) => {
          const grant = await authorize(trx);
          const current = await reviewAudiobookImportRecoveryRoot(
            trx ?? db,
            planId,
            editionId,
            audiobookLibraryRoot,
            approveAudiobookRecoveryPhysicalRoot
          );
          if (current.revision !== review.revision)
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.original_audiobook_recovery_root_or_91f4ac576c"),
              409
            );
          return grant;
        });
      },
    },
    notificationRouter,
    notificationDigests,
    webPush,
    listSync,
    listSourceKinds: () => Object.keys(LIST_SOURCE_DESCRIPTORS),
    subtitle,
    subtitleProviders,
    subtitleTranslation,
    bookMonitoring,
    recovery,
    quarantine,
    governor,
    reloadResourcePolicy,
    releasePush,
    mode,
    attention,
    healthCoach,
    changePlanner,
    mutationGuard,
    migrationExecution,
    commands,
    soulseek,
    ...(secretsKey ? { secretsKey } : {}),
    secretsKeyStatus: () => secretsKeyStatus,
    ...(secretBox ? { secretBox } : {}),
    metadataGovernor,
    metadataCredentials,
    comicIssueSource,
    prepareIndexers,
    reloadNaming,
    async start() {
      // Imports read the free-space floor synchronously; load the stored value before any job runs.
      await refreshImportFloor(db);
      // H-secret: validate the encryption key against the stored encrypted state BEFORE anything runs.
      // A key mismatch is recorded (health reports NOT healthy) and never silently "fixed" with a new
      // key. A fresh install adopts and records the current key's fingerprint.
      if (secretsKey) {
        // V4-S1 — resume any secret-key rotation a prior process crashed in the middle of BEFORE
        // validating: a mid-rotation crash leaves a durable record; resuming re-encrypts the remaining
        // stores and flips the fingerprint only after every store verifies under the new key. If it
        // cannot complete (e.g. the previous key is unavailable), validate() below finds the
        // undecryptable rows and reports key_mismatch, so health never comes up falsely healthy.
        const resumed = await secretsKey.resumeRotationIfPending();
        if (resumed.resumed)
          await events.append("secrets.rotation_resumed", {
            payload: { rotationId: resumed.rotationId ?? null },
          });
        secretsKeyStatus = await secretsKey.validate();
        if (secretsKeyStatus.state === "key_mismatch") {
          await events.append("secrets.key_mismatch", {
            payload: {
              reason: secretsKeyStatus.reason,
              expected: secretsKeyStatus.expected,
              actual: secretsKeyStatus.actual,
            },
          });
        }
      }
      // Reconcile receipts for moves that finished before a crash or DB failure. This only reads
      // source/destination bytes and writes DB receipts; it never retries a source-consuming move.
      // S7 — half-done link+unlink moves (Unraid shfs) are finished only when the runtime mode
      // grants a destructive capability; under Observe both names are left untouched.
      const linkedRecovery = await effectBroker.authorize(
        "FILESYSTEM_DESTRUCTIVE",
        "recycle.recover"
      );
      const linkedCap = linkedRecovery.granted ? linkedRecovery.capability : undefined;
      await recycleBin.recoverInterrupted(linkedCap);
      await quarantine.recoverInterrupted(linkedCap);
      await orphanRemediation.recoverInterrupted();
      await renameOperations.recoverInterrupted();
      // Ledger #219: a batch adoption interrupted mid-apply is reconciled by per-item idempotency key.
      await new DownloadAdoptionBatchService(db).recoverInterrupted();
      await ensureDefaultPolicies(db);
      await ensureDefaultRepresentations(db, libraryRoots);
      await reloadNaming();
      await reloadResourcePolicy();
      await scheduler.define(
        "sessions-cleanup",
        "sessions.cleanup",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "creator-live-sweep",
        "creator.live-sweep",
        { kind: "interval", everyMs: 30 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "creator-ytdlp-update",
        "creator.ytdlp-update",
        { kind: "interval", everyMs: 7 * 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "anime-id-mappings",
        "anime.id-mappings",
        { kind: "interval", everyMs: 7 * 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "websub-renew",
        "websub.renew",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "adult-search-wanted",
        "adult.search-wanted",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "mediaserver-play-state",
        "mediaserver.play-state",
        { kind: "interval", everyMs: 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "series-scene-mappings",
        "series.scene-mappings",
        { kind: "interval", everyMs: 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "tdarr-secondary-collect",
        "tdarr.secondary.collect",
        { kind: "interval", everyMs: 10 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "creator-retention",
        "creator.retention",
        { kind: "interval", everyMs: 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "creator-upgrades",
        "creator.upgrades",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "podcasts-upgrades",
        "podcasts.upgrades",
        { kind: "interval", everyMs: 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "ownership-client-sync",
        "ownership.client-sync",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "clients-bandwidth",
        "clients.bandwidth",
        { kind: "interval", everyMs: 5 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "downloads-seed-handoff",
        "downloads.seed-handoff",
        { kind: "interval", everyMs: 5 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "clients-remote-stream",
        "clients.remote-stream",
        { kind: "interval", everyMs: 2 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "downloads-poll",
        "downloads.poll",
        { kind: "interval", everyMs: 60 * 1000 },
        null
      );
      await scheduler.define(
        "downloads-observe",
        "downloads.observe",
        // A9: this handler honours ctx.signal, so it opts into the scheduled-run timeout.
        { kind: "interval", everyMs: 2 * 60 * 1000, timeoutMs: defaultScheduledTimeoutMs(2 * 60 * 1000) },
        null
      );
      await scheduler.define(
        "hunt-tick",
        "hunt.tick",
        // A9: this handler honours ctx.signal, so it opts into the scheduled-run timeout.
        { kind: "interval", everyMs: 10 * 60 * 1000, timeoutMs: defaultScheduledTimeoutMs(10 * 60 * 1000) },
        null
      );
      await scheduler.define(
        "series-search-recover",
        "series.search-recover",
        { kind: "interval", everyMs: 60 * 1000 },
        null
      );
      await scheduler.define(
        "media-analyze-sweep",
        "media.analyze",
        // A9: this handler honours ctx.signal, so it opts into the scheduled-run timeout.
        { kind: "interval", everyMs: 30 * 60 * 1000, timeoutMs: defaultScheduledTimeoutMs(30 * 60 * 1000) },
        null
      );
      await scheduler.define(
        "series-refresh-sweep",
        "series.refresh-sweep",
        { kind: "interval", everyMs: 15 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "music-wanted-sweep",
        "music.wanted-sweep",
        { kind: "interval", everyMs: 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "music-follow-sweep",
        "music.follow-sweep",
        { kind: "interval", everyMs: 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "series-trial-follow",
        "series.trial-follow",
        { kind: "interval", everyMs: 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "library-enrich-sweep",
        "library.enrich-sweep",
        { kind: "interval", everyMs: 15 * 60 * 1000 },
        null
      );
      // Digest-mode rules and quiet-hours holds are delivered only by this sweep, so it runs on
      // every install: a healthy system raises few deferring events and would otherwise never
      // schedule it, leaving digest incidents held indefinitely.
      await scheduler.define("notifications-sweep", "notifications.sweep", { kind: "interval", everyMs: 60_000 }, null);
      await scheduler.define(
        "backup-daily",
        "backup.create",
        { kind: "interval", everyMs: 24 * 60 * 60 * 1000 },
        null
      );
      const cleanupSchedule = await db.selectFrom("job_schedules").select("name").where("name", "=", "cleanup-weekly").executeTakeFirst();
      await scheduler.define("cleanup-weekly", "cleanup.observe-weekly", { kind: "interval", everyMs: 7 * 24 * 60 * 60 * 1000 }, null);
      await scheduler.define("download-client-vpn-observation", "download-clients.vpn-observe", { kind: "interval", everyMs: 5 * 60 * 1000 }, null);
      await scheduler.define("media-collections.sweep", "media-collections.sweep", { kind: "interval", everyMs: 60 * 60_000, timeoutMs: 30 * 60_000 }, {}, { enabled: true, runImmediately: false });
      await scheduler.define("trakt.watchlist-tick", "trakt.watchlist-tick", { kind: "interval", everyMs: 15 * 60_000 }, {}, { enabled: true, runImmediately: false });
      await scheduler.define("home-assistant.publish", "home-assistant.publish", { kind: "interval", everyMs: 60_000 }, {}, { enabled: true, runImmediately: false });
      await scheduler.define("music.playlist-sweep", "music.playlist-sweep", { kind: "interval", everyMs: 60 * 60 * 1000, timeoutMs: 30 * 60 * 1000 }, {}, { enabled: true, runImmediately: false });
      await scheduler.define("completion-monitor-observation", "operations.completion-observe", { kind: "interval", everyMs: 60_000 }, null);
      // First installation gets an initial read-only report; restarts preserve the durable cadence.
      if (!cleanupSchedule) await db.updateTable("job_schedules").set({ next_run_at: nowIso() }).where("name", "=", "cleanup-weekly").execute();
      await scheduler.define(
        "retention-prune",
        "retention.prune",
        { kind: "interval", everyMs: 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "import-sweep-interrupted",
        "import.sweep-interrupted",
        { kind: "interval", everyMs: 15 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "recovery-rehunt-sweep",
        "recovery.rehunt-sweep",
        { kind: "interval", everyMs: 5 * 60 * 1000, timeoutMs: defaultScheduledTimeoutMs(5 * 60 * 1000) },
        null
      );
      await scheduler.define(
        "lists-sweep",
        "lists.sweep",
        { kind: "interval", everyMs: 5 * 60 * 1000, timeoutMs: defaultScheduledTimeoutMs(5 * 60 * 1000) },
        null
      );
      await scheduler.define(
        "indexers-retest",
        "indexers.retest",
        { kind: "interval", everyMs: 5 * 60 * 1000, timeoutMs: defaultScheduledTimeoutMs(5 * 60 * 1000) },
        null
      );
      await scheduler.define(
        "indexers-reenable",
        "indexers.reenable",
        { kind: "interval", everyMs: 5 * 60 * 1000, timeoutMs: defaultScheduledTimeoutMs(5 * 60 * 1000) },
        null
      );
      await scheduler.define(
        "storage-sample",
        "storage.sample",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "trakt-watched-sync",
        "trakt.watched-sync",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "trakt-collection-report",
        "trakt.collection-report",
        { kind: "interval", everyMs: 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "games-libretro-boxart",
        "games.libretro-boxart",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      // ST110: a no-op unless the operator enabled the daily check and configured a source
      await scheduler.define(
        "updates-auto-check",
        "updates.auto-check",
        { kind: "interval", everyMs: 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "recycle-purge",
        "recycle.purge",
        { kind: "interval", everyMs: 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "subtitles-sweep",
        "subtitles.sweep",
        { kind: "interval", everyMs: 12 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "library-integrity",
        "library.integrity",
        { kind: "interval", everyMs: 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "library-scan-weekly",
        "library.scan-sweep",
        { kind: "interval", everyMs: 7 * 24 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "rss-sync",
        "rss.sync",
        // A9: this handler honours ctx.signal, so it opts into the scheduled-run timeout.
        { kind: "interval", everyMs: 15 * 60 * 1000, timeoutMs: defaultScheduledTimeoutMs(15 * 60 * 1000) },
        null
      );
      await scheduler.define(
        "acquisition-delays",
        "acquisition.delays",
        // A9: this handler honours ctx.signal, so it opts into the scheduled-run timeout.
        { kind: "interval", everyMs: 60_000, timeoutMs: defaultScheduledTimeoutMs(60_000) },
        null
      );
      await scheduler.define(
        "acquisition-held-grabs",
        "acquisition.held-grabs",
        { kind: "interval", everyMs: 2 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "source-sync",
        "migration.source-sync",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "comics-adopt",
        "comics.adopt",
        { kind: "interval", everyMs: 6 * 60 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "monitor-tick",
        "monitor.tick",
        { kind: "interval", everyMs: 5 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "periodicals-sweep",
        "periodicals.sweep",
        { kind: "interval", everyMs: 60 * 60 * 1000 },
        null
      );
      // R10.2: drive requested backfills (history walks) — separate cadence from future ticks.
      await scheduler.define(
        "monitor-backfill",
        "monitor.backfill",
        { kind: "interval", everyMs: 2 * 60 * 1000 },
        null
      );
      // M35: periodic Operations sweep — Health Coach → deduplicated Attention Inbox.
      await scheduler.define(
        "operations-sweep",
        "operations.sweep",
        { kind: "interval", everyMs: 10 * 60 * 1000 },
        null
      );
      await scheduler.define(
        "library-rename-reconcile",
        "library.rename-reconcile",
        { kind: "interval", everyMs: 60_000 },
        null
      );
      // Retire branch-era consumer work before workers start. Keep persisted history and all
      // ordinary schedules/notifications; these exact kinds no longer have a product surface.
      await db.updateTable("job_schedules")
        .set({ enabled: 0, updated_at: nowIso() })
        .where("name", "=", "requests-sweep").where("job_type", "=", "requests.sweep")
        .where("enabled", "=", 1).execute();
      const retiredRequests = await db.selectFrom("jobs").select("id")
        .where("type", "=", "requests.sweep").where("status", "=", "queued").execute();
      for (const job of retiredRequests) await engine.requestCancel(job.id);
      await db.updateTable("outbox")
        .set({ status: "dead", last_error: "Household request notifications retired; not delivered" })
        .where("kind", "=", "request-ready").where("status", "=", "pending").execute();
      await engine.start();
      await scheduler.start();
      await outbox.start();
      // A restart can renumber every mount. When a few registered files show that, the library
      // scan (which repairs the recorded numbers) is due now, not at its next daily run. Never
      // blocks the start; one scan per hour at most.
      void libraryDeviceDrifted(db)
        .then(async (drifted) => {
          if (!drifted) return;
          await engine.enqueue("library.integrity", null, {
            idempotencyKey: `device-drift:${new Date().toISOString().slice(0, 13)}`,
          });
        })
        .catch(() => undefined);
    },
    async stop() {
      await Promise.all([scheduler.stop(), outbox.stop(), engine.stop()]);
      await subtitleProviderHttp.close();
    },
  };
}

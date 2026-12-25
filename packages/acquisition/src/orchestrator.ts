import { readComicArchivePolicy } from "@mediarr/comics";
import {
  captureVideoUpgradeAdmission,
  matchingVideoUpgradeAdmission,
  persistVideoUpgradeAdmission,
  type VideoUpgradeAdmission,
} from "./video-upgrade-admission.js";
import {
  prepareVideoUpgradeHistory,
  observeVideoRetirement,
  finalizeVideoUpgradeHistory,
  resumeVideoUpgradeFinalization,
} from "./video-upgrade-history.js";
import { AcquisitionIntentAdapters } from "./domain-intent-adapters.js";
import { recordGrabImportCompletion } from "./import-completion.js";
import {
  VIDEO_UPGRADE_BUDGET_KEY,
  parseVideoUpgradeBudgetPolicy,
  proveVideoUpgradeBudget,
  quoteVideoUpgradeBudget,
  reserveVideoUpgradeBudget,
  releaseRejectedVideoUpgradeBudget,
  type UpgradeBudgetDecision,
  type UpgradeBudgetProof,
} from "./video-upgrade-budget.js";

import {
  createVideoMappingRegistry,
  probeNamingMediaInfo,
  RepresentationSlotUnresolvedError,
  resolveVideoAcquisitionRoots as resolveVideoRoots,
  type VideoImportMapping,
} from "./domain-video-mapping.js";
import { createAcquisitionItemRegistry } from "./domain-item-handlers.js";
import {
  createAcquisitionImportRegistry,
  audioReview,
  audioResult,
} from "./domain-import-handlers.js";
import { createAcquisitionTargetRegistry } from "./domain-target-handlers.js";
import type { MusicAlbumAcquisitionPorts } from "./music-album.js";
import { createHash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import type { Db, GrabsTable, IndexersTable } from "@mediarr/database";
import { currentActorId, nowIso, isPostgresDb, sql } from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  videoUpgradeDispatchProtected,
  videoUpgradeTagProtected,
  assertVideoUpgradePlanAllowed,
  isVideoUpgradeProtectionConflict,
  FileAssetRepository,
  MovieRepository,
  MovieRepresentationRepository,
  EpisodeRepresentationRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  readVideoRootOverrides,
  readEpisodeNumbering,
  readSeriesEpisodeOrderNumbers,
  assertSeriesEpisodeOrderCurrent,
  EpisodeOrderNeedsReviewError,
  readEpisodeSlotMonitoring,
  readEpisodeSlotSeasonGates,
  seriesSlotFallback,
  type EffectiveVideoRoots,
  SeriesRepository,
  AcquisitionExclusionRepository,
  withRepresentationWrite,
  loadMovieAvailability,
  type RepresentationSlot,
} from "@mediarr/domain";
import {
  domainCategoryKey,
  DownloadDispatchRejected,
  effectiveCategory,
  parseDomainCategories,
  infohashFromMagnet,
  infohashFromTorrentFile,
  isDispatchRejection,
  grabSeedObligations,
  seedGoalFromContract,
  SeedContractStore,
  type AddDownloadInput,
  type AddDownloadResult,
  type ClientConfig,
  type DownloadClientAdapter,
  type ClientRouter,
} from "@mediarr/download-clients";
import {
  captureTargetContainment,
  containExistingPath,
  hasExecutableOrLinkExtension,
  sidecarOwner,
  targetContainmentVerifier,
  WorkbenchPathError,
  type ContainedMapping,
  type ExternalArchiveTool,
  type Recycler,
  type TargetContainmentEvidence,
} from "@mediarr/storage";
import {
  IndexerAdmission,
  Observatory,
  indexerServesDomain,
  indexersForDomain,
  type SearchIntent,
  type IndexedReleaseSource,
  type RawRelease,
  type ReleaseGroup,
} from "@mediarr/indexers";
import { isUniqueViolation, type EventLog } from "@mediarr/jobs";
import { HELD_GRAB_REASON, holdGrabsEnabled, probeClient } from "./held-grabs.js";
import { FeedCatchup } from "./feeds.js";
import { AcquisitionDelays } from "./delays.js";
import {
  BookIsbnIntentAdmissionError,
  withBookIsbnIntentAdmission,
  type BookIsbnIntentWitness,
} from "./book-isbn-intent-admission.js";
import { importAcquiredAudiobook, type AcquiredAudiobookImportDeps } from "./audiobook-import.js";
import {
  AudiobookIntentAdmissionError,
  withAudiobookIntentAdmission,
  type AudiobookIntentContext,
  type AudiobookIntentWitness,
} from "./audiobook-intent-admission.js";
import { type AudiobookDelayBinding } from "./audiobook-delay-binding.js";
import {
  recordAudiobookAcquisitionIntent,
  readAudiobookAcquisitionIntent,
  serializeAudiobookAcquisitionPayload,
  type AudioProbeRunner,
  type AudiobookAcquisitionPayload,
} from "@mediarr/audiobooks";
import { NamingEngine, seriesUsesSeasonFolder } from "@mediarr/naming";
import {
  classifyQuality,
  DecisionEngine,
  parseRelease,
  relaxPolicyForQuality,
  releaseRevision,
  type DecisionPolicy,
  type DecisionTarget,
  type CandidateEvaluation,
  type DomainMatcher,
} from "@mediarr/release-engine";
import { excludeBlocklisted } from "./blocklist.js";
import {
  classifySidecar,
  ImportExecutor,
  INTERRUPTED_EXECUTION,
  markImportInterrupted,
  planImport,
  reconcileImportedFiles,
  type ImportPlan,
  type ImportPolicy,
} from "@mediarr/storage";

const MEDIA_EXTENSIONS = new Set([".mkv", ".mp4", ".avi", ".m4v", ".mov", ".wmv", ".ts"]);
const AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".m4a",
  ".m4b",
  ".aac",
  ".opus",
  ".ogg",
  ".flac",
  ".wav",
  ".aif",
  ".aiff",
  ".wma",
]);

/** Operational source evidence, never a release/content failure. */
export const IMPORT_PATH_BLOCKED_PREFIX = "import_path_blocked:";

/**
 * ACTIVE grab states (C2/B4) — a grab still "occupies" its release for idempotency while in any of
 * these. Once it leaves (imported/failed/abandoned) a re-grab of the same release is allowed. Kept in
 * sync with the `grabs_active_idempotency` partial index (migration 0034).
 */
const ACTIVE_GRAB_STATES = [
  "pending",
  "dispatching",
  "dispatch_unknown",
  "sent",
  "downloading",
  "completed",
] as const;

/** OP082 — the recorded operator exception a single relaxed search carries. */
export interface QualityRelaxationOption {
  id: string;
  extraQuality: string;
}

/** Passed only by the server's reviewed one-film acquisition route. */
export interface ScopedFilmPilotDispatch {
  claim(transaction: Db, input: { grabId: string; clientId: string; infohash: string }): Promise<boolean>;
  add(capability: EffectCapability, routed: { adapter: DownloadClientAdapter; config: ClientConfig },
    input: AddDownloadInput, infohash: string): Promise<AddDownloadResult>;
}

interface LocalVideoImportPlanInput {
  sourcePath: string;
  preserveSource: boolean;
  correlationId: string;
  expectedTargetPath?: string;
  expectedSourceContentSha256?: string;
  expectedStrategy?: "copy" | "hardlink" | "move";
}

export interface OrchestratorDeps {
  db: Db;
  /** V3-H11 — DB dialect so the multi-filesystem reservation set uses the PG advisory lock under real
   * concurrency (crash-atomicity itself is dialect-agnostic via a single transaction). */
  dialect?: "sqlite" | "postgres";
  /** V3-C1 — mints an ACQUISITION capability (broker-bound) right before external dispatch; returns
   * null when the runtime mode denies it. The adapter's `add` requires this capability. */
  acquisitionCapability: (
    op: string,
    resourceRef?: string,
    slotIdentity?: string | null,
    /** the release about to be sent, when one is (Partial checks a season pack's release) */
    releaseTitle?: string
  ) => Promise<EffectCapability | null>;
  /** Pure current broker/migration admission, without minting a dispatch capability or intent.
   * The final acquisitionCapability boundary remains authoritative and unchanged. */
  acquisitionPreflight?: (
    op: string,
    resourceRef?: string,
    slotIdentity?: string | null,
    releaseTitle?: string
  ) => Promise<boolean>;
  /** V3-C1 — mints a FILESYSTEM_WRITE capability (broker-bound) for the journaled import; the
   * ImportExecutor requires it and fails the plan closed when the mode denies. */
  filesystemWriteCapability: () => Promise<EffectCapability | null>;
  domainImportMetadataCapability?: (transaction: Db) => Promise<EffectCapability | null>;
  domainImportStageRoot?: string;
  /** Opens RAR comics (.cbr) so a download can be checked before it is placed. */
  comicArchiveTool?: ExternalArchiveTool;
  /** Pinned Book materialization and metadata fulfillment share current transaction-bound authority. */
  bookImportMetadataCapability?: (transaction?: Db) => Promise<EffectCapability | null>;
  audiobookImportMetadataCapability?: (transaction?: Db) => Promise<EffectCapability | null>;
  audiobookImportCompletion?: (transaction: Db, grabId: string, planId: string) => Promise<void>;
  audiobookProbeRunner?: AudioProbeRunner;
  /** SQL-only current material and shared Audio search policy, on the caller's snapshot. */
  resolveAudiobookIntent?: (
    transaction: Db,
    resourceRef: string,
    originalPayload?: AudiobookAcquisitionPayload
  ) => Promise<AudiobookIntentContext | null>;
  verifyAudiobookDesiredScope?: (
    transaction: Db,
    payload: AudiobookAcquisitionPayload
  ) => Promise<boolean>;
  /** Revalidate the actual planned destination at every journal write boundary. */
  verifyTarget?: (targetPath: string) => Promise<boolean>;
  /** Restrict actual parsed episode mappings before any plan or canonical attachment. */
  verifyImportResources?: (resourceRefs: string[]) => Promise<boolean>;
  /** Partial takeover: a season pack skips episodes whose slot already has a file (never replaces). */
  skipOccupiedPackEpisodes?: () => Promise<boolean>;
  /**
   * Partial takeover (2026-10-29): a Book/Audiobook edition that already has the intended copy keeps
   * it; the import places nothing and records "kept existing" evidence instead of replacing it.
   */
  keepsExistingCopy?: (
    resourceRef: string,
    format: string | null,
    /** copies placed by this same grab (crash-retry of its own import) never count as existing */
    grab?: { id: string; correlationId: string; importPlanId: string | null }
  ) => Promise<boolean>;
  /**
   * Partial takeover scope fences for the Book import (no-op outside a Partial migration context).
   */
  verifyScopedTarget?: (targetPath: string) => Promise<boolean>;
  verifyScopedImportResources?: (resourceRefs: string[]) => Promise<boolean>;
  /**
   * Partial takeover / ledger #219: an adopted grab of exactly the reviewed (multi-)season pack may
   * import, and only while the current scope covers every episode of its recorded adoption pin.
   */
  allowsAdoptedPack?: (resourceRef: string, pinnedEpisodeRefs: string[]) => Promise<boolean>;
  planner: IndexedReleaseSource;
  clientRouter: ClientRouter;
  events: EventLog;
  namingEngine?: NamingEngine;
  /** ffprobe analysis of a file for the MediaInfo naming tokens; absent leaves them empty */
  analyzeMedia?: (filePath: string) => Promise<unknown>;
  /**
   * fetches .torrent/.nzb bytes so deterministic infohash identity is available at add; the
   * indexer decides how its own links open (login session, or through the release's page)
   */
  fetchReleaseFile?: (
    url: string,
    options: { indexerId: string; captureMagnet?: true }
  ) => Promise<Uint8Array | { magnetUrl: string } | { rejected: string }>;
  /** Resolve the reporting client's filesystem view into one registered, canonically-contained root. */
  resolveDownloadOutputPath: (
    clientId: string,
    reportedPath: string
  ) => Promise<ContainedMapping | null>;
  libraryRoots: {
    movie: string;
    series: string;
    comic?: string;
    book?: string;
    audiobook?: string;
    /** optional adult domain root (`library:adult`); absent means adult imports fail closed */
    adult?: string;
  };
  importPolicy: ImportPolicy;
  recycleBin?: Recycler;
  /**
   * Optional archive-preparation seam supplied by the server runtime. It extracts into isolated
   * staging under the import JobEngine/ResourceGovernor lease; the returned output then follows the
   * normal Media Truth + File Operation Journal path. Comic archives are domain media and bypass it.
   */
  prepareImportOutput?: (input: {
    grabId: string;
    sourcePath: string;
    audiobookPlanId?: string;
    assertActive?: (transaction?: Db) => Promise<void>;
    signal?: AbortSignal;
    onProgress?: (current: number, total: number | null, phase: string) => Promise<void>;
  }) => Promise<PreparedAcquisitionOutput>;
  /**
   * Optional pre-import PAYLOAD gate (§30). Distinct from archive-shape safety: it answers "is what
   * came out the kind of thing we expected to import?". Returning `failClosed` stops the import and
   * hands the payload to quarantine — the pipeline never cherry-picks the good files out of a payload
   * that also shipped something it must not carry.
   */
  screenPayload?: (input: {
    grabId: string;
    files: string[];
  }) => Promise<{ failClosed: boolean; reason: string | null }>;
  /** user-level seed policy merged (stricter-wins) with indexer policy */
  userSeedPolicy?: { minRatio?: number | null; minSeedTimeSeconds?: number | null };
  /** loads a DecisionPolicy for a slot's quality profile (M18); absent → single-representation only */
  loadPolicyForProfile?: (qualityProfileId: string, db?: Db) => Promise<DecisionPolicy>;
  /** The default quality profile's policy, for imports whose series names no slot profile. */
  loadDefaultPolicy?: (db?: Db) => Promise<DecisionPolicy>;
  /** Current Book policy authority: NULL follows the current default, explicit IDs never fall back. */
  loadCurrentBookPolicy?: (qualityProfileId: string | null) => Promise<DecisionPolicy>;
  /**
   * Music albums (`album:<id>`) through indexers and download clients. The server composes the
   * music library's wanted state and the journaled music import; absent, album acquisition refuses.
   */
  musicAlbum?: MusicAlbumAcquisitionPorts;
  /** durable, governed Books provider enrichment; scheduled only after a canonical import succeeds */
  enqueueBookEnrichment?: (input: {
    workIdentityId: string;
    title: string;
    year: number | null;
  }) => Promise<void>;
}

export interface PreparedAcquisitionOutput {
  outputPath: string;
  staged: boolean;
  archives: number;
  totalUncompressedBytes: number;
  cleanup: () => Promise<void>;
}

export interface CurrentDecisionContext {
  policy: DecisionPolicy;
  representationTag: string | null;
  representationSlotKey: string | null;
  binding: {
    ownerRef: string;
    profileId: string;
    assignedProfileId: string | null;
    slot: RepresentationSlot;
    roots?: EffectiveVideoRoots;
    seriesMonitor?: { monitored: boolean; revision: number };
    seriesNativeRevision?: number;
  } | null;
}

export interface AcquireResult {
  /** Explicit physical federation completeness; missing evidence remains unknown. */
  searchComplete?: boolean;
  pendingUntil?: string;
  deferredBy?: "indexer_budget";
  attemptId: string | null;
  snapshotId: string | null;
  grabbed: boolean;
  grabId: string | null;
  winnerTitle: string | null;
  reason: string | null;
  /**
   * A18 / P3-6 — the caller's pre-grab re-check (`beforeGrab`) refused: authority was suppressed or
   * the target changed mid-search. Not a failed search; durable delays keep their retry budget.
   */
  refusal?: "authorization";
}

export interface ImportResult {
  status: "imported" | "needs_review" | "failed" | "nothing_to_import";
  planId: string | null;
  importedFiles: string[];
  replacedFiles: string[];
  reason: string | null;
  /** The journal failed while the grab stayed active: the same import may be attempted again. */
  retryable?: true;
}

/**
 * The end-to-end acquisition chain (M08): resolve target → federated search → decision →
 * grab (deterministic identity + seed contract) → [poller detects completion] → import
 * (naming → journaled plan → inventory → domain mapping) → upgrade replacement via recycle bin.
 * Every stage appends to the activity trace under one correlation id (G02).
 */

/**
 * Slot-scoped release restrictions read the decision target's representation slot. Every decision
 * that knows its slot (the search decision and each pre-dispatch re-evaluation) states it, so a
 * slot rule can never apply at search but be skipped at dispatch, or the reverse.
 */
export function withDecisionSlot<T extends { target: DecisionTarget } | null>(
  resolved: T,
  slot: string | null | undefined
): T {
  if (!resolved || !slot || resolved.target.explanationContext) return resolved;
  return {
    ...resolved,
    target: {
      ...resolved.target,
      explanationContext: { representationId: null, representationSlotKey: slot },
    },
  };
}

export class AcquisitionOrchestrator {
  readonly #intentAdapters: AcquisitionIntentAdapters;
  readonly #videoMappingHandlers: ReturnType<typeof createVideoMappingRegistry>;
  readonly #itemHandlers: ReturnType<typeof createAcquisitionItemRegistry>;
  readonly #importHandlers: ReturnType<typeof createAcquisitionImportRegistry>;
  readonly #targetHandlers: ReturnType<typeof createAcquisitionTargetRegistry>;
  readonly #movies: MovieRepository;
  readonly #series: SeriesRepository;
  readonly #files: FileAssetRepository;
  readonly #decisions: DecisionEngine;
  readonly #seedContracts: SeedContractStore;
  readonly #repProfiles: RepresentationProfileRepository;
  readonly #movieReps: MovieRepresentationRepository;
  readonly #episodeReps: EpisodeRepresentationRepository;
  readonly #roots: RootFolderRepository;
  readonly #acquisitionBlocks: AcquisitionExclusionRepository;
  #naming: NamingEngine;

  constructor(private readonly deps: OrchestratorDeps) {
    this.#intentAdapters = new AcquisitionIntentAdapters(deps, (...args) => this.acquire(...args));
    this.#itemHandlers = createAcquisitionItemRegistry(deps, {
      acquire: (...args) => this.acquire(...args),
      acquireBook: (...args) => this.acquireBook(...args),
      bookDenied: () => this.#intentAdapters.bookDenied(),
    });
    this.#importHandlers = createAcquisitionImportRegistry(deps, {
      isSeedingSource: (grab) => this.#isSeedingSource(grab),
      markGrabFailed: (grab, reason) => this.#markGrabFailed(grab, reason),
      payloadFiles: (outputPath, sourceRoot) => collectContainedPayloadFiles(outputPath, sourceRoot),
    });
    this.#targetHandlers = createAcquisitionTargetRegistry(
      deps.db,
      () => this.#intentAdapters.currentAudio(),
      deps.musicAlbum
    );
    this.#movies = new MovieRepository(deps.db);
    this.#series = new SeriesRepository(deps.db);
    this.#files = new FileAssetRepository(deps.db);
    this.#decisions = new DecisionEngine(deps.db);
    this.#seedContracts = new SeedContractStore(deps.db);
    this.#repProfiles = new RepresentationProfileRepository(deps.db);
    this.#movieReps = new MovieRepresentationRepository(deps.db);
    this.#episodeReps = new EpisodeRepresentationRepository(deps.db);
    this.#roots = new RootFolderRepository(deps.db);
    this.#acquisitionBlocks = new AcquisitionExclusionRepository(deps.db);
    this.#naming = deps.namingEngine ?? new NamingEngine();
    this.#videoMappingHandlers = createVideoMappingRegistry(deps, {
      movies: this.#movies,
      series: this.#series,
      repProfiles: this.#repProfiles,
      roots: this.#roots,
      movieReps: this.#movieReps,
      episodeReps: this.#episodeReps,
      seedContracts: this.#seedContracts,
      naming: () => this.#naming,
      resolveMovieSlot: (...args) => this.#resolveMovieSlot(...args),
      episodeSlotKeyForTag: (...args) => this.#episodeSlotKeyForTag(...args),
      episodeSlotFiles: (...args) => this.#episodeSlotFiles(...args),
      appSetting: (key) => this.#appSetting(key),
    });
  }

  /** One execution-time fence for every path that can reach an external download client. */
  async #activeAcquisitionBlock(resourceRef: string, representationSlot?: string | null) {
    return this.#acquisitionBlocks.find({
      resourceRef,
      ...(representationSlot !== undefined ? { representationSlot } : {}),
    });
  }

  /** Canonical slot first, legacy tag only as compatibility evidence. An unclassified live grab
   * cannot prove that any requested representation is free, so it conservatively holds the item.
   */
  async #liveSlotGrabs(
    db: Db,
    resourceRef: string,
    slot: {
      representationSlotKey?: string | null;
      representationSlotId?: string | null;
    },
    tag?: string | null
  ) {
    let query = db
      .selectFrom("grabs")
      .select(["id", "release_title", "idempotency_key", "status"])
      .where("resource_ref", "=", resourceRef)
      .where("status", "in", [...ACTIVE_GRAB_STATES, "reconciliation_required"]);
    const names = [
      ...new Set(
        [slot.representationSlotKey, tag].filter((value): value is string => Boolean(value))
      ),
    ];
    if (slot.representationSlotId || names.length)
      query = query.where((eb) =>
        eb.or([
          ...(slot.representationSlotId
            ? [eb("representation_slot_id", "=", slot.representationSlotId)]
            : []),
          ...(names.length
            ? [eb(sql<string>`coalesce(representation_slot_key, representation_slot)`, "in", names)]
            : []),
          eb.and([
            eb("representation_slot_id", "is", null),
            eb("representation_slot_key", "is", null),
          ]),
        ])
      );
    return query.orderBy("grabbed_at").limit(3).execute();
  }

  async #recordAcquisitionBlock(
    block: Awaited<ReturnType<AcquisitionExclusionRepository["find"]>>,
    resourceRef: string,
    correlationId: string,
    representationSlot?: string | null
  ): Promise<void> {
    if (!block) return;
    await this.deps.events.append("acquisition.blocked", {
      correlationId,
      resourceRef,
      payload: {
        blockType: block.kind,
        blockId: block.id,
        scope: block.scopeType,
        title: block.title,
        reason: block.reason,
        detail: block.detail,
        representationSlot: representationSlot ?? block.representationSlot,
      },
    });
  }

  async captureAudiobookIntent(
    resourceRef: string,
    manual: boolean,
    authorize: (transaction: Db) => Promise<void>
  ) {
    return this.#intentAdapters.captureAudiobookIntent(resourceRef, manual, authorize);
  }

  async acquireAudiobook(
    resourceRef: string,
    options: {
      manual: boolean;
      authorize: (transaction: Db) => Promise<void>;
      trigger?: "interactive" | "campaign" | "rss" | "auto";
      correlationId?: string;
      persistDelay?: boolean;
      expectedDelayBinding?: AudiobookDelayBinding;
      /** The owning job's abort signal; the indexer search observes it. */
      signal?: AbortSignal;
    }
  ): Promise<AcquireResult> {
    return this.#intentAdapters.acquireAudiobook(resourceRef, options);
  }

  /** Shared policy-consuming Book path for configured/manual and automatic acquisition. */
  captureBookIntent(
    resourceRef: string,
    format: string,
    targetId?: string | null,
    manual = true
  ): Promise<BookIsbnIntentWitness | null> {
    return this.#intentAdapters.captureBookIntent(resourceRef, format, targetId, manual);
  }

  async acquireBook(
    resourceRef: string,
    format: string,
    targetId: string | null,
    manual: boolean,
    options: {
      trigger?: "interactive" | "campaign" | "rss" | "auto";
      correlationId?: string;
      signal?: AbortSignal;
      beforeGrab?: () => Promise<boolean>;
    } = {}
  ): Promise<AcquireResult> {
    return this.#intentAdapters.acquireBook(resourceRef, format, targetId, manual, options);
  }

  async acquireItem(
    resourceRef: string,
    defaultPolicy: DecisionPolicy,
    options: {
      trigger?: "interactive" | "campaign" | "rss" | "auto";
      correlationId?: string;
      representationSlot?: string | null;
      bookTargetId?: string | null;
      /** The owning job's abort signal; each slot's indexer search observes it. */
      signal?: AbortSignal;
      /** A delegated operator action must retain current authority through native dispatch. */
      beforeGrab?: () => Promise<boolean>;
      /** OP082 — one operator-approved extra quality for THIS search only (see acquire()). */
      qualityRelaxation?: QualityRelaxationOption | null;
    } = {}
  ): Promise<{ perSlot: { slot: string; result: AcquireResult }[] }> {
    const handler = this.#itemHandlers.forResource(resourceRef);
    if (!handler)
      return {
        perSlot: [
          {
            slot: "default",
            result: {
              attemptId: null,
              snapshotId: null,
              grabbed: false,
              grabId: null,
              winnerTitle: null,
              reason: "Unsupported domain acquisition",
            },
          },
        ],
      };
    return this.#itemHandlers.requirePort(
      handler,
      "acquireItem"
    )({ resourceRef, defaultPolicy, options });
  }

  /** Resolve a grab's representation tag back to the series' representation slot KEY (C3/H6). */
  /**
   * V4-C3 — the canonical episode-representation slot KEY this grab fills. Resolved from the grab's
   * DURABLE identity, NOT re-derived from the current profile's clientTag:
   *  - `representation_slot_id` → the realized episode_representations row's own slot_key (immutable);
   *  - else `representation_slot_key` → that canonical key verbatim (season packs);
   *  - else (legacy tag-only grab) → best-effort profile tag match, null on miss.
   * Throws RepresentationSlotUnresolvedError when a durable slot_id references a row that no longer
   * exists (fail closed — never guess a slot).
   */
  async #episodeSlotKeyForTag(
    seriesId: string,
    grab: Pick<
      GrabsTable,
      "id" | "representation_slot" | "representation_slot_id" | "representation_slot_key"
    >
  ): Promise<string | null> {
    if (grab.representation_slot_id) {
      const rep = await this.deps.db
        .selectFrom("episode_representations")
        .select("slot_key")
        .where("id", "=", grab.representation_slot_id)
        .executeTakeFirst();
      if (!rep) {
        throw new RepresentationSlotUnresolvedError(
          `grab ${grab.id} references episode representation ${grab.representation_slot_id} which no longer exists; refusing slot fallback`
        );
      }
      return rep.slot_key;
    }
    if (grab.representation_slot_key) return grab.representation_slot_key; // durable canonical key (season)
    // legacy tag-only grab
    const tag = grab.representation_slot;
    if (!tag) return null;
    const seriesRow = await this.deps.db
      .selectFrom("series")
      .select("representation_profile_id")
      .where("identity_id", "=", seriesId)
      .executeTakeFirst();
    const profile = await this.#repProfiles.resolveForItem(
      "series",
      seriesRow?.representation_profile_id ?? null
    );
    const slot = profile?.slots.find((s) => (s.clientTag ?? s.key) === tag || s.key === tag);
    return slot?.key ?? null;
  }

  /** The live file paths currently held by a given representation slot across the matched episodes. */
  async #episodeSlotFiles(episodeIds: string[], slotKey: string): Promise<string[]> {
    const paths: string[] = [];
    for (const epId of episodeIds) {
      const rep = await this.deps.db
        .selectFrom("episode_representations")
        .select("id")
        .where("episode_identity_id", "=", epId)
        .where("slot_key", "=", slotKey)
        .executeTakeFirst();
      if (rep) {
        const live = await this.#episodeReps.liveFiles(rep.id);
        paths.push(...live.map((f) => f.path));
      }
    }
    return paths;
  }

  /** Swaps the naming engine at runtime (imported naming templates — M14 migration center). */
  setNamingEngine(engine: NamingEngine): void {
    this.#naming = engine;
  }

  /** Preview the active library folder template without acquiring, writing, or reloading config. */
  previewLibraryFolder(input: {
    domain: "movie" | "series";
    title: string;
    year: number | null;
    tmdbId?: string | null;
    representation?: string | null;
  }): string | null {
    return this.#naming.previewLibraryFolder(input);
  }

  /**
   * V4-C3 — resolve a grab's DURABLE representation identity to the concrete realized slot for a movie
   * edition, WITHOUT re-consulting the (possibly-edited) representation profile:
   *  - `representation_slot_id` → the realized movie_representations row directly (its slot_key and
   *    root_folder_id were captured at dispatch, so placement is profile-independent);
   *  - else `representation_slot_key` → ensure/lookup by (edition, key).
   * If a representation-scoped grab's slot cannot be resolved to a realized row, this THROWS
   * RepresentationSlotUnresolvedError — import fails closed instead of falling back to edition-level
   * placement (which could recycle the OTHER representation's file). Legacy tag-only grabs (no durable
   * columns, predating the realized-rep model) keep the old best-effort tag→profile resolution and
   * return null (legacy edition-level fallback) when unresolvable.
   */
  async #resolveMovieSlot(
    movieId: string,
    editionId: string,
    grab: Pick<
      GrabsTable,
      "id" | "representation_slot" | "representation_slot_id" | "representation_slot_key"
    >
  ): Promise<{
    representationId: string;
    rootPath: string;
    currentFiles: string[];
    label: string;
    merged: boolean;
  } | null> {
    const resolve = (db: Db) => this.#resolveMovieSlotBinding(movieId, editionId, grab, db);
    // Lazy key realization reads configuration and inserts under the same fence as profile edits.
    // Return only the identity/root binding; inventory/placement reads run after releasing the writer.
    const binding =
      grab.representation_slot_key && !grab.representation_slot_id
        ? await withRepresentationWrite(this.deps.db, resolve)
        : await resolve(this.deps.db);
    return binding
      ? this.#buildMovieSlotResolution(
          binding.representationId,
          binding.rootFolderId,
          binding.label,
          binding.primaryRootFolderId
        )
      : null;
  }

  async #resolveMovieSlotBinding(
    movieId: string,
    editionId: string,
    grab: Pick<
      GrabsTable,
      "id" | "representation_slot" | "representation_slot_id" | "representation_slot_key"
    >,
    db: Db
  ): Promise<{
    representationId: string;
    rootFolderId: string | null;
    label: string;
    primaryRootFolderId: string | null;
  } | null> {
    const profiles = new RepresentationProfileRepository(db);
    const representations = new MovieRepresentationRepository(db);
    const movieRow = await db
      .selectFrom("movies")
      .select("representation_profile_id")
      .where("identity_id", "=", movieId)
      .executeTakeFirst();
    const profile = await profiles.resolveForItem(
      "movie",
      movieRow?.representation_profile_id ?? null
    );
    const overrides = await readVideoRootOverrides(db, { domain: "movie", id: movieId });
    const effective = async (slotKey: string) => {
      if (!profile)
        throw new RepresentationSlotUnresolvedError("Movie root override profile is unavailable");
      return resolveVideoRoots(
        db,
        { domain: "movie", id: movieId },
        profile,
        slotKey,
        (await this.#appSetting("representation.placement", db)) === "merged" ? "merged" : "split"
      );
    };

    // Legacy tag-only grab (no durable identity): keep old behavior — resolve by profile tag, null on miss.
    if (!grab.representation_slot_id && !grab.representation_slot_key) {
      const tag = grab.representation_slot;
      if (!tag && !overrides.length) return null;
      const slot = tag
        ? profile?.slots.find((s) => (s.clientTag ?? s.key) === tag)
        : profile?.slots.length === 1
          ? profile.slots[0]
          : undefined;
      if (!slot || !profile) {
        if (overrides.length)
          throw new RepresentationSlotUnresolvedError(
            "Legacy movie grab has no unambiguous overridden slot"
          );
        return null;
      }
      const roots = await effective(slot.key);
      const representationId = await representations.ensureSlot({
        editionId,
        slotKey: slot.key,
        qualityProfileId: slot.qualityProfileId,
        rootFolderId: roots.configuredRootFolderId,
      });
      return {
        representationId,
        rootFolderId: roots.configuredRootFolderId,
        label: slot.label || slot.key,
        primaryRootFolderId: roots.placementRootFolderId,
      };
    }

    // Durable path: resolve the realized rep row itself. Its slot_key/root_folder_id are immutable.
    let rep: { id: string; slot_key: string; root_folder_id: string | null } | undefined;
    if (grab.representation_slot_id) {
      rep = await db
        .selectFrom("movie_representations")
        .select(["id", "slot_key", "root_folder_id"])
        .where("id", "=", grab.representation_slot_id)
        .executeTakeFirst();
    } else if (grab.representation_slot_key) {
      rep = await db
        .selectFrom("movie_representations")
        .select(["id", "slot_key", "root_folder_id"])
        .where("edition_id", "=", editionId)
        .where("slot_key", "=", grab.representation_slot_key)
        .executeTakeFirst();
      if (!rep) {
        const slot = profile?.slots.find((entry) => entry.key === grab.representation_slot_key);
        if (
          !movieRow ||
          !profile ||
          profile.domain !== "movie" ||
          !slot ||
          (movieRow.representation_profile_id !== null &&
            profile.id !== movieRow.representation_profile_id)
        )
          throw new RepresentationSlotUnresolvedError(
            "Movie representation configuration is unavailable"
          );
        const roots = await effective(slot.key);
        const repId = await representations.ensureSlot({
          editionId,
          slotKey: slot.key,
          qualityProfileId: slot.qualityProfileId,
          rootFolderId: roots.configuredRootFolderId,
        });
        rep = await db
          .selectFrom("movie_representations")
          .select(["id", "slot_key", "root_folder_id"])
          .where("id", "=", repId)
          .executeTakeFirst();
      }
    }
    if (!rep) {
      throw new RepresentationSlotUnresolvedError(
        `grab ${grab.id} references representation slot ${grab.representation_slot_id ?? grab.representation_slot_key} which no longer exists; refusing edition-level fallback`
      );
    }
    // label is cosmetic: current profile's label for this slot_key when it still exists, else the key.
    const label = profile?.slots.find((s) => s.key === rep.slot_key)?.label || rep.slot_key;
    const roots = profile?.slots.some((slot) => slot.key === rep!.slot_key)
      ? await effective(rep.slot_key)
      : null;
    if (overrides.length && (!roots || roots.configuredRootFolderId !== rep.root_folder_id))
      throw new RepresentationSlotUnresolvedError(
        "Movie root override differs from its realized representation"
      );
    return {
      representationId: rep.id,
      rootFolderId: rep.root_folder_id,
      label,
      primaryRootFolderId: roots?.placementRootFolderId ?? profile?.slots[0]?.rootFolderId ?? null,
    };
  }

  /** Shared placement/currentFiles computation for a resolved movie representation row. */
  async #buildMovieSlotResolution(
    representationId: string,
    slotRootFolderId: string | null,
    label: string,
    primaryRootFolderId: string | null
  ): Promise<{
    representationId: string;
    rootPath: string;
    currentFiles: string[];
    label: string;
    merged: boolean;
  }> {
    // Placement policy (M19): "split" = each representation in its own root (default); "merged" = all
    // representations share ONE folder distinguished by the representation label so Plex/Jellyfin/Emby
    // group them as versions of one item. The split root comes from the realized row (durable); the
    // merged root is a best-effort grouping hint off the current profile's primary slot.
    const merged = (await this.#appSetting("representation.placement")) === "merged";
    let rootPath = this.deps.libraryRoots.movie;
    const rootFolderId = merged ? primaryRootFolderId : slotRootFolderId;
    if (rootFolderId) {
      const root = await this.#roots.get(rootFolderId);
      if (!root || root.domain !== "movie")
        throw new RepresentationSlotUnresolvedError("Movie representation root is unavailable");
      rootPath = root.path;
    }
    const currentFiles = await this.deps.db
      .selectFrom("movie_representation_files")
      .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
      .select("file_assets.path")
      .where("movie_representation_files.representation_id", "=", representationId)
      .where("file_assets.missing_since", "is", null)
      .execute();
    return {
      representationId,
      rootPath,
      currentFiles: currentFiles.map((f) => f.path),
      label,
      merged,
    };
  }

  /** Reads an app_settings value (null when unset). */
  async #appSetting(key: string, db: Db = this.deps.db): Promise<string | null> {
    const row = await db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", key)
      .executeTakeFirst();
    return row?.value ?? null;
  }

  /** Current server-owned manual/preview context; never realize slots or mutate library state here. */
  async resolveCurrentDecisionContext(
    resourceRef: string,
    fallbackPolicy: DecisionPolicy,
    selection: { representationTag?: string | null; representationSlotKey?: string | null } = {},
    db: Db = this.deps.db
  ): Promise<CurrentDecisionContext> {
    const legacy = {
      policy: fallbackPolicy,
      representationTag: selection.representationTag ?? null,
      representationSlotKey: selection.representationSlotKey ?? null,
      binding: null,
    };
    const [kind, id] = resourceRef.split(":");
    if (kind === "comic-issue" || kind === "comic-volume") {
      const current = await readComicArchivePolicy(db, resourceRef);
      if (!current.profileId) {
        const baseline = { ...fallbackPolicy };
        delete baseline.comicPolicy;
        return { ...legacy, policy: baseline };
      }
      if (!this.deps.loadPolicyForProfile)
        throw new Error("Native Comics policy loader is unavailable");
      const base = current.profileId
        ? await this.deps.loadPolicyForProfile!(current.profileId, db)
        : fallbackPolicy;
      return { ...legacy, policy: { ...base, comicPolicy: current.policy } };
    }
    if (kind !== "movie" && kind !== "episode" && kind !== "season") return legacy;
    const domain = kind === "movie" ? "movie" : "series";
    const seriesId =
      kind === "episode"
        ? (
            await db
              .selectFrom("episodes")
              .select("series_identity_id")
              .where("identity_id", "=", id!)
              .executeTakeFirst()
          )?.series_identity_id
        : id;
    const item =
      kind === "movie"
        ? await db
            .selectFrom("movies")
            .select("representation_profile_id")
            .where("identity_id", "=", id!)
            .executeTakeFirst()
        : seriesId
          ? await db
              .selectFrom("series")
              .select("representation_profile_id")
              .where("identity_id", "=", seriesId)
              .executeTakeFirst()
          : undefined;
    if (!item) return legacy; // resolveTarget supplies the normal missing-target result.
    const profile =
      item.representation_profile_id !== null
        ? await new RepresentationProfileRepository(db).get(item.representation_profile_id)
        : await new RepresentationProfileRepository(db).defaultFor(domain);
    if (
      (item.representation_profile_id !== null && !profile) ||
      (profile && profile.domain !== domain)
    )
      throw new RepresentationSlotUnresolvedError(
        "Assigned representation profile is missing or belongs to another domain"
      );
    const key = selection.representationSlotKey ?? null;
    const tag = selection.representationTag ?? null;
    if (!profile) {
      if (key || tag)
        throw new RepresentationSlotUnresolvedError("Selected representation no longer exists");
      return legacy;
    }
    const slots = profile.slots.filter(
      (slot) =>
        (key === null || slot.key === key) &&
        (tag === null || slot.key === tag || (slot.clientTag ?? slot.key) === tag)
    );
    if (slots.length !== 1)
      throw new RepresentationSlotUnresolvedError(
        "Select exactly one current representation before searching or acquiring"
      );
    let slot = slots[0]!;
    const roots = await resolveVideoRoots(
      db,
      { domain, id: kind === "movie" ? id! : seriesId! },
      profile,
      slot.key,
      (
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "representation.placement")
          .executeTakeFirst()
      )?.value === "merged"
        ? "merged"
        : "split"
    );
    slot = { ...slot, rootFolderId: roots.configuredRootFolderId };
    const aliases = new Set([slot.key, slot.clientTag ?? slot.key]);
    if (
      profile.slots.some(
        (other) =>
          other !== slots[0] &&
          (aliases.has(other.key) || aliases.has(other.clientTag ?? other.key))
      )
    )
      throw new RepresentationSlotUnresolvedError("Representation routing aliases are ambiguous");
    if (slot.qualityProfileId && !this.deps.loadPolicyForProfile)
      throw new RepresentationSlotUnresolvedError(
        "Assigned representation quality policy cannot be loaded"
      );
    const policy = slot.qualityProfileId
      ? await this.deps.loadPolicyForProfile!(slot.qualityProfileId, db)
      : fallbackPolicy;
    // Preserve legacy unscoped import only for the implicit default slot.
    const nativeRevision =
      kind === "movie"
        ? undefined
        : (
            await db
              .selectFrom("series_native_monitor_revisions")
              .select("revision")
              .where("series_identity_id", "=", seriesId!)
              .executeTakeFirst()
          )?.revision;
    const scoped =
      slot.key !== "default" ||
      key !== null ||
      tag !== null ||
      roots.overrideRevision > 0 ||
      roots.primaryOverrideRevision > 0;
    const seriesMonitor =
      kind === "movie"
        ? undefined
        : await db
            .selectFrom("series_slot_monitor_intents")
            .select(["monitored", "revision"])
            .where("series_identity_id", "=", seriesId!)
            .where("slot_key", "=", slot.key)
            .executeTakeFirst();
    return {
      policy,
      representationTag: scoped ? (slot.clientTag ?? slot.key) : null,
      representationSlotKey: scoped ? slot.key : null,
      binding: {
        ownerRef: kind === "movie" ? resourceRef : `series:${seriesId}`,
        ...(nativeRevision !== undefined ? { seriesNativeRevision: nativeRevision } : {}),
        ...(seriesMonitor
          ? {
              seriesMonitor: {
                monitored: seriesMonitor.monitored === 1,
                revision: seriesMonitor.revision,
              },
            }
          : {}),
        profileId: profile.id,
        assignedProfileId: item.representation_profile_id,
        slot,
        ...(roots.overrideRevision > 0 || roots.primaryOverrideRevision > 0 ? { roots } : {}),
      },
    };
  }

  /** Accepted manual acquisition only: pin the same root/quality as automatic acquisition. */
  async realizeCurrentDecisionSlot(
    resourceRef: string,
    context: CurrentDecisionContext,
    requireMonitored = false
  ): Promise<{ representationSlotId: string | null; representationSlotKey: string | null } | null> {
    return this.#currentDecisionSlot(resourceRef, context, true, requireMonitored);
  }

  /** Recheck configuration and persisted placement without materializing a new row. */
  async validateCurrentDecisionSlot(
    resourceRef: string,
    context: CurrentDecisionContext,
    expectedSlotId?: string | null,
    requireMonitored = false
  ): Promise<void> {
    const durable = await this.#currentDecisionSlot(resourceRef, context, false, requireMonitored);
    if (expectedSlotId !== undefined && durable?.representationSlotId !== expectedSlotId)
      throw new RepresentationSlotUnresolvedError(
        "Selected representation identity changed before dispatch"
      );
  }

  async #currentDecisionSlot(
    resourceRef: string,
    context: CurrentDecisionContext,
    realize: boolean,
    requireMonitored: boolean
  ): Promise<{ representationSlotId: string | null; representationSlotKey: string | null } | null> {
    const [kind, id] = resourceRef.split(":");
    if (
      context.binding &&
      kind !== "movie" &&
      context.binding.assignedProfileId === null &&
      context.representationSlotKey === null
    ) {
      const ownerId = context.binding.ownerRef.slice("series:".length);
      const currentNative = (
        await this.deps.db
          .selectFrom("series_native_monitor_revisions")
          .select("revision")
          .where("series_identity_id", "=", ownerId)
          .executeTakeFirst()
      )?.revision;
      if ((currentNative ?? 0) !== (context.binding.seriesNativeRevision ?? 0))
        throw new RepresentationSlotUnresolvedError(
          "Representation configuration changed; search again"
        );
    }
    if (
      !context.binding ||
      (context.binding.assignedProfileId === null && context.representationSlotKey === null)
    )
      return { representationSlotId: null, representationSlotKey: context.representationSlotKey };
    if (
      realize &&
      !(await this.deps.acquisitionCapability(
        "download.add",
        resourceRef,
        context.representationTag
      ))
    )
      return null;
    // Configuration writes and assignment use this same config -> item lock order.
    // No transaction spans client, indexer or capability calls.
    return withRepresentationWrite(this.deps.db, async (trx) => {
      const seriesId =
        kind === "episode"
          ? (
              await trx
                .selectFrom("episodes")
                .select("series_identity_id")
                .where("identity_id", "=", id!)
                .executeTakeFirst()
            )?.series_identity_id
          : id;
      // SQLite takes its writer lock; PostgreSQL locks the assigned item's row. No external work in this transaction.
      const locked = await trx
        .updateTable(kind === "movie" ? "movies" : "series")
        .set({ representation_profile_id: context.binding!.assignedProfileId })
        .where("identity_id", "=", seriesId!)
        .where(
          "representation_profile_id",
          context.binding!.assignedProfileId === null ? "is" : "=",
          context.binding!.assignedProfileId
        )
        .executeTakeFirst();
      if (Number(locked.numUpdatedRows ?? 0n) !== 1)
        throw new RepresentationSlotUnresolvedError(
          "Representation assignment changed; search again"
        );
      if (isPostgresDb(trx))
        await trx
          .selectFrom("representation_profiles")
          .select("id")
          .where("id", "=", context.binding!.profileId)
          .forUpdate()
          .execute();
      const current = await this.resolveCurrentDecisionContext(
        resourceRef,
        context.policy,
        context,
        trx
      );
      if (JSON.stringify(current.binding) !== JSON.stringify(context.binding))
        throw new RepresentationSlotUnresolvedError(
          "Representation configuration changed; search again"
        );
      const slot = current.binding!.slot;
      if (requireMonitored && kind !== "movie") {
        const owner = await trx
          .selectFrom("series")
          .select("monitored")
          .where("identity_id", "=", seriesId!)
          .executeTakeFirst();
        const seasonNumber =
          kind === "episode"
            ? await trx
                .selectFrom("episodes")
                .select(["season_number", "monitored"])
                .where("identity_id", "=", id!)
                .executeTakeFirst()
            : undefined;
        const globalSeason = await trx
          .selectFrom("seasons")
          .select("monitored")
          .where("series_identity_id", "=", seriesId!)
          .where(
            "season_number",
            "=",
            seasonNumber?.season_number ?? Number(resourceRef.split(":")[2])
          )
          .executeTakeFirst();
        if (
          owner?.monitored !== 1 ||
          seasonNumber?.monitored === 0 ||
          globalSeason?.monitored === 0
        )
          throw new RepresentationSlotUnresolvedError(
            "Selected Series season or episode is not monitored"
          );
      }
      if (slot.rootFolderId) {
        const root = await new RootFolderRepository(trx).get(slot.rootFolderId);
        if (!root || root.domain !== (kind === "movie" ? "movie" : "series"))
          throw new RepresentationSlotUnresolvedError(
            "Selected representation root is unavailable"
          );
      }
      // A legacy file can already satisfy the selected slot. Do not dispatch any scoped
      // acquisition until the current episode, season or edition inventory is classified.
      if (kind !== "movie") {
        let legacy = trx
          .selectFrom("episodes")
          .innerJoin(
            "episode_file_mappings",
            "episode_file_mappings.episode_identity_id",
            "episodes.identity_id"
          )
          .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
          .select("file_assets.id")
          .where("file_assets.missing_since", "is", null)
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom("episode_representation_files")
                  .innerJoin(
                    "episode_representations",
                    "episode_representations.id",
                    "episode_representation_files.representation_id"
                  )
                  .select("episode_representation_files.file_asset_id")
                  .whereRef("episode_representation_files.file_asset_id", "=", "file_assets.id")
                  .whereRef(
                    "episode_representations.episode_identity_id",
                    "=",
                    "episodes.identity_id"
                  )
              )
            )
          );
        legacy =
          kind === "season"
            ? legacy
                .where("episodes.series_identity_id", "=", id!)
                .where("episodes.season_number", "=", Number(resourceRef.split(":")[2]))
            : legacy.where("episodes.identity_id", "=", id!);
        if (await legacy.limit(1).executeTakeFirst())
          throw new RepresentationSlotUnresolvedError(
            "Existing legacy files lack representation mappings; review them before acquisition"
          );
      }
      if (kind === "season") {
        const rows = await trx
          .selectFrom("episode_representations")
          .innerJoin(
            "episodes",
            "episodes.identity_id",
            "episode_representations.episode_identity_id"
          )
          .select([
            "episode_representations.root_folder_id",
            "episode_representations.quality_profile_id",
            "episode_representations.episode_identity_id",
            "episode_representations.monitored",
          ])
          .where("episodes.series_identity_id", "=", id!)
          .where("episodes.season_number", "=", Number(resourceRef.split(":")[2]))
          .where("episode_representations.slot_key", "=", slot.key)
          .execute();
        if (
          rows.some(
            (row) =>
              row.root_folder_id !== slot.rootFolderId ||
              row.quality_profile_id !== slot.qualityProfileId
          )
        )
          throw new RepresentationSlotUnresolvedError(
            "Existing representation differs from its current setup; review it before acquiring"
          );
        if (requireMonitored) {
          const episodes = await trx
            .selectFrom("episodes")
            .select("identity_id")
            .where("series_identity_id", "=", id!)
            .where("season_number", "=", Number(resourceRef.split(":")[2]))
            .where("monitored", "=", 1)
            .execute();
          const monitoredIds = new Set(episodes.map((episode) => episode.identity_id));
          const selectedRows = rows.filter((row) => monitoredIds.has(row.episode_identity_id));
          const seasonWishes = await readEpisodeSlotMonitoring(trx, [...monitoredIds]);
          const seasonGates = await readEpisodeSlotSeasonGates(trx, [...monitoredIds]);
          if (
            !monitoredIds.size ||
            selectedRows.some((row) => row.monitored !== 1) ||
            [...monitoredIds].some((episodeId) => {
              if (!seriesSlotFallback(seasonGates, episodeId, slot.key, true)) return true;
              const explicit = selectedRows.find((row) => row.episode_identity_id === episodeId);
              return explicit
                ? explicit.monitored !== 1
                : !seriesSlotFallback(seasonWishes, episodeId, slot.key, slot.required);
            })
          )
            throw new RepresentationSlotUnresolvedError(
              "Selected season representation is not monitored"
            );
        }
        // A season pack has many realized rows; preserve all existing identities and bindings.
        return { representationSlotId: null, representationSlotKey: slot.key };
      }
      let representationSlotId: string;
      let row;
      if (kind === "movie") {
        const edition = await trx
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", id!)
          .orderBy("is_default", "desc")
          .orderBy("id")
          .executeTakeFirst();
        if (!edition) throw new RepresentationSlotUnresolvedError("Movie edition is missing");
        if (
          await trx
            .selectFrom("movie_edition_files")
            .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
            .select("file_assets.id")
            .where("movie_edition_files.edition_id", "=", edition.id)
            .where("file_assets.missing_since", "is", null)
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("movie_representation_files")
                    .innerJoin(
                      "movie_representations",
                      "movie_representations.id",
                      "movie_representation_files.representation_id"
                    )
                    .select("movie_representation_files.file_asset_id")
                    .whereRef("movie_representation_files.file_asset_id", "=", "file_assets.id")
                    .where("movie_representations.edition_id", "=", edition.id)
                )
              )
            )
            .limit(1)
            .executeTakeFirst()
        )
          throw new RepresentationSlotUnresolvedError(
            "Existing legacy files lack representation mappings; review them before acquisition"
          );
        const existing = await trx
          .selectFrom("movie_representations")
          .select(["id", "monitored"])
          .where("edition_id", "=", edition.id)
          .where("slot_key", "=", slot.key)
          .executeTakeFirst();
        if (requireMonitored && (existing ? existing.monitored !== 1 : !slot.required))
          throw new RepresentationSlotUnresolvedError("Selected representation is not monitored");
        if (!realize && !existing)
          throw new RepresentationSlotUnresolvedError("Selected representation no longer exists");
        representationSlotId =
          existing?.id ??
          (await new MovieRepresentationRepository(trx).ensureSlot({
            editionId: edition.id,
            slotKey: slot.key,
            qualityProfileId: slot.qualityProfileId,
            rootFolderId: slot.rootFolderId,
          }));
        row = await trx
          .selectFrom("movie_representations")
          .select(["root_folder_id", "quality_profile_id"])
          .where("id", "=", representationSlotId)
          .executeTakeFirstOrThrow();
      } else {
        const existing = await trx
          .selectFrom("episode_representations")
          .select(["id", "monitored"])
          .where("episode_identity_id", "=", id!)
          .where("slot_key", "=", slot.key)
          .executeTakeFirst();
        const episodeWishes = await readEpisodeSlotMonitoring(trx, [id!]);
        const seasonGates = await readEpisodeSlotSeasonGates(trx, [id!]);
        if (requireMonitored && !seriesSlotFallback(seasonGates, id!, slot.key, true))
          throw new RepresentationSlotUnresolvedError(
            "Selected representation season is not monitored"
          );
        if (
          requireMonitored &&
          (existing
            ? existing.monitored !== 1
            : !seriesSlotFallback(episodeWishes, id!, slot.key, slot.required))
        )
          throw new RepresentationSlotUnresolvedError("Selected representation is not monitored");
        if (!realize && !existing)
          throw new RepresentationSlotUnresolvedError("Selected representation no longer exists");
        representationSlotId =
          existing?.id ??
          (await new EpisodeRepresentationRepository(trx).ensureSlot({
            episodeIdentityId: id!,
            slotKey: slot.key,
            qualityProfileId: slot.qualityProfileId,
            rootFolderId: slot.rootFolderId,
          }));
        row = await trx
          .selectFrom("episode_representations")
          .select(["root_folder_id", "quality_profile_id"])
          .where("id", "=", representationSlotId)
          .executeTakeFirstOrThrow();
      }
      if (
        row.root_folder_id !== slot.rootFolderId ||
        row.quality_profile_id !== slot.qualityProfileId
      )
        throw new RepresentationSlotUnresolvedError(
          "Existing representation differs from its current setup; review it before acquiring"
        );
      return { representationSlotId, representationSlotKey: slot.key };
    });
  }

  /**
   * Resolves a resource ref into search intent + decision target. When `representationTag` is
   * given (M18), the movie's currentQuality is computed from THAT representation's files only —
   * so a filled 2160p slot never makes the 1080p slot see a downgrade. Untagged = edition-wide.
   */
  async resolveTarget(
    resourceRef: string,
    representationTag?: string | null,
    policy?: DecisionPolicy
  ): Promise<{ intent: SearchIntent; target: DecisionTarget; matcher?: DomainMatcher } | null> {
    const registration = this.#targetHandlers.forResource(resourceRef);
    if (!registration) return null;
    return this.#targetHandlers.requirePort(
      registration,
      "resolve"
    )({ resourceRef, representationTag, policy });
  }

  /**
   * A15 — RSS series matching. The release year disambiguates same-titled shows exactly like
   * movies (an exact year match wins; without a year only a single candidate matches); an ambiguous
   * title fails closed. A multi-episode release maps to its first episode only when EVERY episode
   * it carries is a known, monitored episode of that one season of the same series — import then
   * maps the file to all of them (as manual import does); otherwise it is refused, never guessed.
   */
  async #rssSeriesEpisode(
    candidates: readonly { identityId: string; year: number | null }[],
    year: number | null,
    seasons: readonly number[],
    episodes: readonly number[],
    absoluteEpisodes: readonly number[] = []
  ): Promise<{ episodeId: string } | { skip: string | null }> {
    if (candidates.length === 0) return { skip: null };
    const dated = candidates.filter((candidate) => year != null && candidate.year === year);
    const series =
      (dated.length === 1 ? dated[0] : undefined) ??
      (candidates.length === 1 && (year == null || candidates[0]!.year == null)
        ? candidates[0]
        : undefined);
    if (!series)
      return {
        skip:
          candidates.length > 1
            ? "ambiguous series title: several monitored series match and the release year does not pick one"
            : `release year ${year} does not match the series year ${candidates[0]!.year}`,
      };
    let order;
    try {
      order = await readSeriesEpisodeOrderNumbers(this.deps.db, series.identityId);
    } catch (error) {
      if (error instanceof EpisodeOrderNeedsReviewError) return { skip: error.message };
      throw error;
    }
    if (order.kind !== "aired") {
      if (
        (order.kind === "dvd" && seasons.length !== 1) ||
        (order.kind === "absolute" && !absoluteEpisodes.length)
      )
        return { skip: "release numbering does not match the selected provider episode order" };
      const wanted = [...new Set(order.kind === "absolute" ? absoluteEpisodes : episodes)].sort(
        (a, b) => a - b
      );
      const mapped = [...order.members].filter(([, member]) =>
        order.kind === "absolute"
          ? wanted.includes(member.absolute!)
          : member.season === seasons[0] && wanted.includes(member.episode)
      );
      if (!wanted.length || mapped.length !== wanted.length)
        return { skip: "provider episode order has no exact complete release mapping" };
      const rows = await this.deps.db
        .selectFrom("episodes")
        .select("identity_id")
        .where(
          "identity_id",
          "in",
          mapped.map(([id]) => id)
        )
        .where("monitored", "=", 1)
        .where(
          sql<boolean>`not exists (select 1 from seasons rs where rs.series_identity_id=episodes.series_identity_id and rs.season_number=episodes.season_number and rs.monitored=0)`
        )
        .execute();
      if (rows.length !== mapped.length)
        return { skip: "not every provider-mapped episode is monitored" };
      return { episodeId: mapped.sort(([, a], [, b]) => a.episode - b.episode)[0]![0] };
    }
    if (absoluteEpisodes.length && !seasons.length)
      return this.#rssAbsoluteEpisode(series.identityId, absoluteEpisodes);
    if (absoluteEpisodes.length || seasons.length !== 1)
      return { skip: "multi-season episode release refused: it cannot map to one season" };
    const wanted = [...new Set(episodes)].sort((a, b) => a - b);
    const rows = await this.deps.db
      .selectFrom("episodes")
      .select(["identity_id", "episode_number"])
      .where("series_identity_id", "=", series.identityId)
      .where("season_number", "=", seasons[0]!)
      .where("episode_number", "in", wanted)
      .where("monitored", "=", 1)
      .where(
        sql<boolean>`not exists (select 1 from seasons rs where rs.series_identity_id=episodes.series_identity_id and rs.season_number=episodes.season_number and rs.monitored=0)`
      )
      .execute();
    const byNumber = new Map(rows.map((row) => [row.episode_number, row.identity_id]));
    if (!byNumber.has(wanted[0]!)) return { skip: null };
    if (wanted.some((number) => !byNumber.has(number)))
      return {
        skip: "multi-episode release refused: not every episode it carries is a known monitored episode",
      };
    return { episodeId: byNumber.get(wanted[0]!)! };
  }

  /**
   * An absolute-numbered (anime) release on an aired-order series. Each number resolves through the
   * episode's absolute number or its scene absolute number to exactly one episode; a number that
   * names two episodes is ambiguous and refused. The release maps to its first episode only when
   * every episode it carries is known, monitored and in one season, as for SxxEyy releases.
   */
  async #rssAbsoluteEpisode(
    seriesId: string,
    absoluteEpisodes: readonly number[]
  ): Promise<{ episodeId: string } | { skip: string | null }> {
    const wanted = [...new Set(absoluteEpisodes)].sort((a, b) => a - b);
    const [provider, scene] = await Promise.all([
      this.deps.db
        .selectFrom("episodes")
        .select(["identity_id", "absolute_number"])
        .where("series_identity_id", "=", seriesId)
        .where("absolute_number", "in", wanted)
        .execute(),
      this.deps.db
        .selectFrom("scene_mappings")
        .select(["episode_identity_id as identity_id", "scene_absolute as absolute_number"])
        .where("series_identity_id", "=", seriesId)
        .where("scene_absolute", "in", wanted)
        .execute(),
    ]);
    const byNumber = new Map<number, Set<string>>();
    for (const row of [...provider, ...scene]) {
      const owners = byNumber.get(row.absolute_number!) ?? new Set<string>();
      owners.add(row.identity_id);
      byNumber.set(row.absolute_number!, owners);
    }
    if (wanted.some((number) => (byNumber.get(number)?.size ?? 0) > 1))
      return { skip: "ambiguous absolute episode number: it names more than one episode of the series" };
    const ids = wanted.map((number) => [...(byNumber.get(number) ?? [])][0]);
    const monitored = ids.some((id) => id !== undefined)
      ? await this.deps.db
          .selectFrom("episodes")
          .select(["identity_id", "season_number"])
          .where("identity_id", "in", ids.filter((id): id is string => id !== undefined))
          .where("monitored", "=", 1)
          .where(
            sql<boolean>`not exists (select 1 from seasons rs where rs.series_identity_id=episodes.series_identity_id and rs.season_number=episodes.season_number and rs.monitored=0)`
          )
          .execute()
      : [];
    const seasonOf = new Map(monitored.map((row) => [row.identity_id, row.season_number]));
    if (ids[0] === undefined || !seasonOf.has(ids[0])) return { skip: null };
    if (ids.some((id) => id === undefined || !seasonOf.has(id)))
      return {
        skip: "multi-episode release refused: not every episode it carries is a known monitored episode",
      };
    if (new Set(ids.map((id) => seasonOf.get(id!))).size !== 1)
      return { skip: "multi-season episode release refused: it cannot map to one season" };
    return { episodeId: ids[0] };
  }

  /**
   * RSS sync (M07/M08 obligation): pull the latest releases from RSS/Torznab indexers, match
   * them against MONITORED missing/upgradable library items by parsed title, and run every
   * match through the normal decide→grab pipeline (same snapshots, same seed contracts).
   * Matching is parser-based (normalized title + year / SxxEyy); already-grabbed titles skip.
   */
  async rssSyncOnce(
    policy: DecisionPolicy,
    options: {
      correlationId?: string;
      limitPerIndexer?: number;
      feedCatchup?: boolean;
      /** The owning job's abort signal (A9): feed fetches stop and no further release is handled. */
      signal?: AbortSignal;
    } = {}
  ): Promise<{
    checked: number;
    matched: number;
    grabbed: number;
    skipped: { title: string; reason: string }[];
  }> {
    const correlationId = options.correlationId ?? randomUUID();
    const normalize = (s: string): string =>
      s
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
        .trim();

    // monitored movie index: normTitle → identity (year disambiguates when present)
    const movieRows = await this.deps.db
      .selectFrom("movies")
      .selectAll()
      .where("monitored", "=", 1)
      .execute();
    const movieIndex = new Map<string, { identityId: string; year: number | null }[]>();
    // Minimum availability: an RSS release never matches a movie that is not yet available
    // (`legacy_status` movies, pre-0131, stay ungated as before — owner decision 2026-10-28).
    const movieAvailability = await loadMovieAvailability(
      this.deps.db,
      movieRows.map((m) => m.identity_id)
    );
    const upgradeBudgetPolicy = parseVideoUpgradeBudgetPolicy(
      (await this.#appSetting(VIDEO_UPGRADE_BUDGET_KEY)) ?? undefined
    );
    const upgradeBudgetRequired =
      !upgradeBudgetPolicy.valid || upgradeBudgetPolicy.weeklyLimitBytes !== null;
    for (const m of movieRows) {
      if (movieAvailability.get(m.identity_id)?.automaticSearch !== true) continue;
      const key = normalize(m.title);
      if (!key) continue;
      const list = movieIndex.get(key) ?? [];
      list.push({ identityId: m.identity_id, year: m.year });
      movieIndex.set(key, list);
    }
    const seriesRows = await this.deps.db
      .selectFrom("series")
      .selectAll()
      .where("monitored", "=", 1)
      .execute();
    // Same-titled shows (remakes, regional versions) share a normalized title: keep every
    // candidate with its year so the release year disambiguates exactly like movies (A15).
    const seriesIndex = new Map<string, { identityId: string; year: number | null }[]>();
    for (const s of seriesRows) {
      const key = normalize(s.title);
      if (!key) continue;
      const list = seriesIndex.get(key) ?? [];
      list.push({ identityId: s.identity_id, year: s.year });
      seriesIndex.set(key, list);
    }

    // ST045: RSS only matches films and episodes, so a feed switched off for both is never read;
    // a feed switched off for one of them still serves the other (checked per release below).
    const indexers = (
      await this.deps.db
        .selectFrom("indexers")
        .selectAll()
        .where("enabled", "=", 1)
        .where("protocol", "in", ["rss", "torznab", "newznab"])
        .execute()
    ).filter((row) => indexerServesDomain(row, "movie") || indexerServesDomain(row, "series"));

    const report = {
      checked: 0,
      matched: 0,
      grabbed: 0,
      skipped: [] as { title: string; reason: string }[],
    };
    const seenTitles = new Set<string>();

    for (const row of indexers) {
      options.signal?.throwIfAborted();
      let releases: RawRelease[] = [];
      const queryBudget = await new IndexerAdmission(this.deps.db).reserve("search", row.id);
      if (!queryBudget.admitted || !queryBudget.reservationId) {
        report.skipped.push({
          title: `indexer:${row.name}`,
          reason: queryBudget.retryAt
            ? `indexer budget pacing until ${queryBudget.retryAt}`
            : "indexer budget requires review",
        });
        continue;
      }
      const queryStarted = Date.now();
      try {
        const client = this.deps.planner.clientFor(row);
        // no query text = latest feed
        releases = await client.search({ mode: "search" }, options.signal);
      } catch {
        await new Observatory(this.deps.db)
          .completeReservation(row.id, queryBudget.reservationId, "search", {
            ok: false,
            durationMs: Date.now() - queryStarted,
          })
          .catch(() => undefined);
        options.signal?.throwIfAborted();
        continue; // indexer down: the Observatory tracks health; RSS just moves on
      }
      // Local completion telemetry is not the provider request. A failed write retains the
      // conservative reservation but must not discard usable RSS releases or invent a failure.
      await new Observatory(this.deps.db)
        .completeReservation(row.id, queryBudget.reservationId, "search", {
          ok: true,
          durationMs: Date.now() - queryStarted,
          resultCount: releases.length,
        })
        .catch(() => undefined);
      // M32 durable feed catch-up (opt-in): a per-indexer cursor + seen-ledger makes ingestion
      // restart-safe/gap-aware and dedupes across runs, so only genuinely NEW items are processed.
      if (options.feedCatchup) {
        const cr = await new FeedCatchup(this.deps.db).process(`indexer:${row.id}`, releases, {
          maxItems: options.limitPerIndexer ?? 100,
          deferAcknowledgement: true,
        });
        releases = cr.processed;
        if (cr.gapDetected)
          report.skipped.push({
            title: `indexer:${row.id}`,
            reason: "feed gap detected — older items rolled off before catch-up",
          });
      }
      for (const release of releases.slice(0, options.limitPerIndexer ?? 100)) {
        // Unacknowledged feed items are re-offered next run, so stopping here loses nothing.
        options.signal?.throwIfAborted();
        const handled = await (async () => {
          report.checked++;
          if (seenTitles.has(release.title)) return;
          seenTitles.add(release.title);

          const parsed = parseRelease(release.title);
          const normTitle = normalize(parsed.title);
          let resourceRef: string | null = null;

          if (
            (parsed.episodes.length > 0 && parsed.seasons.length > 0) ||
            parsed.absoluteEpisodes.length > 0
          ) {
            if (!indexerServesDomain(row, "series")) {
              seenTitles.delete(release.title); // another feed that is on for series may still offer it
              report.skipped.push({ title: release.title, reason: "indexer is off for series" });
              return;
            }
            // A series year sits in the title before SxxEyy ("Show.2005.S01E01"); a year token
            // after the episode marker is an air/encode year and never identifies the show.
            const titled = /^(.*\S)\s((?:19|20)\d{2})$/.exec(normTitle);
            let candidates = seriesIndex.get(normTitle) ?? [];
            let seriesYear: number | null = null;
            if (candidates.length === 0 && titled) {
              candidates = seriesIndex.get(titled[1]!) ?? [];
              seriesYear = Number(titled[2]);
            }
            const match = await this.#rssSeriesEpisode(
              candidates,
              seriesYear,
              parsed.seasons,
              parsed.episodes,
              parsed.absoluteEpisodes
            );
            if ("skip" in match) {
              if (match.skip) report.skipped.push({ title: release.title, reason: match.skip });
              return;
            }
            resourceRef = `episode:${match.episodeId}`;
          } else if (
            parsed.episodes.length === 0 &&
            // a season pack or a dated episode shares its title with a film often enough
            parsed.seasons.length === 0 &&
            !parsed.isFullSeason &&
            !parsed.isCompleteSeries &&
            !parsed.airDate &&
            movieIndex.has(normTitle)
          ) {
            if (!indexerServesDomain(row, "movie")) {
              seenTitles.delete(release.title);
              report.skipped.push({ title: release.title, reason: "indexer is off for films" });
              return;
            }
            const candidates = movieIndex.get(normTitle)!;
            const matches = parsed.year == null
              ? candidates
              : candidates.filter((c) => c.year === parsed.year);
            if (matches.length > 1) {
              report.skipped.push({
                title: release.title,
                reason: "ambiguous movie title: several monitored movies match and the release year does not pick one",
              });
              return;
            }
            const hit = matches[0];
            if (hit) resourceRef = `movie:${hit.identityId}`;
          }
          if (!resourceRef) return;

          // Resolve the representation and its policy before evaluating existing-file quality.
          const repSlot = await this.#rssRepresentationSlot(
            resourceRef,
            parsed.quality.resolution,
            policy
          );
          if (repSlot.status === "unresolved_multirep") {
            await this.deps.events.append("rss.representation_unresolved", {
              correlationId,
              resourceRef,
              payload: { title: release.title, reason: repSlot.reason },
            });
            report.skipped.push({
              title: release.title,
              reason: `representation unresolved: ${repSlot.reason}`,
            });
            return false;
          }
          const effectivePolicy =
            repSlot.status === "resolved"
              ? repSlot.context.policy
              : resourceRef.startsWith("comic-")
                ? (await this.resolveCurrentDecisionContext(resourceRef, policy)).policy
                : policy;
          const heldUntil = await this.#postProcessingHold(resourceRef);
          if (heldUntil) {
            const slot = repSlot;
            await new AcquisitionDelays(this.deps.db).defer(
              {
                resourceRef,
                ...(slot.status === "resolved"
                  ? {
                      representationSlotId: slot.slotId,
                      representationSlotKey: slot.slotKey,
                      representationTag: slot.tag,
                    }
                  : {}),
              },
              effectivePolicy,
              heldUntil,
              correlationId,
              "post-processing hold"
            );
            report.skipped.push({ title: release.title, reason: "post-processing hold" });
            return;
          }
          report.matched++;

          let resolved;
          try {
            resolved = await this.resolveTarget(
              resourceRef,
              repSlot.status === "resolved" ? repSlot.tag : null,
              effectivePolicy
            );
          } catch (error) {
            if (error instanceof EpisodeOrderNeedsReviewError) {
              report.skipped.push({ title: release.title, reason: error.message });
              return;
            }
            throw error;
          }
          if (!resolved) return;
          const group: ReleaseGroup = {
            key: release.infohash ?? `${normalize(release.title)}:${release.sizeBytes ?? 0}`,
            title: release.title,
            sizeBytes: release.sizeBytes,
            infohash: release.infohash,
            bestSeeders: release.seeders,
            sources: [release],
          };
          // A release the owner blocklisted for this item is not a candidate, also for an item
          // without a representation slot (the dispatch re-check only exists for slotted items).
          if ((await this.#excludeBlocklisted([group], resourceRef)).length === 0) return;
          const live = await this.#liveSlotGrabs(
            this.deps.db,
            resourceRef,
            repSlot.status === "resolved"
              ? { representationSlotId: repSlot.slotId, representationSlotKey: repSlot.slotKey }
              : {},
            repSlot.status === "resolved" ? repSlot.tag : null
          );
          if (live.length) {
            report.skipped.push({
              title: release.title,
              reason: live.every((grab) => grab.release_title === release.title)
                ? "already grabbed"
                : "already downloading this item and representation",
            });
            return;
          }
          const decision = await this.#decisions.decide([group], resolved.target, effectivePolicy, {
            correlationId,
          });
          if (!decision.winner) {
            const pendingUntil = decision.candidates
              .map((c) => c.pendingUntil)
              .filter((v): v is string => Boolean(v))
              .sort()[0];
            if (pendingUntil) {
              const slot = repSlot;
              await new AcquisitionDelays(this.deps.db).defer(
                {
                  resourceRef,
                  ...(slot.status === "resolved"
                    ? {
                        representationSlotId: slot.slotId,
                        representationSlotKey: slot.slotKey,
                        representationTag: slot.tag,
                      }
                    : {}),
                },
                effectivePolicy,
                pendingUntil,
                correlationId
              );
            }
            const reason = decision.candidates[0]?.rejections[0] ?? "rejected";
            report.skipped.push({ title: release.title, reason });
            return;
          }
          // V4-C3 (Phase P) — establish the DESIRED representation this release fulfills against the
          // canonical target (quality-eligibility, not release-resolution key). A multi-representation
          // item that cannot be routed to exactly one monitored slot FAILS CLOSED: we skip rather than
          // create a non-slotted grab, which would import at edition level and recycle the sibling
          // representation's file. Single-representation items keep the legacy non-slotted path.
          let durable: {
            representationSlotId: string | null;
            representationSlotKey: string | null;
          };
          try {
            const realized =
              repSlot.status === "resolved"
                ? await this.realizeCurrentDecisionSlot(resourceRef, repSlot.context, true)
                : { representationSlotId: null, representationSlotKey: null };
            if (!realized) {
              report.skipped.push({
                title: release.title,
                reason: "acquisition capability denied",
              });
              return false;
            }
            durable = realized;
          } catch (error) {
            if (!(error instanceof RepresentationSlotUnresolvedError)) throw error;
            report.skipped.push({
              title: release.title,
              reason: `representation unresolved: ${error.message}`,
            });
            return false;
          }
          let videoUpgradeWitness: VideoUpgradeAdmission | null = null;
          let budgetRetryAt: string | null = null;
          const grabId = await this.grab(
            decision.winner,
            [group],
            resourceRef,
            [row],
            correlationId,
            repSlot.status === "resolved" ? repSlot.tag : null,
            {
              ...durable,
              automaticMovieAvailability: true,
              ...(options.signal ? { dispatchSignal: options.signal } : {}),
              onUpgradeBudgetDenied: (hold) => {
                report.skipped.push({
                  title: release.title,
                  reason: `upgrade budget: ${hold.reason}`,
                });
              },
              onBudgetDeferred: (at) => {
                budgetRetryAt = at;
              },
              readVideoUpgradeWitness: () => videoUpgradeWitness,
              ...(resourceRef.startsWith("comic-")
                ? {
                    beforeDispatch: async () => {
                      try {
                        const current = await this.resolveCurrentDecisionContext(
                          resourceRef,
                          policy
                        );
                        const target = await this.resolveTarget(resourceRef, null, current.policy);
                        if (!target) return false;
                        const fresh = await this.#decisions.evaluateCurrent(
                          await this.#excludeBlocklisted([group], resourceRef),
                          target.target,
                          current.policy,
                          target.matcher
                        );
                        const selected = fresh.candidates.find(
                          (item) => item.groupKey === decision.winner!.groupKey
                        );
                        return Boolean(
                          selected?.accepted && !selected.pending && !selected.rejections.length
                        );
                      } catch {
                        return false;
                      }
                    },
                  }
                : {}),
              ...(repSlot.status === "resolved"
                ? {
                    beforeDispatch: async () => {
                      videoUpgradeWitness = await captureVideoUpgradeAdmission(
                        this.deps.db,
                        resolved.target,
                        effectivePolicy,
                        decision.winner!,
                        durable.representationSlotKey,
                        durable.representationSlotId
                      );
                      try {
                        const current = await this.resolveCurrentDecisionContext(
                          resourceRef,
                          policy,
                          repSlot.context
                        );
                        if (
                          JSON.stringify(current.binding) !==
                          JSON.stringify(repSlot.context.binding)
                        )
                          return false;
                        const selectedSlot = await this.#rssRepresentationSlot(
                          resourceRef,
                          parsed.quality.resolution,
                          policy
                        );
                        if (
                          selectedSlot.status !== "resolved" ||
                          JSON.stringify(selectedSlot.context.binding) !==
                            JSON.stringify(current.binding) ||
                          selectedSlot.tag !== repSlot.tag
                        )
                          return false;
                        await this.validateCurrentDecisionSlot(
                          resourceRef,
                          current,
                          durable.representationSlotId,
                          true
                        );
                        const target = withDecisionSlot(
                          await this.resolveTarget(
                            resourceRef,
                            current.representationTag,
                            current.policy
                          ),
                          current.representationSlotKey
                        );
                        if (!target) return false;
                        const fresh = await this.#decisions.evaluateCurrent(
                          await this.#excludeBlocklisted([group], resourceRef),
                          target.target,
                          current.policy,
                          target.matcher
                        );
                        const selected = fresh.candidates.find(
                          (item) => item.groupKey === decision.winner!.groupKey
                        );
                        const allowed = Boolean(
                          selected?.accepted &&
                          !selected.pending &&
                          selected.rejections.length === 0
                        );
                        videoUpgradeWitness = matchingVideoUpgradeAdmission(
                          videoUpgradeWitness,
                          target.target,
                          current.policy,
                          selected
                        );
                        return allowed;
                      } catch {
                        return false;
                      }
                    },
                  }
                : upgradeBudgetRequired
                  ? {
                      beforeDispatch: async () => {
                        const target = await this.resolveTarget(resourceRef, null, effectivePolicy);
                        if (!target) return false;
                        const fresh = await this.#decisions.evaluateCurrent(
                          await this.#excludeBlocklisted([group], resourceRef),
                          target.target,
                          effectivePolicy,
                          target.matcher
                        );
                        const selected = fresh.candidates.find(
                          (item) => item.groupKey === decision.winner!.groupKey
                        );
                        if (!selected?.accepted || selected.pending || selected.rejections.length)
                          return false;
                        videoUpgradeWitness = await captureVideoUpgradeAdmission(
                          this.deps.db,
                          target.target,
                          effectivePolicy,
                          selected,
                          durable.representationSlotKey,
                          durable.representationSlotId
                        );
                        return true;
                      },
                    }
                  : {}),
            }
          );
          if (!grabId && budgetRetryAt) {
            await new AcquisitionDelays(this.deps.db).defer(
              {
                resourceRef,
                ...durable,
                ...(repSlot.status === "resolved" ? { representationTag: repSlot.tag } : {}),
              },
              effectivePolicy,
              budgetRetryAt,
              correlationId,
              "indexer budget pacing"
            );
            report.skipped.push({
              title: release.title,
              reason: `indexer budget pacing until ${budgetRetryAt}`,
            });
          }
          if (grabId) {
            report.grabbed++;
            await this.deps.events.append("rss.grabbed", {
              correlationId,
              resourceRef,
              payload: {
                title: release.title,
                indexer: row.name,
                grabId,
                representation: repSlot.status === "resolved" ? repSlot.tag : null,
              },
            });
          }
        })();
        if (options.feedCatchup && handled !== false)
          await new FeedCatchup(this.deps.db).acknowledge(`indexer:${row.id}`, release);
      }
    }
    if (report.matched > 0 || report.grabbed > 0) {
      await this.deps.events.append("rss.synced", {
        correlationId,
        payload: { checked: report.checked, matched: report.matched, grabbed: report.grabbed },
      });
    }
    return report;
  }

  /**
   * V4-C3 (Phase P) — resolve the representation an RSS/push release fulfills against the DESIRED
   * monitored representation of the canonical target, WITHOUT deriving the target slot from the release
   * resolution/key name. A monitored slot is eligible for a release when the slot's QUALITY POLICY
   * accepts the release's resolution (custom-key-safe); only for a slot with NO quality profile do we
   * fall back to the built-in resolution-named-key convention (`2160p`/`1080p`). The grab then carries
   * the slot's DURABLE identity (id + canonical key), so the slot name/clientTag can change freely.
   *
   * Outcomes:
   *  - `single`   → the item has no multi-representation profile; a non-slotted (legacy) grab is safe.
   *  - `resolved` → exactly one monitored slot is eligible; carry its durable id + canonical key.
   *  - `unresolved_multirep` → the item IS multi-representation but the release cannot be routed to
   *    exactly one monitored slot (unknown resolution, no eligible slot, or ambiguous). The caller
   *    FAILS CLOSED (skips the grab): a multi-representation item must NEVER get a non-slotted grab,
   *    which would import at edition level and recycle the sibling representation's file.
   */
  async #rssRepresentationSlot(
    resourceRef: string,
    resolution: number | null,
    fallbackPolicy: DecisionPolicy
  ): Promise<
    | { status: "single"; qualityProfileId?: string | null }
    | {
        status: "resolved";
        tag: string;
        slotId: string | null;
        slotKey: string;
        qualityProfileId: string | null;
        context: CurrentDecisionContext;
      }
    | { status: "unresolved_multirep"; reason: string }
  > {
    const [kind, id] = resourceRef.split(":");
    if (kind !== "movie" && kind !== "episode") return { status: "single" };

    // Resolve the profile's non-default slots and (for eligibility) whether each is monitored.
    const domain = kind === "movie" ? "movie" : "series";
    const profileId =
      kind === "movie"
        ? ((
            await this.deps.db
              .selectFrom("movies")
              .select(["representation_profile_id"])
              .where("identity_id", "=", id!)
              .executeTakeFirst()
          )?.representation_profile_id ?? null)
        : await (async () => {
            const ep = await this.deps.db
              .selectFrom("episodes")
              .select(["series_identity_id"])
              .where("identity_id", "=", id!)
              .executeTakeFirst();
            if (!ep) return null;
            return (
              (
                await this.deps.db
                  .selectFrom("series")
                  .select(["representation_profile_id"])
                  .where("identity_id", "=", ep.series_identity_id)
                  .executeTakeFirst()
              )?.representation_profile_id ?? null
            );
          })();
    const profile = await this.#repProfiles.resolveForItem(domain, profileId);
    const slots = (profile?.slots ?? []).filter((s) => s.key !== "default");
    const configuredDefault = profile?.slots.find((s) => s.key === "default");
    if (slots.length === 0 && !configuredDefault) {
      // Still validate a dangling explicit assignment; only genuinely unconfigured items are legacy.
      try {
        await this.resolveCurrentDecisionContext(resourceRef, fallbackPolicy);
      } catch (error) {
        if (!(error instanceof RepresentationSlotUnresolvedError)) throw error;
        return { status: "unresolved_multirep", reason: error.message };
      }
      return { status: "single" };
    }

    // From here the item IS multi-representation: resolve to exactly one monitored+eligible slot or FAIL CLOSED.
    if (slots.length > 0 && resolution == null)
      return { status: "unresolved_multirep", reason: "release resolution unknown" };

    const edition =
      kind === "movie"
        ? ((await this.#movies.get(id!))?.editions.find((e) => e.isDefault) ??
          (await this.#movies.get(id!))?.editions[0])
        : undefined;
    if (kind === "movie" && !edition)
      return { status: "unresolved_multirep", reason: "movie edition missing" };

    const eligible: RepresentationSlot[] = [];
    const seriesWishes =
      kind === "episode"
        ? await readEpisodeSlotMonitoring(this.deps.db, [id!])
        : new Map<string, Map<string, boolean>>();
    const seriesSeasonGates =
      kind === "episode"
        ? await readEpisodeSlotSeasonGates(this.deps.db, [id!])
        : new Map<string, Map<string, boolean>>();
    for (const slot of configuredDefault && slots.length === 0 ? [configuredDefault] : slots) {
      if (!seriesSlotFallback(seriesSeasonGates, id!, slot.key, true)) continue;
      const monitored =
        kind === "movie"
          ? (
              await this.deps.db
                .selectFrom("movie_representations")
                .select(["monitored"])
                .where("edition_id", "=", edition!.id)
                .where("slot_key", "=", slot.key)
                .executeTakeFirst()
            )?.monitored
          : (
              await this.deps.db
                .selectFrom("episode_representations")
                .select(["monitored"])
                .where("episode_identity_id", "=", id!)
                .where("slot_key", "=", slot.key)
                .executeTakeFirst()
            )?.monitored;
      const isMonitored =
        monitored != null
          ? monitored === 1
          : seriesSlotFallback(seriesWishes, id!, slot.key, slot.required);
      if (!isMonitored) continue;
      if (slots.length === 0 || (await this.#slotAcceptsResolution(slot, resolution!)))
        eligible.push(slot);
    }
    if (eligible.length !== 1) {
      return {
        status: "unresolved_multirep",
        reason:
          eligible.length === 0
            ? `no monitored slot accepts ${resolution}p`
            : `release ${resolution}p is ambiguous across ${eligible.length} monitored slots`,
      };
    }
    const slot = eligible[0]!;
    let context: CurrentDecisionContext;
    try {
      context = await this.resolveCurrentDecisionContext(resourceRef, fallbackPolicy, {
        representationSlotKey: slot.key,
      });
    } catch (error) {
      if (!(error instanceof RepresentationSlotUnresolvedError)) throw error;
      return { status: "unresolved_multirep", reason: error.message };
    }
    // Selection and hydration are separate reads. A concurrent profile edit must not combine
    // an old routing tag/eligibility with a newer validated context.
    const latestProfile = await this.#repProfiles.resolveForItem(
      domain,
      context.binding?.assignedProfileId ?? null
    );
    if (
      !context.binding ||
      context.binding.assignedProfileId !== profileId ||
      JSON.stringify(latestProfile) !== JSON.stringify(profile) ||
      JSON.stringify(context.binding.slot) !==
        JSON.stringify({
          ...slot,
          rootFolderId: context.binding.roots?.configuredRootFolderId ?? slot.rootFolderId,
        })
    )
      return {
        status: "unresolved_multirep",
        reason: "representation configuration changed; retry selection",
      };
    const existing =
      kind === "movie"
        ? await this.deps.db
            .selectFrom("movie_representations")
            .select("id")
            .where("edition_id", "=", edition!.id)
            .where("slot_key", "=", context.binding.slot.key)
            .executeTakeFirst()
        : await this.deps.db
            .selectFrom("episode_representations")
            .select("id")
            .where("episode_identity_id", "=", id!)
            .where("slot_key", "=", context.binding.slot.key)
            .executeTakeFirst();
    return {
      status: "resolved",
      tag: context.representationTag!,
      slotId: existing?.id ?? null, // Read-only selection preserves an existing identity for delays.
      slotKey: context.binding.slot.key,
      qualityProfileId: context.binding.slot.qualityProfileId,
      context,
    };
  }

  /**
   * V4-C3 (Phase P) — is a representation slot ELIGIBLE for a release of this resolution? Quality-driven
   * (never key-name-driven) when the slot has a quality profile: the release resolution must be one the
   * profile's allowed qualities target. For a slot WITHOUT a quality profile, fall back to the built-in
   * resolution-named-key convention (`${resolution}p`) so the shipped HD/UHD profile still routes.
   */
  async #slotAcceptsResolution(slot: RepresentationSlot, resolution: number): Promise<boolean> {
    if (slot.qualityProfileId && this.deps.loadPolicyForProfile) {
      const policy = await this.deps.loadPolicyForProfile(slot.qualityProfileId);
      const allowed = new Set(
        policy.allowedQualities
          .map((q) => Number(/(\d+)p$/i.exec(q)?.[1] ?? 0))
          .filter((n) => n > 0)
      );
      return allowed.has(resolution);
    }
    return slot.key === `${resolution}p`;
  }

  /** Drops blocklisted release groups: uncleared failed grabs and manual entries (blocklist.ts). */
  async #excludeBlocklisted(groups: ReleaseGroup[], resourceRef: string): Promise<ReleaseGroup[]> {
    return excludeBlocklisted(this.deps.db, groups, resourceRef);
  }

  /** Returns the active post-processing deadline for the target's current file(s), if any. */
  async #postProcessingHold(resourceRef: string): Promise<string | null> {
    const [kind, ...rest] = resourceRef.split(":");
    const now = new Date().toISOString();
    if (kind === "movie") {
      const row = await this.deps.db
        .selectFrom("movie_editions")
        .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
        .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
        .select("file_assets.post_processing_until")
        .where("movie_editions.movie_identity_id", "=", rest.join(":"))
        .where("file_assets.post_processing_until", ">", now)
        .executeTakeFirst();
      return row?.post_processing_until ?? null;
    }
    if (kind === "episode") {
      const row = await this.deps.db
        .selectFrom("episode_file_mappings")
        .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
        .select("file_assets.post_processing_until")
        .where("episode_file_mappings.episode_identity_id", "=", rest.join(":"))
        .where("file_assets.post_processing_until", ">", now)
        .executeTakeFirst();
      return row?.post_processing_until ?? null;
    }
    return null;
  }

  /** search → decide → grab. The Hunt Engine's searchOne callback and manual searches both land here. */
  async acquire(
    resourceRef: string,
    policy: DecisionPolicy,
    options: {
      trigger?: "interactive" | "campaign" | "rss" | "auto";
      correlationId?: string;
      /** representation slot tag (M18) — flows to the grab's category + representation_slot */
      representationTag?: string | null;
      /** V4-C3 — durable realized-representation UUID (movie/single-episode); persisted on the grab */
      representationSlotId?: string | null;
      /** V4-C3 — canonical slot KEY; persisted on the grab for durable, profile-independent import */
      representationSlotKey?: string | null;
      /** Resume already owns a durable intent; return its next deadline instead of rewriting it. */
      persistDelay?: boolean;
      bookTargetId?: string | null;
      beforeGrab?: () => Promise<boolean>;
      /** Scoped delay resume must realize and revalidate current setup at accepted dispatch. */
      validateCurrentSetup?: boolean;
      /** The owning job's abort signal (A9): the indexer search stops and no grab follows. */
      signal?: AbortSignal;
      /**
       * OP082 — one operator-approved extra (lower) quality for THIS search only. Applied to the
       * resolved slot policy and to the dispatch-time re-evaluation; never persisted into a delay
       * intent, so a deferred or later search always uses the unchanged profile.
       */
      qualityRelaxation?: QualityRelaxationOption | null;
    } = {}
  ): Promise<AcquireResult> {
    const correlationId = options.correlationId ?? randomUUID();
    // ST041: an operator-ended delay hold survives the slot policy re-resolution below
    const operatorHoldEnded = policy.delayHoldEndedByOperator === true;
    const admission = await this.#intentAdapters.admitAcquire(
      resourceRef,
      policy,
      options,
      correlationId
    );
    if (admission.denied) return admission.denied;
    const { bookIntent, audioIntent } = admission;
    options = admission.options;
    const upgradeBudgetPolicy = parseVideoUpgradeBudgetPolicy(
      (await this.#appSetting(VIDEO_UPGRADE_BUDGET_KEY)) ?? undefined
    );
    const upgradeBudgetRequired =
      /^(movie|episode|season|seasons|series):/.test(resourceRef) &&
      (!upgradeBudgetPolicy.valid || upgradeBudgetPolicy.weeklyLimitBytes !== null);
    if (
      (options.trigger ?? "auto") !== "interactive" &&
      resourceRef.startsWith("movie:") &&
      (await loadMovieAvailability(this.deps.db, [resourceRef.slice(6)])).get(resourceRef.slice(6))
        ?.automaticSearch !== true
    )
      return {
        attemptId: null,
        snapshotId: null,
        grabbed: false,
        grabId: null,
        winnerTitle: null,
        reason: "Movie minimum availability has not been reached.",
        refusal: "authorization",
      };
    let decisionContext: CurrentDecisionContext | null = null;
    if (options.validateCurrentSetup) {
      try {
        decisionContext = await this.resolveCurrentDecisionContext(resourceRef, policy, options);
        if (decisionContext.binding) {
          if (decisionContext.representationSlotKey === null)
            decisionContext = await this.resolveCurrentDecisionContext(
              resourceRef,
              decisionContext.policy,
              {
                representationSlotKey: decisionContext.binding.slot.key,
                representationTag:
                  decisionContext.binding.slot.clientTag ?? decisionContext.binding.slot.key,
              }
            );
          policy = decisionContext.policy;
          options = {
            ...options,
            representationSlotKey: decisionContext.representationSlotKey,
            representationTag: decisionContext.representationTag,
          };
        } else decisionContext = null; // Only genuinely unconfigured, unscoped items retain legacy behavior.
      } catch (error) {
        if (!(error instanceof RepresentationSlotUnresolvedError)) throw error;
        return {
          attemptId: null,
          snapshotId: null,
          grabbed: false,
          grabId: null,
          winnerTitle: null,
          reason: error.message,
        };
      }
    }
    const relaxation = options.qualityRelaxation ?? null;
    const relax = (current: DecisionPolicy): DecisionPolicy => {
      const relaxed = relaxation
        ? relaxPolicyForQuality(current, relaxation.extraQuality)
        : current;
      return operatorHoldEnded ? { ...relaxed, delayHoldEndedByOperator: true } : relaxed;
    };
    policy = relax(policy);
    const representationSlot = options.representationSlotKey ?? options.representationTag ?? null;
    const blocked = await this.#activeAcquisitionBlock(resourceRef, representationSlot);
    if (blocked) {
      await this.#recordAcquisitionBlock(blocked, resourceRef, correlationId, representationSlot);
      return {
        attemptId: null,
        snapshotId: null,
        grabbed: false,
        grabId: null,
        winnerTitle: null,
        reason: `acquisition blocked: ${blocked.reason}`,
      };
    }
    let resolved;
    try {
      resolved = withDecisionSlot(
        await this.resolveTarget(resourceRef, options.representationTag ?? null, policy),
        options.representationSlotKey ?? null
      );
    } catch (error) {
      if (error instanceof EpisodeOrderNeedsReviewError)
        return {
          attemptId: null,
          snapshotId: null,
          grabbed: false,
          grabId: null,
          winnerTitle: null,
          reason: error.message,
          refusal: "authorization",
        };
      throw error;
    }
    if (!resolved) {
      return {
        attemptId: null,
        snapshotId: null,
        grabbed: false,
        grabId: null,
        winnerTitle: null,
        reason: "unknown resource",
      };
    }

    const upgradeProtected = options.representationSlotKey
      ? await videoUpgradeDispatchProtected(
          this.deps.db,
          resourceRef,
          options.representationSlotKey
        )
      : options.representationTag
        ? await videoUpgradeTagProtected(this.deps.db, resourceRef, options.representationTag)
        : await videoUpgradeDispatchProtected(this.deps.db, resourceRef, null);
    if (upgradeProtected)
      return {
        attemptId: null,
        snapshotId: null,
        grabbed: false,
        grabId: null,
        winnerTitle: null,
        reason: "upgrade_protected",
      };

    // Post-processing race guard (M15): while an external processor (Tdarr) owns the current
    // file, upgrade searches are held — replacing a file mid-transcode corrupts both outputs.
    const hold = await this.#postProcessingHold(resourceRef);
    if (hold) {
      await this.deps.events.append("acquire.held", {
        correlationId,
        resourceRef,
        payload: { reason: "post-processing in progress", heldUntil: hold },
      });
      return {
        attemptId: null,
        snapshotId: null,
        grabbed: false,
        grabId: null,
        winnerTitle: null,
        reason: `post-processing in progress until ${hold}`,
      };
    }

    const indexers = await indexersForDomain(this.deps.db, resolved.intent.domain);
    const search = await this.deps.planner.search(resolved.intent, indexers, {
      trigger: options.trigger ?? "auto",
      resourceRef,
      representationSlot: options.representationSlotKey ?? null,
      correlationId,
      // automation must see live indexer state (new releases since the last search);
      // only interactive re-searches benefit from the short-lived cache
      fresh: (options.trigger ?? "auto") !== "interactive",
      ...(options.signal ? { signal: options.signal } : {}),
    });
    // A cancelled/timed-out job must not go on to decide and dispatch a grab.
    options.signal?.throwIfAborted();
    await this.deps.events.append("search.completed", {
      correlationId,
      resourceRef,
      payload: { attemptId: search.attemptId, groups: search.groups.length },
    });

    // Blocklist / no-loop: never re-select a release whose grab for THIS resource already failed
    // (corrupt/wrong/incomplete). The grabs table is the persisted result identity — Hunt then
    // picks the next candidate instead of re-acquiring the same bad result forever.
    let groups = await this.#excludeBlocklisted(search.groups, resourceRef);
    const automaticEpisode = resourceRef.startsWith("episode:") && (options.trigger ?? "auto") === "auto";
    if (automaticEpisode)
      groups = groups.filter((group) => !hasExecutableOrLinkExtension(group.title));
    const live = await this.#liveSlotGrabs(
      this.deps.db,
      resourceRef,
      options,
      options.representationTag
    );
    if (live.length) {
      // Preserve exact-release retries: final adoption still requires its original idempotency key.
      groups = live.some((grab) => grab.status === "reconciliation_required")
        ? []
        : groups.filter((group) => live.some((grab) => grab.release_title === group.title));
      if (!groups.length)
        return {
          attemptId: search.attemptId,
          snapshotId: null,
          grabbed: false,
          grabId: null,
          winnerTitle: null,
          reason: "already downloading this item and representation",
        };
    }

    if (options.beforeGrab && !(await options.beforeGrab())) {
      return {
        ...(typeof search.searchComplete === "boolean"
          ? { searchComplete: search.searchComplete }
          : {}),
        attemptId: search.attemptId,
        snapshotId: null,
        grabbed: false,
        grabId: null,
        winnerTitle: null,
        reason: "acquisition intent no longer authorized",
        refusal: "authorization",
      };
    }
    const decision = await this.#decisions.decide(groups, resolved.target, policy, {
      searchAttemptId: search.attemptId,
      correlationId,
      ...(resolved.matcher ? { matcher: resolved.matcher } : {}),
    });
    await this.deps.events.append("decision.made", {
      correlationId,
      resourceRef,
      payload: { snapshotId: decision.snapshotId, winner: decision.winner?.title ?? null },
    });

    if (!decision.winner) {
      const pendingUntil = [
        ...decision.candidates.map((c) => c.pendingUntil).filter((v): v is string => Boolean(v)),
        ...(search.budgetRetryAt ? [search.budgetRetryAt] : []),
      ].sort()[0];
      if (pendingUntil && options.persistDelay !== false && !relaxation) {
        try {
          await new AcquisitionDelays(this.deps.db).defer(
            { resourceRef, ...options },
            policy,
            pendingUntil,
            correlationId,
            search.budgetRetryAt ? "indexer budget pacing" : "delay window active",
            bookIntent,
            audioIntent
          );
        } catch (error) {
          if (error instanceof AudiobookIntentAdmissionError)
            return this.#intentAdapters.audioDenied();
          if (!(error instanceof BookIsbnIntentAdmissionError)) throw error;
          return this.#intentAdapters.bookDenied();
        }
      }
      return {
        ...(pendingUntil ? { pendingUntil } : {}),
        ...(search.budgetRetryAt ? { deferredBy: "indexer_budget" as const } : {}),
        ...(typeof search.searchComplete === "boolean"
          ? { searchComplete: search.searchComplete }
          : {}),
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
        grabbed: false,
        grabId: null,
        winnerTitle: null,
        reason:
          search.budgetBlocked && !pendingUntil
            ? "indexer budget requires review"
            : "no acceptable candidate",
      };
    }

    if (options.beforeGrab && !(await options.beforeGrab())) {
      return {
        ...(typeof search.searchComplete === "boolean"
          ? { searchComplete: search.searchComplete }
          : {}),
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
        grabbed: false,
        grabId: null,
        winnerTitle: null,
        reason: "delayed intent no longer authorized",
        refusal: "authorization",
      };
    }
    let durable = {
      representationSlotId: options.representationSlotId ?? null,
      representationSlotKey: options.representationSlotKey ?? null,
    };
    if (decisionContext) {
      try {
        const realized = await this.realizeCurrentDecisionSlot(resourceRef, decisionContext, true);
        if (
          !realized ||
          (options.representationSlotId &&
            realized.representationSlotId !== options.representationSlotId)
        )
          throw new RepresentationSlotUnresolvedError(
            "Delayed representation identity or authority changed"
          );
        durable = realized;
      } catch (error) {
        if (!(error instanceof RepresentationSlotUnresolvedError)) throw error;
        return {
          ...(typeof search.searchComplete === "boolean"
            ? { searchComplete: search.searchComplete }
            : {}),
          attemptId: search.attemptId,
          snapshotId: decision.snapshotId,
          grabbed: false,
          grabId: null,
          winnerTitle: decision.winner.title,
          reason: error.message,
        };
      }
    }
    let videoUpgradeWitness: VideoUpgradeAdmission | null = null;
    let budgetRetryAt: string | null = null;
    const upgradeBudgetHold: { value: UpgradeBudgetDecision | null } = { value: null };
    const tryCandidate = (candidate: CandidateEvaluation, onProviderFetchRejected: () => void) => this.grab(
      candidate,
      groups,
      resourceRef,
      indexers,
      correlationId,
      options.representationTag ?? null,
      {
        ...durable,
        onProviderFetchRejected,
        automaticMovieAvailability: (options.trigger ?? "auto") !== "interactive",
        ...(options.signal ? { dispatchSignal: options.signal } : {}),
        onUpgradeBudgetDenied: (hold) => {
          upgradeBudgetHold.value = hold;
        },
        onBudgetDeferred: (at) => {
          budgetRetryAt = at;
        },
        readVideoUpgradeWitness: () => videoUpgradeWitness,
        ...(bookIntent ? { bookIntent } : {}),
        ...(audioIntent ? { audiobookIntent: audioIntent } : {}),
        ...(decisionContext || options.beforeGrab || upgradeBudgetRequired
          ? {
              beforeDispatch: async () => {
                videoUpgradeWitness = await captureVideoUpgradeAdmission(
                  this.deps.db,
                  resolved.target,
                  policy,
                  candidate,
                  durable.representationSlotKey,
                  durable.representationSlotId
                );
                if (options.beforeGrab && !(await options.beforeGrab())) return false;
                if (!decisionContext) {
                  if (!upgradeBudgetRequired) return true;
                  const target = await this.resolveTarget(
                    resourceRef,
                    options.representationTag,
                    policy
                  );
                  if (!target) return false;
                  const fresh = await this.#decisions.evaluateCurrent(
                    await this.#excludeBlocklisted(groups, resourceRef),
                    target.target,
                    policy,
                    target.matcher
                  );
                  const selected = fresh.candidates.find(
                    (item) => item.groupKey === candidate.groupKey
                  );
                  if (!selected?.accepted || selected.pending || selected.rejections.length)
                    return false;
                  videoUpgradeWitness = await captureVideoUpgradeAdmission(
                    this.deps.db,
                    target.target,
                    policy,
                    selected,
                    durable.representationSlotKey,
                    durable.representationSlotId
                  );
                  return true;
                }
                try {
                  const current = await this.resolveCurrentDecisionContext(
                    resourceRef,
                    policy,
                    decisionContext
                  );
                  if (JSON.stringify(current.binding) !== JSON.stringify(decisionContext.binding))
                    return false;
                  await this.validateCurrentDecisionSlot(
                    resourceRef,
                    current,
                    durable.representationSlotId,
                    true
                  );
                  const currentPolicy = relax(current.policy);
                  const target = withDecisionSlot(
                    await this.resolveTarget(resourceRef, current.representationTag, currentPolicy),
                    current.representationSlotKey
                  );
                  if (!target) return false;
                  const fresh = await this.#decisions.evaluateCurrent(
                    await this.#excludeBlocklisted(groups, resourceRef),
                    target.target,
                    currentPolicy,
                    target.matcher
                  );
                  const selected = fresh.candidates.find(
                    (item) => item.groupKey === candidate.groupKey
                  );
                  const allowed = Boolean(
                    selected?.accepted && !selected.pending && selected.rejections.length === 0
                  );
                  videoUpgradeWitness = matchingVideoUpgradeAdmission(
                    videoUpgradeWitness,
                    target.target,
                    currentPolicy,
                    selected
                  );
                  return allowed;
                } catch {
                  return false;
                }
              },
            }
          : {}),
      }
    );
    const winner = decision.winner;
    const alternatives = automaticEpisode
      ? decision.candidates
          .filter((candidate) => candidate !== winner && candidate.accepted && !candidate.pending)
          .slice(0, 4)
      : [];
    let attempted = winner;
    let grabId: string | null = null;
    for (const candidate of [winner, ...alternatives]) {
      let providerRejected = false;
      attempted = candidate;
      grabId = await tryCandidate(candidate, () => {
        providerRejected = true;
      });
      if (grabId || !providerRejected || options.signal?.aborted) break;
    }
    if (!grabId && budgetRetryAt && options.persistDelay !== false && !relaxation) {
      try {
        await new AcquisitionDelays(this.deps.db).defer(
          { resourceRef, ...options },
          policy,
          budgetRetryAt,
          correlationId,
          "indexer budget pacing",
          bookIntent,
          audioIntent
        );
      } catch (error) {
        if (error instanceof AudiobookIntentAdmissionError)
          return this.#intentAdapters.audioDenied();
        if (error instanceof BookIsbnIntentAdmissionError) return this.#intentAdapters.bookDenied();
        throw error;
      }
    }
    return {
      ...(!grabId && budgetRetryAt
        ? { pendingUntil: budgetRetryAt, deferredBy: "indexer_budget" as const }
        : {}),
      ...(typeof search.searchComplete === "boolean"
        ? { searchComplete: search.searchComplete }
        : {}),
      attemptId: search.attemptId,
      snapshotId: decision.snapshotId,
      grabbed: grabId !== null,
      grabId,
      winnerTitle: attempted.title,
      reason: grabId
        ? null
        : upgradeBudgetHold.value
          ? `upgrade budget: ${upgradeBudgetHold.value.reason}`
          : budgetRetryAt
            ? "no acceptable candidate"
            : "grab failed",
      ...(!grabId && upgradeBudgetHold.value ? { refusal: "authorization" as const } : {}),
    };
  }

  /** Sends the winning candidate to a download client with deterministic identity + seed contract. */
  async grab(
    winner: CandidateEvaluation,
    groups: ReleaseGroup[],
    resourceRef: string,
    indexers: IndexersTable[],
    correlationId: string,
    /** representation slot tag (e.g. "2160p") — feeds the {representation} category token (M17/R2) */
    representationTag?: string | null,
    /** V4-C3 — durable slot identity persisted on the grab, resolved at import WITHOUT the profile */
    durableSlot: {
      representationSlotId?: string | null;
      representationSlotKey?: string | null;
      beforeDispatch?: () => Promise<boolean>;
      /** Evidence-only channel: never supplies the boolean authorization result. */
      readVideoUpgradeWitness?: () => VideoUpgradeAdmission | null;
      /** Server-owned automatic acquisition may persist a fresh re-search at this quota deadline. */
      onBudgetDeferred?: (retryAt: string) => void;
      /** Server-captured pre-selection authority; never supplied by a client payload. */
      bookIntent?: BookIsbnIntentWitness;
      audiobookIntent?: AudiobookIntentWitness;
      /** Server-owned automatic callers reprove the same policy at the external-effect boundary. */
      automaticMovieAvailability?: boolean;
      dispatchSignal?: AbortSignal;
      /** A typed pre-add provider refusal is the only result that allows another candidate. */
      onProviderFetchRejected?: () => void;
      onUpgradeBudgetDenied?: (hold: UpgradeBudgetDecision) => void;
      scopedFilmPilot?: ScopedFilmPilotDispatch;
    } = {}
  ): Promise<string | null> {
    const admission = this.#intentAdapters.admitGrab(resourceRef, representationTag, durableSlot);
    if (admission.denied) return null;
    const { bookIntent, audioIntent } = admission;
    const pilot = durableSlot.scopedFilmPilot;
    const videoSubject = /^(movie|episode|season|seasons|series):/.test(resourceRef);
    let episodeOrderRevision: string | null = null;
    let orderSeriesId: string | null = null;
    if (/^(episode|season):/.test(resourceRef)) {
      try {
        const resolved = await this.resolveTarget(resourceRef, representationTag);
        if (!resolved) return null;
        episodeOrderRevision = resolved.target.episodeOrderRevision ?? "aired-default";
        orderSeriesId = resourceRef.startsWith("season:")
          ? resourceRef.split(":")[1]!
          : ((
              await this.deps.db
                .selectFrom("episodes")
                .select("series_identity_id")
                .where("identity_id", "=", resourceRef.slice(8))
                .executeTakeFirst()
            )?.series_identity_id ?? null);
        if (!orderSeriesId) return null;
        if (
          resolved.target.episodeOrderMode === "absolute" &&
          !winner.parsed.absoluteEpisodes.includes(resolved.target.absoluteEpisode!)
        )
          return null;
        if (
          resolved.target.episodeOrderMode === "dvd" &&
          (!winner.parsed.seasons.includes(resolved.target.season!) ||
            (resolved.target.episode !== undefined &&
              !winner.parsed.episodes.includes(resolved.target.episode)))
        )
          return null;
      } catch (error) {
        if (error instanceof EpisodeOrderNeedsReviewError) return null;
        throw error;
      }
    }
    const episodeOrderCurrent = async (db: Db) => {
      if (!orderSeriesId) return true;
      try {
        return (
          ((await assertSeriesEpisodeOrderCurrent(db, orderSeriesId))?.revision ??
            "aired-default") === episodeOrderRevision
        );
      } catch (error) {
        if (error instanceof EpisodeOrderNeedsReviewError) return false;
        throw error;
      }
    };
    const proveUpgradeBudget = async (connection: Db): Promise<UpgradeBudgetProof> => {
      const [kind, id] = resourceRef.split(":");
      if (!id || (kind !== "movie" && kind !== "episode")) return { kind: "unknown" };
      const witness = durableSlot.readVideoUpgradeWitness?.() ?? null;
      const sourcePath = witness?.baseline[0]
        ? ((
            await connection
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", witness.baseline[0].id)
              .executeTakeFirst()
          )?.path ?? "budget-proof.mkv")
        : "budget-proof.mkv";
      const target = await this.readLocalVideoSlotTarget(connection, {
        domain: kind,
        identityId: id,
        slotKey: durableSlot.representationSlotKey ?? "default",
        sourcePath,
      });
      if (
        target.ok &&
        durableSlot.representationSlotId &&
        target.representationId !== durableSlot.representationSlotId
      )
        return { kind: "unknown" };
      if (!target.ok) {
        if (
          durableSlot.representationSlotId ||
          (durableSlot.representationSlotKey && durableSlot.representationSlotKey !== "default")
        )
          return { kind: "unknown" };
        const owner =
          kind === "movie"
            ? await connection
                .selectFrom("movies")
                .select("representation_profile_id")
                .where("identity_id", "=", id)
                .executeTakeFirst()
            : await connection
                .selectFrom("episodes as e")
                .innerJoin("series as s", "s.identity_id", "e.series_identity_id")
                .select("s.representation_profile_id")
                .where("e.identity_id", "=", id)
                .executeTakeFirst();
        if (
          !owner ||
          owner.representation_profile_id ||
          (await new RepresentationProfileRepository(connection).resolveForItem(
            kind === "movie" ? "movie" : "series",
            null
          ))
        )
          return { kind: "unknown" };
      }
      return proveVideoUpgradeBudget(connection, {
        resourceRef,
        representationId: durableSlot.representationSlotId ?? null,
        slotKey: durableSlot.representationSlotKey ?? null,
        candidate: winner,
        witness,
        rootPath: target.ok
          ? target.rootPath
          : durableSlot.representationSlotId
            ? null
            : kind === "movie"
              ? this.deps.libraryRoots.movie
              : this.deps.libraryRoots.series,
      });
    };
    const movieAvailable = async () =>
      !durableSlot.automaticMovieAvailability ||
      !resourceRef.startsWith("movie:") ||
      (await loadMovieAvailability(this.deps.db, [resourceRef.slice(6)])).get(resourceRef.slice(6))
        ?.automaticSearch === true;
    if (!(await movieAvailable())) return null;
    let audioSetupCurrent: (connection: Db) => Promise<boolean> = async () => true;
    const admitted = <T>(write: (db: Db) => Promise<T>): Promise<T> =>
      audioIntent
        ? withAudiobookIntentAdmission(this.deps.db, audioIntent, async (connection) => {
            if (!(await audioSetupCurrent(connection))) throw new AudiobookIntentAdmissionError();
            const result = await write(connection);
            if (!(await audioSetupCurrent(connection))) throw new AudiobookIntentAdmissionError();
            return result;
          })
        : bookIntent
          ? withBookIsbnIntentAdmission(this.deps.db, bookIntent, write)
          : write(this.deps.db);
    const bookStillCurrent = async () => {
      try {
        await admitted(async () => undefined);
        return true;
      } catch (error) {
        if (!(error instanceof BookIsbnIntentAdmissionError)) throw error;
        return false;
      }
    };
    const group = groups.find((g) => g.key === winner.groupKey);
    const source: RawRelease | undefined = group?.sources[0];
    if (!group || !source) return null;
    const audioCandidateCurrent = async () => {
      if (!audioIntent) return true;
      if (await this.#activeAcquisitionBlock(resourceRef, null)) return false;
      const evaluated = await this.#decisions.evaluateCurrent(
        await this.#excludeBlocklisted(groups, resourceRef),
        audioIntent.target,
        audioIntent.policy,
        audioIntent.matcher
      );
      const selected = evaluated.candidates.find(
        (candidate) => candidate.groupKey === winner.groupKey
      );
      return Boolean(selected?.accepted && !selected.pending && selected.rejections.length === 0);
    };
    if (audioIntent && !(await audioCandidateCurrent())) return null;

    // Persisted legacy feed JSON and stale/mixed groups must never select a client by fallback.
    if (
      winner.protocol === "unknown" ||
      group.sources.some((release) => release.protocol !== winner.protocol)
    ) {
      await this.deps.events.append("grab.failed", {
        correlationId,
        resourceRef,
        payload: { reason: "release protocol is unknown or inconsistent" },
      });
      return null;
    }

    // Direct callers such as RSS and Release Push can enter at grab(); keep the fence here as the
    // last line before routing, intent creation and any external client call.
    const representationSlot = durableSlot.representationSlotKey ?? representationTag ?? null;
    const blocked = await this.#activeAcquisitionBlock(resourceRef, representationSlot);
    if (blocked) {
      await this.#recordAcquisitionBlock(blocked, resourceRef, correlationId, representationSlot);
      return null;
    }
    if (!(await this.#intentAdapters.grabResourceStillWanted(resourceRef))) return null;

    const routed = await this.deps.clientRouter.route(winner.protocol);
    if (!routed) {
      await this.deps.events.append("grab.failed", {
        correlationId,
        resourceRef,
        payload: { reason: `no enabled ${winner.protocol} client` },
      });
      return null;
    }

    if (audioIntent) {
      const hash = (value: unknown) =>
        createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const originalIndexer = indexers.find((indexer) => indexer.id === source.indexerId);
      if (!originalIndexer) return null;
      const originalClients = await this.deps.db
        .selectFrom("download_clients")
        .selectAll()
        .where("enabled", "=", 1)
        .orderBy("id")
        .execute();
      // Configuration hashes stay in memory; credentials are never persisted or emitted in evidence.
      const indexerHash = hash(originalIndexer),
        clientsHash = hash(originalClients),
        routeHash = hash(routed.config);
      audioSetupCurrent = async (connection) => {
        const latest = await connection
          .selectFrom("indexers")
          .selectAll()
          .where("id", "=", originalIndexer.id)
          .executeTakeFirst();
        const clients = await connection
          .selectFrom("download_clients")
          .selectAll()
          .where("enabled", "=", 1)
          .orderBy("id")
          .execute();
        if (
          !latest ||
          latest.enabled !== 1 ||
          hash(latest) !== indexerHash ||
          hash(clients) !== clientsHash
        )
          return false;
        if (connection.isTransaction) return true;
        if (winner.protocol === "unknown") return false;
        const currentRoute = await this.deps.clientRouter.route(winner.protocol);
        return currentRoute?.adapter === routed.adapter && hash(currentRoute.config) === routeHash;
      };
      if (!(await audioSetupCurrent(this.deps.db))) return null;
    }

    // Capability minting belongs at the established durable dispatch boundary below. A pure
    // production preflight allows quota reservation before optional provider-file I/O without
    // moving that boundary or losing the original reviewable denied-intent history.
    if (videoSubject) {
      const policy = parseVideoUpgradeBudgetPolicy(
        (await this.#appSetting(VIDEO_UPGRADE_BUDGET_KEY)) ?? undefined
      );
      if (
        (!policy.valid || policy.weeklyLimitBytes !== null) &&
        !(await this.#liveSlotGrabs(this.deps.db, resourceRef, durableSlot, representationTag))
          .length
      ) {
        if (
          durableSlot.dispatchSignal?.aborted ||
          (durableSlot.beforeDispatch && !(await durableSlot.beforeDispatch()))
        )
          return null;
        const quote = await quoteVideoUpgradeBudget(
          this.deps.db,
          winner.sizeBytes,
          proveUpgradeBudget
        );
        if (!quote.admitted) {
          durableSlot.onUpgradeBudgetDenied?.(quote);
          await this.deps.events.append("grab.upgrade_budget_held", {
            correlationId,
            resourceRef,
            payload: { reason: quote.reason, retryAt: quote.retryAt },
          });
          return null;
        }
      }
    }
    const preflight = this.deps.acquisitionPreflight
      ? await this.deps.acquisitionPreflight(
          "download.add",
          resourceRef,
          representationTag,
          group.title
        )
      : null;
    let budget: Awaited<ReturnType<IndexerAdmission["reserve"]>> | null =
      preflight === true
        ? await new IndexerAdmission(this.deps.db).reserve("grab", source.indexerId)
        : null;
    const budgetIndexer = await this.deps.db
      .selectFrom("indexers")
      .select("grab_limit_per_day")
      .where("id", "=", source.indexerId)
      .executeTakeFirst();
    // Legacy hosts without a pure admission hook retain unlimited-quota behavior. A configured
    // quota cannot be bypassed by prefetch: defer URL handoff until final broker + reservation.
    let mayPrefetch =
      preflight === true
        ? budget?.admitted === true
        : preflight === null && budgetIndexer?.grab_limit_per_day === null;
    if (mayPrefetch && this.deps.acquisitionPreflight)
      mayPrefetch = await this.deps.acquisitionPreflight(
        "download.add",
        resourceRef,
        representationTag,
        group.title
      );
    // prefer fetching release-file bytes → infohash identity computable at add (M06 obligation)
    let fileContent: Uint8Array | undefined;
    let redirectedMagnet: string | undefined;
    let redirectedHash: string | null = null;
    let rejectedMagnet = false;
    // The indexer itself answered the prefetch with a refusal (HTTP error, empty redirect, empty
    // body). Handing the same URL to the client only repeats that request, so reject here.
    let rejectedFetch: string | null = null;
    // A direct release's URL is a page Mediarr's own downloader opens, never a release file.
    if (mayPrefetch && source.downloadUrl && this.deps.fetchReleaseFile && winner.protocol !== "direct") {
      const captureMagnet = !pilot && winner.protocol === "torrent";
      const fetched = await this.deps
        .fetchReleaseFile(source.downloadUrl, {
          indexerId: source.indexerId,
          ...(captureMagnet ? { captureMagnet: true as const } : {}),
        })
        .catch(() => undefined);
      if (fetched instanceof Uint8Array) {
        fileContent = fetched;
      } else if (fetched && "rejected" in fetched) {
        // the same release may also carry a magnet; only without one is the refusal final
        if (pilot || !source.magnetUrl) rejectedFetch = fetched.rejected;
      } else if (fetched) {
        const magnet = fetched.magnetUrl;
        if (captureMagnet && /^magnet:\?[^\s#]{1,8184}$/i.test(magnet) &&
          new URL(magnet).searchParams.getAll("xt").length === 1) {
          redirectedHash = infohashFromMagnet(magnet);
        }
        rejectedMagnet = !redirectedHash ||
          Boolean(group.infohash && group.infohash.toLowerCase() !== redirectedHash);
        if (!rejectedMagnet) redirectedMagnet = `magnet:${magnet.slice(7)}`;
      }
    }
    if (
      audioIntent &&
      (!(await audioSetupCurrent(this.deps.db)) || !(await audioCandidateCurrent()))
    )
      return null;
    // V4-A1 (Deluge-specific crash recovery) — compute the DETERMINISTIC infohash BEFORE the grab is
    // ever dispatched, from the fetched .torrent bytes or the magnet. Deluge derives the very same hash
    // on add(), so persisting it as the grab's external id means a crash DURING add() still leaves a row
    // the poller can reconcile by that id — ADOPT the torrent if the client accepted it, or fail only
    // once a complete client query proves it absent — instead of an unprovable-absence stall. Falls back
    // to the indexer-provided infohash (unchanged) when the bytes/magnet yield nothing.
    let knownInfohash = winner.protocol === "torrent"
      ? group.infohash ?? (redirectedMagnet ? redirectedHash : null)
      : null;
    if (!knownInfohash && winner.protocol === "torrent") {
      if (fileContent) knownInfohash = infohashFromTorrentFile(fileContent);
      if (!knownInfohash && source.magnetUrl) knownInfohash = infohashFromMagnet(source.magnetUrl);
    }
    if (pilot) {
      const intrinsicHash = fileContent ? infohashFromTorrentFile(fileContent) : null;
      if (winner.protocol !== "torrent" || routed.config.kind !== "deluge" || !intrinsicHash ||
          (knownInfohash && knownInfohash.toLowerCase() !== intrinsicHash.toLowerCase())) return null;
      knownInfohash = intrinsicHash.toLowerCase();
    }
    const domain = this.#intentAdapters.category(resourceRef);
    // ST055: the client's own category for this domain wins over its client-wide category.
    const domainCategoryRow = await this.deps.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", domainCategoryKey(routed.config.id))
      .executeTakeFirst();
    let storedDomainCategories: unknown = null;
    try {
      storedDomainCategories = domainCategoryRow ? JSON.parse(domainCategoryRow.value) : null;
    } catch {
      storedDomainCategories = null;
    }
    const { category } = effectiveCategory({
      acquisitionDomain: domain,
      representation: representationTag ?? null,
      domainCategories: parseDomainCategories(storedDomainCategories),
      clientCategory: routed.config.category,
    });

    // R4 — durable intent BEFORE the external client is ever touched. If the process dies between
    // "start the download" and "record the grab", there must still be a durable row so the download
    // can be reconciled (adopted or failed), never orphaned. The deterministic idempotency key +
    // partial unique index make a retry after a lost add() response a no-op instead of a duplicate.
    const idempotencyKey = grabIdempotencyKey(
      resourceRef,
      representationTag ?? null,
      knownInfohash ?? group.title
    );
    const grabId = randomUUID();
    let reusedAudioGrabId: string | undefined;
    let reusedGrabId: string | undefined;
    try {
      await admitted((connection) =>
        withGrabAdmissionLock(connection, async (db) => {
          if (!(await episodeOrderCurrent(db)))
            throw new EpisodeOrderNeedsReviewError(["episode-order-selection-changed"]);
          const occupied = await this.#liveSlotGrabs(
            db,
            resourceRef,
            durableSlot,
            representationTag
          );
          if (!audioIntent && occupied.length) {
            if (pilot) throw new LiveGrabSlotOccupiedError();
            const same =
              occupied.length === 1 &&
              occupied[0]!.status !== "reconciliation_required" &&
              occupied[0]!.idempotency_key === idempotencyKey
                ? occupied[0]
                : undefined;
            if (!same) throw new LiveGrabSlotOccupiedError();
            reusedGrabId = same.id;
            return;
          }
          if (audioIntent) {
            const active = await db
              .selectFrom("grabs")
              .select(["id", "idempotency_key", "status"])
              .where("resource_ref", "=", resourceRef)
              .where("status", "in", [...ACTIVE_GRAB_STATES, "reconciliation_required"])
              .limit(2)
              .execute();
            if (active.length) {
              if (active.some((grab) => grab.status === "reconciliation_required"))
                throw new AudiobookIntentAdmissionError();
              if (active.length !== 1 || active[0]!.idempotency_key !== idempotencyKey)
                throw new AudiobookIntentAdmissionError();
              const retained = await readAudiobookAcquisitionIntent(db, active[0]!.id);
              if (
                !retained ||
                serializeAudiobookAcquisitionPayload(retained.payload) !==
                  serializeAudiobookAcquisitionPayload(audioIntent.payload)
              )
                throw new AudiobookIntentAdmissionError();
              reusedAudioGrabId = active[0]!.id;
              return;
            }
          }
          if (pilot && !(await pilot.claim(db, { grabId, clientId: routed.config.id, infohash: knownInfohash! })))
            throw new LiveGrabSlotOccupiedError();
          await db
            .insertInto("grabs")
            .values({
              id: grabId,
              release_title: group.title,
              resource_ref: resourceRef,
              indexer_id: source.indexerId,
              download_client_id: routed.config.id,
              // known infohash (indexer-provided or deterministically pre-computed) lets the reconciler
              // match/adopt the download by id even if a crash struck mid-add() (V4-A1)
              external_client_job_id: knownInfohash,
              status: "pending", // intent — not yet confirmed at the client
              grabbed_at: nowIso(),
              completed_at: null,
              import_plan_id: null,
              correlation_id: correlationId,
              stall_strikes: null,
              last_progress: null,
              last_progress_at: null,
              failure_reason: null,
              output_path: null,
              representation_slot: representationTag ?? null,
              representation_slot_id: durableSlot.representationSlotId ?? null,
              representation_slot_key: durableSlot.representationSlotKey ?? null,
              episode_order_revision: episodeOrderRevision,
              idempotency_key: idempotencyKey,
              // SN098: the person behind this grab (manual search or a job they started), else null
              actor_user_id: currentActorId(),
            })
            .execute();
          if (audioIntent)
            await recordAudiobookAcquisitionIntent(
              db,
              grabId,
              audioIntent.payload,
              this.deps.audiobookImportMetadataCapability!
            );
        })
      );
    } catch (err) {
      if (err instanceof LiveGrabSlotOccupiedError) {
        await this.deps.events.append("grab.held", {
          correlationId,
          resourceRef,
          payload: {
            reason: "already downloading this item and representation",
            representationSlot,
          },
        });
        return null;
      }
      if (
        err instanceof BookIsbnIntentAdmissionError ||
        err instanceof AudiobookIntentAdmissionError ||
        err instanceof EpisodeOrderNeedsReviewError
      )
        return null;
      if (audioIntent && isUniqueViolation(err)) return null;
      if (isUniqueViolation(err)) {
        // An active grab for this exact release already exists (concurrent attempt or retry after a
        // lost response). Do NOT add again — adopt the existing intent. Idempotent by construction.
        let existing: { id: string } | undefined;
        try {
          existing = await admitted((db) =>
            db
              .selectFrom("grabs")
              .select("id")
              .where("idempotency_key", "=", idempotencyKey)
              .where("status", "in", ACTIVE_GRAB_STATES)
              .executeTakeFirst()
          );
        } catch (error) {
          if (!(error instanceof BookIsbnIntentAdmissionError)) throw error;
          return null;
        }
        await this.deps.events.append("grab.deduplicated", {
          correlationId,
          resourceRef,
          payload: { title: group.title, existingGrabId: existing?.id ?? null },
        });
        return existing?.id ?? null;
      }
      throw err;
    }
    if (reusedAudioGrabId || reusedGrabId) {
      await this.deps.events.append("grab.deduplicated", {
        correlationId,
        resourceRef,
        payload: { title: group.title, existingGrabId: reusedAudioGrabId ?? reusedGrabId },
      });
      return reusedAudioGrabId ?? reusedGrabId!;
    }

    const audioStillCurrent = async () => {
      if (!audioIntent) return true;
      try {
        await admitted(async () => undefined);
        return (await audioSetupCurrent(this.deps.db)) && (await audioCandidateCurrent());
      } catch (error) {
        // Known current-actor refusals must reach the pre-add abandonment fence too.
        if (
          error instanceof AudiobookIntentAdmissionError ||
          (error !== null &&
            typeof error === "object" &&
            "code" in error &&
            (error.code === "FORBIDDEN" || error.code === "CONFLICT"))
        )
          return false;
        throw error;
      }
    };

    // C2/B4 — cross into "dispatching" DURABLY before the client is touched, fenced on still-pending
    // (a concurrent reconciler could have already advanced it). If the process dies from here on, the
    // reconciler treats the row as an unknown outcome and adopts any download the client actually made.
    const claimedForDispatch = await this.deps.db
      .updateTable("grabs")
      .set({ status: "dispatching", grabbed_at: nowIso() })
      .where("id", "=", grabId)
      .where("status", "=", "pending")
      .executeTakeFirst();
    if (Number(claimedForDispatch.numUpdatedRows ?? 0n) === 0) return grabId; // already advanced elsewhere

    // V3-C1: dispatching to the external client requires a guard-issued ACQUISITION capability, minted
    // ONLY by the injected broker-bound authorizer. The broker evaluates the runtime mode again here (a
    // mid-flight switch to deny-all/Paused refuses the dispatch); on refusal the grab stays reconcilable
    // rather than starting an unauthorized download.
    if (
      (await videoUpgradeDispatchProtected(
        this.deps.db,
        resourceRef,
        durableSlot.representationSlotKey ?? null
      )) ||
      !(await movieAvailable()) ||
      !(await episodeOrderCurrent(this.deps.db)) ||
      (durableSlot.beforeDispatch && (await durableSlot.beforeDispatch()) !== true) ||
      (bookIntent && !(await bookStillCurrent())) ||
      (audioIntent && !(await audioStillCurrent()))
    ) {
      await this.deps.db
        .updateTable("grabs")
        .set({
          status: "abandoned",
          failure_reason: audioIntent
            ? "acquisition intent authority changed before dispatch"
            : "delayed intent authority changed before dispatch",
        })
        .where("id", "=", grabId)
        .where("status", "=", "dispatching")
        .execute();
      return null;
    }
    const dispatchCap = await this.deps.acquisitionCapability(
      "download.add",
      resourceRef,
      representationTag,
      group.title
    );
    if (!dispatchCap) {
      // A3: add() was never called, so no download can exist. The intent is ABANDONED (inactive, so
      // a later search may grab the release again; not `failed`, so it is never blocklisted) and the
      // caller is told nothing was grabbed — delay rows and Hunt keep the item wanted. Previously the
      // row went back to `pending` and the poller later failed it as intent_unconfirmed, which the
      // blocklist then treated as a bad release.
      await this.deps.db
        .updateTable("grabs")
        .set({ status: "abandoned", failure_reason: "dispatch_suppressed_by_mode" })
        .where("id", "=", grabId)
        .where("status", "=", "dispatching")
        .execute();
      await this.deps.events.append("acquire.suppressed", {
        correlationId,
        resourceRef,
        payload: { grabId, reason: "acquisition capability denied at dispatch" },
      });
      return null;
    }
    // Capability minting may yield to a configuration edit too. Recheck after it, immediately
    // before external add; never retain a DB transaction across that external effect.
    if (
      (await videoUpgradeDispatchProtected(
        this.deps.db,
        resourceRef,
        durableSlot.representationSlotKey ?? null
      )) ||
      !(await movieAvailable()) ||
      !(await episodeOrderCurrent(this.deps.db)) ||
      (durableSlot.beforeDispatch && (await durableSlot.beforeDispatch()) !== true) ||
      (bookIntent && !(await bookStillCurrent())) ||
      (audioIntent && !(await audioStillCurrent()))
    ) {
      await this.deps.db
        .updateTable("grabs")
        .set({
          status: "abandoned",
          failure_reason: "acquisition intent authority changed before dispatch",
        })
        .where("id", "=", grabId)
        .where("status", "=", "dispatching")
        .execute();
      return null;
    }
    // FE082 (opt-in, default off): when the operator asked Mediarr to hold grabs while a client is
    // down, a failed connection test right before add() holds the grab instead of dispatching it.
    // add() is never called, so no download can exist: the intent is abandoned (not failed, never
    // blocklisted) and a durable held row lets the scheduled release job queue a fresh search
    // once the client answers again. With the setting off this block reads one setting and
    // changes nothing.
    if (await holdGrabsEnabled(this.deps.db)) {
      const reachable = await probeClient(routed.adapter, routed.config);
      if (!reachable) {
        await this.deps.db
          .updateTable("grabs")
          .set({ status: "abandoned", failure_reason: HELD_GRAB_REASON })
          .where("id", "=", grabId)
          .where("status", "=", "dispatching")
          .execute();
        await this.deps.db
          .insertInto("held_grabs")
          .values({
            id: randomUUID(),
            resource_ref: resourceRef,
            representation_slot: durableSlot.representationSlotKey ?? representationTag ?? null,
            release_title: group.title,
            download_client_id: routed.config.id,
            correlation_id: correlationId,
            status: "held",
            held_at: nowIso(),
            released_at: null,
            search_job_id: null,
          })
          .execute();
        await this.deps.events.append("grab.held", {
          correlationId,
          resourceRef,
          payload: { grabId, title: group.title, clientId: routed.config.id },
        });
        return null;
      }
    }
    if (!budget?.admitted || !budget.reservationId)
      budget = await new IndexerAdmission(this.deps.db).reserve("grab", source.indexerId);
    if (!budget.admitted || !budget.reservationId) {
      await this.deps.db
        .updateTable("grabs")
        .set({
          status: "abandoned",
          failure_reason: `indexer_budget: ${budget.reason ?? "admission denied"}`,
        })
        .where("id", "=", grabId)
        .where("status", "=", "dispatching")
        .execute();
      await this.deps.events.append("grab.budget_denied", {
        correlationId,
        resourceRef,
        payload: { grabId, indexerId: source.indexerId, retryAt: budget.retryAt },
      });
      if (budget.retryAt) durableSlot.onBudgetDeferred?.(budget.retryAt);
      return null;
    }
    if (videoSubject) {
      const upgradeAdmission = await reserveVideoUpgradeBudget(this.deps.db, {
        grabId,
        sizeBytes: winner.sizeBytes,
        prove: proveUpgradeBudget,
      });
      if (!upgradeAdmission.admitted) {
        await this.deps.db
          .updateTable("grabs")
          .set({
            status: "abandoned",
            failure_reason: `upgrade_budget: ${upgradeAdmission.reason}`,
            completed_at: nowIso(),
          })
          .where("id", "=", grabId)
          .where("status", "=", "dispatching")
          .execute();
        durableSlot.onUpgradeBudgetDenied?.(upgradeAdmission);
        await this.deps.events.append("grab.upgrade_budget_held", {
          correlationId,
          resourceRef,
          payload: { grabId, reason: upgradeAdmission.reason, retryAt: upgradeAdmission.retryAt },
        });
        return null;
      }
    }
    if (durableSlot.dispatchSignal?.aborted) {
      await this.deps.db
        .updateTable("grabs")
        .set({
          status: "abandoned",
          failure_reason: "dispatch cancelled before external attempt",
          completed_at: nowIso(),
        })
        .where("id", "=", grabId)
        .where("status", "=", "dispatching")
        .execute();
      return null;
    }
    // The seeding goal is fixed before dispatch: add-time-only clients (aria2) receive it with the
    // torrent; the seed handoff job pushes it into per-torrent clients from the stored contract.
    const seedObligations =
      winner.protocol === "torrent"
        ? grabSeedObligations(
            indexers.find((i) => i.id === source.indexerId),
            this.deps.userSeedPolicy
          )
        : null;
    const seedGoal = seedObligations ? seedGoalFromContract({
      min_ratio: seedObligations.minRatio,
      min_seed_time_seconds: seedObligations.minSeedTimeSeconds,
      pack_min_seed_time_seconds: seedObligations.packMinSeedTimeSeconds,
    }) : null;
    const downloadInput: AddDownloadInput = {
        ...(fileContent
          ? {
              fileContent,
              fileName: `${sanitizeFileStem(group.title)}.${winner.protocol === "usenet" ? "nzb" : "torrent"}`,
            }
          : { url: redirectedMagnet ?? source.magnetUrl ?? source.downloadUrl ?? "" }),
        releaseTitle: group.title,
        category,
        correlationId: grabId, // V3-H9: correlation tag so a lost-response download is adoptable by id
        ...(seedGoal ? { seedGoal } : {}),
    };
    const added = rejectedFetch
      ? { __error: new DownloadDispatchRejected(rejectedFetch, "provider-fetch") }
      : rejectedMagnet
      ? { __error: new DownloadDispatchRejected("The magnet redirect did not identify the selected torrent; no torrent was added.", "provider-fetch") }
      : await (pilot
        ? pilot.add(dispatchCap, routed, downloadInput, knownInfohash!)
        : routed.adapter.add(dispatchCap, routed.config, downloadInput))
        .catch((err: Error) => ({ __error: err }) as const);

    // Evidence is best effort AFTER the external response; a crash leaves history unknown.
    await persistVideoUpgradeAdmission(
      this.deps.db,
      grabId,
      resourceRef,
      durableSlot.representationSlotKey ?? null,
      durableSlot.readVideoUpgradeWitness?.() ?? null,
      correlationId,
      { candidate: winner, group, sourceIndexerId: source.indexerId }
    );

    // Failure/unknown outcomes still consumed the admitted grab attempt. A telemetry write failure
    // retains the reservation and must not interrupt the durable client-outcome reconciliation.
    await new Observatory(this.deps.db)
      .completeReservation(source.indexerId, budget.reservationId, "grab", {
        ok: added !== null && !(typeof added === "object" && "__error" in added),
        durationMs: 0,
      })
      .catch(() => undefined);

    if (added !== null && typeof added === "object" && "__error" in added) {
      const err = added.__error;
      if (pilot) {
        // A paused torrent or uncertain resume must be inspected by hash in Deluge. Never let
        // the ordinary lost-response reconciler adopt a movie pilot with an unproven label.
        await this.deps.db.updateTable("grabs").set({
          status: "reconciliation_required", failure_reason: "Scoped pilot dispatch is held for native review",
        }).where("id", "=", grabId).where("status", "=", "dispatching").execute();
        await this.deps.events.append("grab.reconciliation_required", {
          correlationId, resourceRef, payload: { grabId, reason: "scoped pilot dispatch held" },
        });
        return null;
      }
      if (isDispatchRejection(err)) {
        // PROVEN rejection — the client responded and refused, so no download exists. Terminal-failure
        // is safe (and retryable via the idempotency index, since `failed` leaves the active set).
        await this.deps.db
          .updateTable("grabs")
          .set({
            status: "failed",
            failure_reason: `client_rejected: ${err.message}`,
            completed_at: nowIso(),
          })
          .where("id", "=", grabId)
          .where("status", "=", "dispatching")
          .execute();
        // Refund telemetry cannot replace the already proven client-rejection outcome.
        await releaseRejectedVideoUpgradeBudget(this.deps.db, grabId, winner).catch(() => false);
        await this.deps.events.append("grab.rejected", {
          correlationId,
          resourceRef,
          payload: { grabId, reason: err.message },
        });
        if (err.stage === "provider-fetch") durableSlot.onProviderFetchRejected?.();
        return null;
      }
      // UNKNOWN outcome — a transport exception does NOT prove the client did nothing (it may have
      // accepted the torrent and the response was lost). Keep the intent reconcilable; the poller will
      // ADOPT the download if it exists, or FAIL it only after absence is proven. Never terminal here.
      await this.deps.db
        .updateTable("grabs")
        .set({ status: "dispatch_unknown", failure_reason: `dispatch_unknown: ${err.message}` })
        .where("id", "=", grabId)
        .where("status", "=", "dispatching")
        .execute();
      await this.deps.events.append("grab.dispatch_unknown", {
        correlationId,
        resourceRef,
        payload: { grabId, reason: err.message },
      });
      return grabId; // a durable, reconcilable intent — not a failure
    }
    if (added === null) {
      // adapter returned null (no result, no throw) — treat as unknown, reconcilable, not terminal
      await this.deps.db
        .updateTable("grabs")
        .set({
          status: "dispatch_unknown",
          failure_reason: "dispatch_unknown: adapter returned null",
        })
        .where("id", "=", grabId)
        .where("status", "=", "dispatching")
        .execute();
      return grabId;
    }

    // Confirm the intent: dispatching → sent, recording the client's resolved external id (fenced on
    // still-dispatching so a concurrent reconciler adoption cannot be clobbered).
    const externalId = added.externalId ?? knownInfohash;
    await this.deps.db
      .updateTable("grabs")
      .set({ status: "sent", external_client_job_id: externalId, grabbed_at: nowIso() })
      .where("id", "=", grabId)
      .where("status", "=", "dispatching")
      .execute();

    if (seedObligations) await this.#seedContracts.ensure(grabId, seedObligations, "merged");

    await this.deps.events.append("grab.sent", {
      correlationId,
      resourceRef,
      payload: { grabId, title: group.title, client: routed.config.name, externalId },
    });
    return grabId;
  }

  /** Import a completed grab: naming → journaled plan → inventory → domain mapping → upgrade swap. */
  /** Resolve where a local file would be placed in a movie's representation slot (no effects). */
  async movieSlotTarget(input: {
    movieId: string;
    slotKey: string;
    sourcePath: string;
    quality?: string;
    /** Review reads cannot lazily create canonical representation rows. */
    readOnly?: boolean;
  }): Promise<
    | {
        ok: true;
        targetPath: string;
        rootPath: string;
        contextRevision: string;
        configuredRootFolderId: string | null;
        qualityProfileId: string | null;
        editionId: string;
        representationId: string | null;
        label: string;
        merged: boolean;
        quality: string;
        filled: boolean;
      }
    | { ok: false; reason: string }
  > {
    const movie = await this.#movies.get(input.movieId);
    if (!movie) return { ok: false, reason: "movie missing" };
    const edition = movie.editions.find((e) => e.isDefault) ?? movie.editions[0];
    if (!edition) return { ok: false, reason: "movie has no edition" };
    const existing = input.readOnly
      ? await this.deps.db
          .selectFrom("movie_representations")
          .select("id")
          .where("edition_id", "=", edition.id)
          .where("slot_key", "=", input.slotKey)
          .executeTakeFirst()
      : undefined;
    let virtual: {
      representationId: null;
      rootPath: string;
      label: string;
      merged: boolean;
      currentFiles: string[];
      configuredRootFolderId: string | null;
      qualityProfileId: string | null;
    } | null = null;
    if (input.readOnly && !existing) {
      const profile = await this.#repProfiles.resolveForItem(
        "movie",
        movie.representationProfileId
      );
      const configured = profile?.slots.find((slot) => slot.key === input.slotKey);
      if (!profile || !configured) return { ok: false, reason: "representation slot unavailable" };
      const merged = (await this.#appSetting("representation.placement")) === "merged";
      const roots = await resolveVideoRoots(
        this.deps.db,
        { domain: "movie", id: movie.identityId },
        profile,
        input.slotKey,
        merged ? "merged" : "split"
      );
      const root = roots.placementRootFolderId
        ? await this.#roots.get(roots.placementRootFolderId)
        : null;
      if (roots.placementRootFolderId && !root)
        return { ok: false, reason: "representation root unavailable" };
      virtual = {
        representationId: null,
        rootPath: root?.path ?? this.deps.libraryRoots.movie,
        label: configured.label || configured.key,
        merged,
        currentFiles: [],
        configuredRootFolderId: roots.configuredRootFolderId,
        qualityProfileId: configured.qualityProfileId,
      };
    }
    const slot =
      virtual ??
      (await this.#resolveMovieSlot(movie.identityId, edition.id, {
        id: `local:${input.movieId}:${input.slotKey}`,
        representation_slot: null,
        representation_slot_id: existing?.id ?? null,
        representation_slot_key: input.slotKey,
      }).catch(() => null));
    if (!slot) return { ok: false, reason: "representation slot unavailable" };
    const quality =
      input.quality ?? classifyQuality(parseRelease(path.basename(input.sourcePath)).quality);
    const named = this.#naming.movie({
      title: movie.title,
      year: movie.year,
      ...(edition.name ? { edition: edition.name } : {}),
      representation: slot.label,
      merged: slot.merged,
      quality,
      releaseGroup: null,
      extension: path.extname(input.sourcePath),
      ...(this.#naming.usesMediaInfo("movie")
        ? { mediaInfo: await probeNamingMediaInfo(this.deps, input.sourcePath), sourceName: path.basename(input.sourcePath) }
        : {}),
    });
    const resolvedRow = slot.representationId
      ? await this.deps.db
          .selectFrom("movie_representations")
          .select(["root_folder_id", "quality_profile_id"])
          .where("id", "=", slot.representationId)
          .executeTakeFirst()
      : null;
    const contextProfile = await this.#repProfiles.resolveForItem(
      "movie",
      movie.representationProfileId
    );
    return {
      ok: true,
      rootPath: slot.rootPath,
      configuredRootFolderId:
        resolvedRow?.root_folder_id ?? virtual?.configuredRootFolderId ?? null,
      qualityProfileId: resolvedRow?.quality_profile_id ?? virtual?.qualityProfileId ?? null,
      contextRevision: createHash("sha256")
        .update(
          JSON.stringify([
            movie.identityId,
            edition.id,
            contextProfile?.id,
            contextProfile?.slots,
            input.slotKey,
            slot.rootPath,
            named.fullPath(slot.rootPath),
          ])
        )
        .digest("hex"),
      targetPath: named.fullPath(slot.rootPath),
      editionId: edition.id,
      representationId: slot.representationId,
      label: slot.label,
      merged: slot.merged,
      quality,
      filled: slot.currentFiles.length > 0,
    };
  }

  /** Reuse the same pure slot resolver under an owning inventory transaction. */
  async readLocalVideoSlotTarget(
    connection: Db,
    input: { domain: "movie" | "episode"; identityId: string; slotKey: string; sourcePath: string }
  ) {
    const reader =
      connection === this.deps.db
        ? this
        : new AcquisitionOrchestrator({ ...this.deps, db: connection, namingEngine: this.#naming });
    const common = { slotKey: input.slotKey, sourcePath: input.sourcePath, readOnly: true };
    return input.domain === "movie"
      ? reader.movieSlotTarget({ ...common, movieId: input.identityId })
      : reader.episodeSlotTarget({ ...common, episodeId: input.identityId });
  }

  /** Resolve one exact canonical Episode to its current Series representation placement. */
  async episodeSlotTarget(input: {
    episodeId: string;
    slotKey: string;
    sourcePath: string;
    readOnly?: boolean;
    quality?: string;
  }): Promise<
    | {
        ok: true;
        targetPath: string;
        rootPath: string;
        contextRevision: string;
        configuredRootFolderId: string | null;
        qualityProfileId: string | null;
        representationId: string | null;
        label: string;
        quality: string;
        filled: boolean;
      }
    | { ok: false; reason: string }
  > {
    const episode = await this.deps.db
      .selectFrom("episodes")
      .selectAll()
      .where("identity_id", "=", input.episodeId)
      .executeTakeFirst();
    if (!episode) return { ok: false, reason: "episode missing" };
    const series = await this.#series.get(episode.series_identity_id);
    if (!series) return { ok: false, reason: "parent series missing" };
    let order;
    try {
      order = await readEpisodeNumbering(this.deps.db, series.identityId, input.episodeId);
    } catch (error) {
      if (error instanceof EpisodeOrderNeedsReviewError)
        return { ok: false, reason: error.message };
      throw error;
    }
    const seriesRow = await this.deps.db
      .selectFrom("series")
      .select(["representation_profile_id", "monitor_policy"])
      .where("identity_id", "=", series.identityId)
      .executeTakeFirst();
    const profile = await this.#repProfiles.resolveForItem(
      "series",
      seriesRow?.representation_profile_id ?? null
    );
    const slot = profile?.slots.find((s) => s.key === input.slotKey);
    if (!slot) return { ok: false, reason: "representation slot unavailable" };
    const existing = await this.deps.db
      .selectFrom("episode_representations")
      .selectAll()
      .where("episode_identity_id", "=", input.episodeId)
      .where("slot_key", "=", input.slotKey)
      .executeTakeFirst();
    const merged = (await this.#appSetting("representation.placement")) === "merged";
    const roots = await resolveVideoRoots(
      this.deps.db,
      { domain: "series", id: series.identityId },
      profile!,
      input.slotKey,
      merged ? "merged" : "split"
    );
    const repId =
      existing?.id ??
      (input.readOnly
        ? null
        : await this.#episodeReps.ensureSlot({
            episodeIdentityId: input.episodeId,
            slotKey: input.slotKey,
            qualityProfileId: slot.qualityProfileId,
            rootFolderId: roots.configuredRootFolderId,
          }));
    const rep =
      existing ??
      (repId
        ? await this.deps.db
            .selectFrom("episode_representations")
            .selectAll()
            .where("id", "=", repId)
            .executeTakeFirstOrThrow()
        : null);
    if (
      rep &&
      (rep.root_folder_id !== roots.configuredRootFolderId ||
        rep.quality_profile_id !== slot.qualityProfileId)
    )
      return { ok: false, reason: "representation setup changed; review it before import" };
    const rootId = roots.placementRootFolderId;
    const root = rootId ? await this.#roots.get(rootId) : null;
    if (rootId && !root) return { ok: false, reason: "representation root unavailable" };
    const rootPath = root?.path ?? this.deps.libraryRoots.series;
    let kind: "standard" | "daily" | "anime" = "standard";
    try {
      const policy: unknown = JSON.parse(seriesRow?.monitor_policy ?? "{}");
      if (
        policy &&
        typeof policy === "object" &&
        "seriesType" in policy &&
        (policy.seriesType === "daily" || policy.seriesType === "anime")
      )
        kind = policy.seriesType;
    } catch {
      /* Legacy series uses standard numbering. */
    }
    const quality =
      input.quality ?? classifyQuality(parseRelease(path.basename(input.sourcePath)).quality);
    if (order.kind !== "aired") kind = order.kind === "absolute" ? "anime" : "standard";
    const named = this.#naming.episode({
      seriesTitle: series.title,
      seriesYear: series.year,
      season: order.season ?? episode.season_number,
      episodes: [order.episode],
      episodeTitles: [episode.title ?? ""],
      ...(order.absolute != null ? { absoluteEpisodes: [order.absolute] } : {}),
      ...(order.kind === "aired" && episode.air_date ? { airDate: episode.air_date } : {}),
      kind,
      representation: slot.label || slot.key,
      merged,
      quality,
      extension: path.extname(input.sourcePath),
      ...(seriesUsesSeasonFolder(seriesRow?.monitor_policy) ? {} : { seasonFolder: false }),
      ...(this.#naming.usesMediaInfo("episode")
        ? { mediaInfo: await probeNamingMediaInfo(this.deps, input.sourcePath), sourceName: path.basename(input.sourcePath) }
        : {}),
    });
    const files = repId ? await this.#episodeReps.liveFiles(repId) : [];
    return {
      ok: true,
      rootPath,
      configuredRootFolderId: roots.configuredRootFolderId,
      qualityProfileId: slot.qualityProfileId,
      contextRevision: createHash("sha256")
        .update(
          JSON.stringify([
            episode.identity_id,
            series.identityId,
            profile?.id,
            profile?.slots,
            input.slotKey,
            rootPath,
            named.fullPath(rootPath),
            order.kind,
            order.revision,
          ])
        )
        .digest("hex"),
      targetPath: named.fullPath(rootPath),
      representationId: repId,
      label: slot.label || slot.key,
      quality,
      filled: files.length > 0,
    };
  }

  async #planLocalVideoImport(
    input: LocalVideoImportPlanInput,
    targetPath: string
  ): Promise<{ plan: ImportPlan; reason: null } | { plan: null; reason: string }> {
    // Workbench passes a persisted item ID, an exact reviewed destination and a full source digest.
    // The same item must recover its original journal after the owning job loses its lease.
    const itemId = /^workbench:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(
      input.correlationId
    )?.[1];
    const reviewed =
      itemId && input.expectedTargetPath && input.expectedSourceContentSha256 && input.expectedStrategy;
    const acceptsStrategy = (strategy: string | undefined) =>
      !input.expectedStrategy ||
      strategy === input.expectedStrategy ||
      (input.expectedStrategy === "hardlink" && strategy === "reflink");

    if (reviewed) {
      const existing = await this.deps.db
        .selectFrom("import_plans")
        .select(["id", "plan"])
        .where("correlation_id", "=", input.correlationId)
        .limit(2)
        .execute();
      if (existing.length > 0) {
        const previous = JSON.parse(existing[0]!.plan) as ImportPlan;
        const file = previous.files[0];
        if (
          existing.length !== 1 ||
          previous.id !== existing[0]!.id ||
          previous.correlationId !== input.correlationId ||
          previous.preserveSource !== input.preserveSource ||
          previous.files.length !== 1 ||
          !file ||
          file.role !== "media" ||
          file.sourcePath !== input.sourcePath ||
          file.targetPath !== targetPath ||
          file.sourceContentSha256 !== input.expectedSourceContentSha256 ||
          !acceptsStrategy(file.strategy)
        ) {
          return {
            plan: null,
            reason: "The prior import journal does not match the reviewed item. Review it before retrying.",
          };
        }
        return { plan: previous, reason: null };
      }
    }

    const plan = await planImport({
      files: [{ sourcePath: input.sourcePath, targetPath, role: "media" }],
      authorizeProbe: this.deps.filesystemWriteCapability,
      policy:
        input.expectedStrategy === "copy"
          ? { preferHardlink: false, allowReflink: false, allowMove: false }
          : input.expectedStrategy === "move"
            ? { preferHardlink: false, allowReflink: false, allowMove: true }
            : input.expectedStrategy === "hardlink"
              ? { preferHardlink: true, allowReflink: true, allowMove: false }
              : this.deps.importPolicy,
      preserveSource: input.preserveSource,
      correlationId: input.correlationId,
    });
    const file = plan.files.find((candidate) => candidate.role === "media");
    if (!acceptsStrategy(file?.strategy)) {
      return {
        plan: null,
        reason: "The reviewed import strategy is no longer achievable; create a new plan.",
      };
    }
    if (reviewed) plan.id = itemId;
    if (file && input.expectedSourceContentSha256)
      file.sourceContentSha256 = input.expectedSourceContentSha256;
    return { plan, reason: null };
  }

  async importLocalEpisodeRepresentation(input: {
    episodeId: string;
    slotKey: string;
    sourcePath: string;
    preserveSource: boolean;
    correlationId: string;
    expectedTargetPath?: string;
    expectedSourceContentSha256?: string;
    expectedStrategy?: "copy" | "hardlink" | "move";
    verifyTarget?: () => Promise<boolean>;
  }): Promise<{
    status: "imported" | "refused" | "failed";
    reason: string | null;
    fileAssetId: string | null;
    targetPath: string | null;
    sourceChanged?: boolean;
  }> {
    assertCapability(
      await this.deps.filesystemWriteCapability(),
      "FILESYSTEM_WRITE",
      "local representation import"
    );
    const target = await this.episodeSlotTarget(input);
    if (!target.ok || !target.representationId)
      return {
        status: "refused",
        reason: !target.ok ? target.reason : "representation could not be realized",
        fileAssetId: null,
        targetPath: null,
      };
    if (target.filled)
      return {
        status: "refused",
        reason: "the representation already has a file; review a replacement instead",
        fileAssetId: null,
        targetPath: null,
      };
    if (
      input.expectedTargetPath &&
      path.resolve(input.expectedTargetPath) !== path.resolve(target.targetPath)
    )
      return {
        status: "refused",
        reason: "PLAN_STALE — the slot's target changed since review",
        fileAssetId: null,
        targetPath: target.targetPath,
      };
    const { plan, reason } = await this.#planLocalVideoImport(input, target.targetPath);
    if (!plan)
      return { status: "refused", reason, fileAssetId: null, targetPath: target.targetPath };
    const verifyTarget = input.verifyTarget ?? this.deps.verifyTarget;
    const executor = new ImportExecutor(this.deps.db, {
      authorizeWrite: this.deps.filesystemWriteCapability,
      ...(verifyTarget ? { verifyTarget } : {}),
      ...(this.deps.dialect ? { dialect: this.deps.dialect } : {}),
    });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    if (report.status !== "completed")
      return {
        status: "failed",
        reason: report.reason ?? report.status,
        fileAssetId: null,
        targetPath: target.targetPath,
        ...(report.sourceChanged ? { sourceChanged: true } : {}),
      };
    await reconcileImportedFiles(this.deps.db, plan.id);
    const asset = await this.#files.getByPath(target.targetPath);
    if (!asset)
      return {
        status: "failed",
        reason: "placed file is not tracked",
        fileAssetId: null,
        targetPath: target.targetPath,
      };
    await this.deps.db
      .updateTable("file_assets")
      .set({ import_quality: target.quality })
      .where("id", "=", asset.id)
      .execute();
    await this.#series.mapFileToEpisodes(asset.id, [input.episodeId]);
    await this.#episodeReps.attachFile(target.representationId, asset.id);
    await this.deps.events.append("representation.published", {
      resourceRef: `episode:${input.episodeId}`,
      correlationId: input.correlationId,
      payload: { slot: input.slotKey, label: target.label, source: "local" },
    });
    return {
      status: "imported",
      reason: null,
      fileAssetId: asset.id,
      targetPath: target.targetPath,
    };
  }

  /**
   * Import ONE local media file into a movie's representation slot (master TODO 49/140): the slot is
   * resolved exactly as for a slot-scoped grab (durable slot key, split/merged placement, naming with
   * the representation label) and the file is placed through the File Operation Journal. A filled
   * slot is refused rather than replaced: an existing representation is never recycled implicitly.
   * A reviewed caller (Workbench) passes the target it reviewed and the source digest; a drifted
   * target is refused and the journal enforces the digest before any filesystem operation.
   */
  async importLocalMovieRepresentation(input: {
    movieId: string;
    slotKey: string;
    sourcePath: string;
    /** keep the source (copy/hardlink) instead of moving it */
    preserveSource: boolean;
    correlationId: string;
    quality?: string;
    expectedTargetPath?: string;
    expectedSourceContentSha256?: string;
    expectedStrategy?: "copy" | "hardlink" | "move";
    verifyTarget?: () => Promise<boolean>;
  }): Promise<{
    status: "imported" | "refused" | "failed";
    reason: string | null;
    fileAssetId: string | null;
    targetPath: string | null;
    sourceChanged?: boolean;
  }> {
    assertCapability(
      await this.deps.filesystemWriteCapability(),
      "FILESYSTEM_WRITE",
      "local representation import"
    );
    const target = await this.movieSlotTarget(input);
    if (!target.ok || !target.representationId)
      return {
        status: "refused",
        reason: !target.ok ? target.reason : "representation could not be realized",
        fileAssetId: null,
        targetPath: null,
      };
    if (target.filled)
      return {
        status: "refused",
        reason: "the representation already has a file; review a replacement instead",
        fileAssetId: null,
        targetPath: null,
      };
    if (
      input.expectedTargetPath &&
      path.resolve(input.expectedTargetPath) !== path.resolve(target.targetPath)
    )
      return {
        status: "refused",
        reason: "PLAN_STALE — the slot's target changed since review",
        fileAssetId: null,
        targetPath: target.targetPath,
      };
    const targetPath = target.targetPath;
    const { plan, reason } = await this.#planLocalVideoImport(input, targetPath);
    if (!plan)
      return { status: "refused", reason, fileAssetId: null, targetPath };
    const verifyTarget = input.verifyTarget ?? this.deps.verifyTarget;
    const executor = new ImportExecutor(this.deps.db, {
      authorizeWrite: this.deps.filesystemWriteCapability,
      ...(verifyTarget ? { verifyTarget } : {}),
      ...(this.deps.dialect ? { dialect: this.deps.dialect } : {}),
    });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    if (report.status !== "completed")
      return {
        status: "failed",
        reason: report.reason ?? report.status,
        fileAssetId: null,
        targetPath,
        ...(report.sourceChanged ? { sourceChanged: true } : {}),
      };
    await reconcileImportedFiles(this.deps.db, plan.id);
    const asset = await this.#files.getByPath(targetPath);
    if (!asset)
      return {
        status: "failed",
        reason: "placed file is not tracked",
        fileAssetId: null,
        targetPath,
      };
    await this.deps.db
      .updateTable("file_assets")
      .set({ import_quality: target.quality })
      .where("id", "=", asset.id)
      .execute();
    await this.#movies.attachFile(target.editionId, asset.id); // aggregate compat
    await this.#movieReps.attachFile(target.representationId, asset.id);
    await this.deps.events.append("representation.published", {
      resourceRef: `movie:${input.movieId}`,
      correlationId: input.correlationId,
      payload: {
        slot: input.slotKey,
        label: target.label,
        placement: target.merged ? "merged" : "split",
        source: "local",
      },
    });
    return { status: "imported", reason: null, fileAssetId: asset.id, targetPath };
  }

  async importCompleted(
    grabId: string,
    opts: {
      allowDestructive?: boolean;
      signal?: AbortSignal;
      jobId?: string;
      assertActive?: (transaction?: Db) => Promise<void>;
      onProgress?: (current: number, total: number | null, phase: string) => Promise<void>;
    } = {}
  ): Promise<ImportResult> {
    const grab = await this.deps.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirst();
    if (!grab || !grab.resource_ref) {
      return {
        status: "failed",
        planId: null,
        importedFiles: [],
        replacedFiles: [],
        reason: "grab not found or unlinked",
      };
    }
    let audioImport: AcquiredAudiobookImportDeps | null = null;
    let audioResumePlanId: string | null = null;
    const importHandler = this.#importHandlers.forResource(grab.resource_ref);
    if (!importHandler)
      return {
        status: "failed",
        planId: null,
        importedFiles: [],
        replacedFiles: [],
        reason: "Unsupported domain import",
      };
    if (importHandler.ports.preflight) {
      const preflight = await importHandler.ports.preflight({
        grab: { ...grab, resource_ref: grab.resource_ref },
        opts,
      });
      if (preflight.kind === "result") return preflight.result;
      audioImport = preflight.audioImport;
      audioResumePlanId = preflight.audioResumePlanId;
    }
    if (grab.status === "abandoned") {
      // ledger #219: a released adoption (or any abandoned grab) never imports
      return {
        status: "failed",
        planId: null,
        importedFiles: [],
        replacedFiles: [],
        reason: "grab was abandoned or released; nothing is imported",
      };
    }
    if (!audioImport && /^(movie|episode|season|seasons|series):/.test(grab.resource_ref)) {
      const resumed = await resumeVideoUpgradeFinalization(
        this.deps.db,
        grab.id,
        opts.assertActive
      );
      if (resumed.handled) {
        for (const event of resumed.events) await this.deps.events.publishCommitted(event);
        return {
          status: resumed.completed ? "imported" : "needs_review",
          planId: resumed.planId,
          importedFiles: [],
          replacedFiles: [],
          reason: resumed.completed
            ? "recorded import finalization confirmed"
            : "recorded import finalization requires review; no filesystem operations repeated",
        };
      }
    }
    if (grab.status === "imported" && !audioImport) {
      return {
        status: "imported",
        planId: grab.import_plan_id,
        importedFiles: [],
        replacedFiles: [],
        reason: "already imported",
      };
    }
    if (!grab.output_path) {
      if (audioImport)
        return audioReview("Audio import awaits the client's original completed output path");
      return this.#holdPathImport(grab, "output_path_unavailable", opts);
    }

    const outputMapping = grab.download_client_id
      ? await this.deps
          .resolveDownloadOutputPath(grab.download_client_id, grab.output_path)
          .catch(() => null)
      : null;
    if (!outputMapping) {
      const reason = "client output path is not mapped into a registered local download root";
      if (audioImport) return audioReview(reason);
      return this.#holdPathImport(grab, "mapping_unavailable", opts);
    }
    const localOutput = outputMapping.path;
    // The unprepared Comic port performs its own registered-source validation. Its durable original
    // completion lookup must run first: a legitimate move may already have consumed this source.
    if (importHandler.ports.unprepared)
      return importHandler.ports.unprepared({ grab: { ...grab, resource_ref: grab.resource_ref }, opts, localOutput, outputMapping });
    try {
      opts.signal?.throwIfAborted();
      const source = await fsp.lstat(localOutput);
      if (!source.isFile() && !source.isDirectory()) throw new Error("Unsupported download source");
      await fsp.access(localOutput, fsConstants.R_OK);
    } catch {
      opts.signal?.throwIfAborted();
      return this.#holdPathImport(grab, "source_unavailable", opts);
    }

    let prepared: PreparedAcquisitionOutput | null = null;
    if (this.deps.prepareImportOutput) {
      try {
        prepared = await this.deps.prepareImportOutput({
          grabId: grab.id,
          sourcePath: localOutput,
          ...(audioResumePlanId && audioImport
            ? {
                audiobookPlanId: audioResumePlanId,
                assertActive: audioImport.assertActive,
              }
            : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
        });
      } catch (error) {
        // Preserve cancellation/shutdown authority instead of turning a normal
        // interrupted extraction into a terminal content failure or review result.
        opts.signal?.throwIfAborted();
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? String((error as { code: unknown }).code)
            : "EXTRACTION_FAILED";
        const detail = error instanceof Error ? error.message : String(error);
        await this.deps.events.append("unpack.failed", {
          correlationId: grab.correlation_id,
          ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
          payload: { grabId: grab.id, code, detail, sourcePreserved: true },
        });
        if (audioImport && audioResumePlanId)
          return {
            status: "needs_review",
            planId: audioResumePlanId,
            importedFiles: [],
            replacedFiles: [],
            reason: `unpack_recovery: ${detail}`,
          };
        if (
          code === "EXTRACTOR_UNAVAILABLE" ||
          code === "INSUFFICIENT_STAGING_SPACE" ||
          code === "EXTRACTION_FAILED"
        ) {
          // Operational/configuration failures may recover without selecting another release. Keep
          // the exact release eligible and route the existing grab to Attention/reconciliation.
          return {
            status: "needs_review",
            planId: null,
            importedFiles: [],
            replacedFiles: [],
            reason: `unpack_${code.toLowerCase()}: ${detail}`,
          };
        }
        // Unsafe/corrupt/budget-violating payloads are deterministic release failures. Marking this
        // exact title failed reuses the existing release blocklist; no broad group/client ban.
        await this.#markGrabFailed(grab, `archive unpack ${code.toLowerCase()}: ${detail}`);
        return {
          status: "failed",
          planId: null,
          importedFiles: [],
          replacedFiles: [],
          reason: `unpack_${code.toLowerCase()}: ${detail}`,
        };
      }
    }
    const importOutput = prepared?.outputPath ?? localOutput;
    if (prepared?.staged) {
      await this.deps.events.append("unpack.completed", {
        correlationId: grab.correlation_id,
        ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
        payload: {
          grabId: grab.id,
          archives: prepared.archives,
          totalUncompressedBytes: prepared.totalUncompressedBytes,
          sourcePreserved: true,
        },
      });
    }

    if (audioImport) {
      const sourceRoot = prepared?.staged ? prepared.outputPath : outputMapping.root;
      let files: string[];
      try {
        files = await collectContainedPayloadFiles(importOutput, sourceRoot, true);
      } catch (error) {
        return audioReview(
          `Audio source inventory requires review: ${error instanceof Error ? error.message : "unavailable"}`
        );
      }
      if (this.deps.screenPayload) {
        const screened = await this.deps.screenPayload({ grabId, files });
        if (screened.failClosed)
          return audioReview(screened.reason ?? "Unsafe Audio payload requires review");
      }
      const result = await importAcquiredAudiobook(audioImport, {
        grabId,
        sourceRoot,
        sourceFiles: files
          .filter((file) => AUDIO_EXTENSIONS.has(path.extname(file).toLowerCase()))
          .map((file) => ({ path: file })),
      });
      if (result.status === "imported") {
        if (prepared) await prepared.cleanup().catch(() => undefined);
        if (result.files.length)
          await this.deps.events.append("import.completed", {
            correlationId: grab.correlation_id,
            resourceRef: grab.resource_ref,
            payload: {
              grabId,
              planId: result.planId,
              representationId: result.representationId,
              importedFiles: result.files,
            },
          });
      }
      return audioResult(result);
    }
    if (importHandler.ports.prepared)
      return importHandler.ports.prepared({
        grab: { ...grab, resource_ref: grab.resource_ref },
        opts,
        localOutput,
        outputMapping,
        importOutput,
        prepared,
      });

    const importSourceRoot = prepared?.outputPath ?? outputMapping.root;
    // An interrupted or failed import of this grab resumes its own journal instead of planning anew:
    // a move already consumed the sources of the files it placed, and a new plan would collide with them.
    const resumePlan = await this.#resumableVideoPlan(grab);
    let mediaFiles: { path: string; size: number }[];
    try {
      mediaFiles = resumePlan
        ? resumePlan.files
            .filter((file) => file.role === "media")
            .map((file) => ({ path: file.sourcePath, size: file.sizeBytes }))
        : await collectMediaFiles(importOutput);
    } catch {
      opts.signal?.throwIfAborted();
      return this.#holdPathImport(grab, "source_inventory_unavailable", opts);
    }
    // the journal's sources were proven contained when it was planned
    for (const media of resumePlan ? [] : mediaFiles) {
      const contained = await containExistingPath(importSourceRoot, media.path);
      if (!contained) {
        await this.#markGrabFailed(grab, "completed payload escaped its registered download root");
        return {
          status: "failed",
          planId: null,
          importedFiles: [],
          replacedFiles: [],
          reason: "uncontained media payload",
        };
      }
      media.path = contained;
    }
    if (mediaFiles.length === 0) {
      await this.#markGrabFailed(grab, "no media files at client-reported output path");
      return {
        status: "failed",
        planId: null,
        importedFiles: [],
        replacedFiles: [],
        reason: "no media files found",
      };
    }

    // §30 pre-import payload gate. This runs BEFORE any mapping or placement is computed, so a
    // payload that fails closed never reaches the journal at all.
    if (this.deps.screenPayload && !resumePlan) {
      const screened = await this.deps.screenPayload({
        grabId: grab.id,
        // the WHOLE payload, not just recognised media — an executable has no media extension
        files: await collectContainedPayloadFiles(importOutput, importSourceRoot),
      });
      if (screened.failClosed) {
        const detail = screened.reason ?? "payload contains a file that must not be imported";
        await this.#markGrabFailed(grab, `denied payload: ${detail}`);
        return {
          status: "failed",
          planId: null,
          importedFiles: [],
          replacedFiles: [],
          reason: `unsafe_payload: ${detail}`,
        };
      }
    }

    const parsedGrab = parseRelease(grab.release_title);
    const preserveSource = await this.#isSeedingSource(grab);
    let packEpisodesSkipped = 0;
    let mappings: VideoImportMapping[] = [];

    // V4-C3 — a representation-scoped grab whose durable slot cannot be resolved fails CLOSED: the
    // import is marked failed rather than silently placed at the edition/episode level (which could
    // recycle the other representation's file). Never a fallback, never a guess.
    try {
      const handler = this.#videoMappingHandlers.forResource(grab.resource_ref);
      const mapped = await this.#videoMappingHandlers.requirePort(
        handler,
        "map"
      )({ grab: { ...grab, resource_ref: grab.resource_ref }, mediaFiles, parsedGrab });
      if (mapped.kind === "result") return mapped.result;
      mappings = mapped.mappings;
      packEpisodesSkipped = mapped.packEpisodesSkipped;
    } catch (err) {
      if (err instanceof EpisodeOrderNeedsReviewError)
        return {
          status: "needs_review",
          planId: null,
          importedFiles: [],
          replacedFiles: [],
          reason: err.message,
        };
      if (err instanceof RepresentationSlotUnresolvedError) {
        await this.#markGrabFailed(grab, err.message);
        await this.deps.events.append("import.blocked", {
          correlationId: grab.correlation_id,
          ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
          payload: {
            grabId: grab.id,
            reason: "representation_slot_unresolved",
            detail: err.message,
          },
        });
        return {
          status: "failed",
          planId: null,
          importedFiles: [],
          replacedFiles: [],
          reason: err.message,
        };
      }
      throw err;
    }

    if (resumePlan) {
      // The journal decides where each source goes; the mapping only supplies its episodes.
      const planned = resumePlan.files.filter((file) => file.role === "media");
      const targets = new Map(planned.map((file) => [file.sourcePath, file.targetPath]));
      if (
        mappings.length !== planned.length ||
        mappings.some((mapping) => !targets.has(mapping.sourcePath))
      )
        return {
          status: "needs_review",
          planId: resumePlan.id,
          importedFiles: [],
          replacedFiles: [],
          reason: "the interrupted import plan no longer maps onto the library; review it",
        };
      for (const mapping of mappings) mapping.targetPath = targets.get(mapping.sourcePath)!;
    }

    if (mappings.length === 0) {
      const reason =
        packEpisodesSkipped > 0
          ? "every episode in this pack already has a file in the slot; nothing was placed"
          : "no files matched the target";
      await this.#markGrabFailed(grab, reason);
      return {
        status: "failed",
        planId: null,
        importedFiles: [],
        replacedFiles: [],
        reason,
      };
    }

    // typed sidecars (subtitles/NFO) ride along with their media file: a sidecar whose name
    // starts with a media file's stem imports next to that media target with its suffix intact
    const sidecarFiles = resumePlan ? [] : await collectSidecarFiles(importOutput);
    const sidecarPlans: { sourcePath: string; targetPath: string; rootPath: string }[] = [];
    for (const file of resumePlan?.files.filter((planned) => planned.role !== "media") ?? []) {
      const owner = sidecarOwner(path.basename(file.sourcePath), mappings);
      if (!owner)
        return {
          status: "needs_review",
          planId: resumePlan!.id,
          importedFiles: [],
          replacedFiles: [],
          reason: "the interrupted import plan carries a sidecar without its media file; review it",
        };
      sidecarPlans.push({ sourcePath: file.sourcePath, targetPath: file.targetPath, rootPath: owner.rootPath });
    }
    for (const sidecar of sidecarFiles) {
      const containedSidecar = await containExistingPath(importSourceRoot, sidecar);
      if (!containedSidecar) continue;
      const sidecarBase = path.basename(containedSidecar);
      // S21 — the LONGEST media stem that the sidecar name continues at a "." / "-" / " "
      // boundary owns it ("Show.S01E01.en.srt" belongs to "Show.S01E01", not "Show.S01E0").
      const owner = sidecarOwner(sidecarBase, mappings);
      if (!owner) continue; // unmatched sidecars stay at the source — never guessed
      const suffix = sidecarBase.slice(
        path.basename(owner.sourcePath, path.extname(owner.sourcePath)).length
      );
      const targetStem = owner.targetPath.slice(
        0,
        owner.targetPath.length - path.extname(owner.targetPath).length
      );
      sidecarPlans.push({
        sourcePath: containedSidecar,
        targetPath: `${targetStem}${suffix}`,
        rootPath: owner.rootPath,
      });
    }

    // S16 — like rename and Workbench imports, prove each target's REAL path stays inside its
    // library root (a symlinked folder inside the root must not redirect the import), and re-prove
    // it immediately before every journal step that touches it.
    const containment: TargetContainmentEvidence[] = [];
    try {
      for (const target of [...mappings, ...sidecarPlans]) {
        if (this.deps.verifyTarget && !(await this.deps.verifyTarget(target.targetPath)))
          return {
            status: "needs_review",
            planId: null,
            importedFiles: [],
            replacedFiles: [],
            reason: "Target is outside the reviewed import scope",
          };
        containment.push(await captureTargetContainment(target.rootPath, target.targetPath));
      }
    } catch (error) {
      if (!(error instanceof WorkbenchPathError)) throw error;
      const reason = `TARGET_CONTAINMENT: ${error.message}`;
      await this.deps.events.append("import.blocked", {
        correlationId: grab.correlation_id,
        ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
        payload: { grabId: grab.id, reason: "target_containment", detail: error.code },
      });
      return {
        status: "needs_review",
        planId: null,
        importedFiles: [],
        replacedFiles: [],
        reason,
      };
    }
    const verifyContainment = targetContainmentVerifier(containment, this.deps.verifyTarget);
    const assertMappingCurrent = async (db: Db) => {
      for (const mapping of mappings) await mapping.assertCurrent?.(db);
    };
    const verifyImportTarget = async (target: string) => {
      try {
        await assertMappingCurrent(this.deps.db);
      } catch (error) {
        if (error instanceof EpisodeOrderNeedsReviewError) return false;
        throw error;
      }
      return verifyContainment(target);
    };

    // ledger #219: fence against a concurrent adoption release — the grab row is re-checked under a
    // conditional write (it waits for a release transaction holding the row) before any planning
    const fenced = await this.deps.db
      .updateTable("grabs")
      .set({ status: sql.ref("status") })
      .where("id", "=", grab.id)
      .where("status", "<>", "abandoned")
      .executeTakeFirst();
    if (Number(fenced.numUpdatedRows ?? 0n) !== 1)
      return {
        status: "failed",
        planId: null,
        importedFiles: [],
        replacedFiles: [],
        reason: "grab was abandoned or released before planning; nothing is imported",
      };
    // A same-path upgrade (a PROPER keeps its file name): the executor never overwrites, so the
    // superseded file goes to the recycle bin first and is restored when the import does not complete.
    const recycledInPlace = await this.#recycleSamePathUpgrades(grab, mappings, opts, resumePlan);
    let restoreInPlace = recycledInPlace.length > 0;
    try {
      const plan =
        resumePlan ??
        (await planImport({
          files: [
            ...mappings.map((m) => ({
              sourcePath: m.sourcePath,
              targetPath: m.targetPath,
              role: "media" as const,
            })),
            ...sidecarPlans.map(({ sourcePath, targetPath }) => ({ sourcePath, targetPath })),
          ],
          authorizeProbe: this.deps.filesystemWriteCapability,
          policy:
            opts.allowDestructive === false
              ? { ...this.deps.importPolicy, allowMove: false }
              : this.deps.importPolicy,
          preserveSource,
          correlationId: grab.correlation_id,
        }));
      const executor = new ImportExecutor(this.deps.db, {
        authorizeWrite: this.deps.filesystemWriteCapability,
        verifyTarget: verifyImportTarget,
        capturePlacementIdentity: true,
        ...(this.deps.dialect ? { dialect: this.deps.dialect } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!resumePlan) {
        try {
          await executor.createPlan(plan, async (transaction) => {
            const trx = transaction as unknown as Db;
            await opts.assertActive?.(trx);
            await assertMappingCurrent(trx);
            await assertVideoUpgradePlanAllowed(trx, grab, mappings);
            await prepareVideoUpgradeHistory(trx, grab, plan, mappings, opts.assertActive);
            const bound = await trx
              .updateTable("grabs")
              .set({ import_plan_id: plan.id })
              .where("id", "=", grab.id)
              .where("status", "<>", "abandoned")
              .executeTakeFirst();
            if (Number(bound.numUpdatedRows) !== 1)
              throw new Error("Import grab changed before plan preparation");
            await opts.assertActive?.(trx);
          });
        } catch (error) {
          if (isVideoUpgradeProtectionConflict(error))
            return {
              status: "needs_review",
              planId: null,
              importedFiles: [],
              replacedFiles: [],
              reason: error instanceof Error ? error.message : "Upgrade protection requires review",
            };
          throw error;
        }
      }
      const report = await executor.execute(plan.id);
      if (report.status !== "completed" && opts.signal?.aborted) {
        // The job stopped (deploy, cancel, timeout): the journal stays resumable, never failed.
        await markImportInterrupted(this.deps.db, plan.id, report.reason ?? "the import job stopped");
        opts.signal.throwIfAborted();
      }

      if (report.status !== "completed") {
        await this.deps.events.append("import.blocked", {
          correlationId: grab.correlation_id,
          ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
          payload: { planId: plan.id, status: report.status, reason: report.reason },
        });
        return {
          status: report.status === "needs_review" ? "needs_review" : "failed",
          planId: plan.id,
          importedFiles: [],
          replacedFiles: [],
          reason: report.reason ?? null,
          ...(report.status === "needs_review" ? {} : { retryable: true as const }),
        };
      }
      restoreInPlace = false;

      await reconcileImportedFiles(this.deps.db, plan.id);

      // link inventory to domain + upgrade replacement (recycle old files only AFTER success)
      const replaced: string[] = [];
      for (const mapping of mappings) {
        await mapping.assertCurrent?.(this.deps.db);
        const asset = await this.#files.getByPath(mapping.targetPath);
        if (asset) {
          await this.deps.db
            .updateTable("file_assets")
            .set({
              import_quality: mapping.quality,
              import_revision: JSON.stringify(releaseRevision(parsedGrab)),
            })
            .where("id", "=", asset.id)
            .execute();
          // A fresh import (also a same-path upgrade) supersedes an operator quality correction.
          await this.deps.db
            .deleteFrom("file_quality_overrides")
            .where("file_asset_id", "=", asset.id)
            .execute();
          await mapping.attach(asset.id);
        }
        for (const oldPath of mapping.replaces) {
          if (oldPath === mapping.targetPath) {
            // recycled before placement; its inventory row now describes the new file at this path
            if (recycledInPlace.some((item) => item.path === oldPath)) replaced.push(oldPath);
            await observeVideoRetirement(
              this.deps.db,
              grab.id,
              plan.id,
              oldPath,
              "same_target",
              opts.assertActive
            );
            continue;
          }
          // defensive half of the race guard: never recycle a file an external processor owns
          const held = await this.#files.getByPath(oldPath);
          if (held?.post_processing_until && held.post_processing_until > new Date().toISOString()) {
            await this.deps.events.append("upgrade.replace.held", {
              resourceRef: grab.resource_ref,
              payload: { path: oldPath, heldUntil: held.post_processing_until },
            });
            await observeVideoRetirement(
              this.deps.db,
              grab.id,
              plan.id,
              oldPath,
              "held",
              opts.assertActive
            );
            continue; // old file stays; the integrity scan reconciles once the hold clears
          }
          // C1/B6 deny-all/Safe-Mode gate: recycling the superseded file is DESTRUCTIVE. When the
          // mutation guard disallows destructive ops (Safe Mode / Observe), keep the old file in place
          // and flag it for reconciliation — the new file still imported, but nothing is recycled.
          if (opts.allowDestructive === false) {
            await this.deps.events.append("upgrade.replace.suppressed", {
              ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
              payload: {
                path: oldPath,
                reason: "destructive automation disabled (safe mode / observe) — old file kept",
              },
            });
            await observeVideoRetirement(
              this.deps.db,
              grab.id,
              plan.id,
              oldPath,
              "suppressed",
              opts.assertActive
            );
            continue; // old file remains the truth; not recycled
          }
          // FS↔DB truth (R3): the old file is removed ONLY through the recycle bin, and the DB is
          // rewritten to reflect its removal ONLY after that filesystem mutation actually succeeds.
          // A swallowed recycle failure here would orphan the old file on disk while the DB claimed it
          // gone. The recycle bin is the sole safe removal path — with none configured, we cannot
          // remove the file, so we must not claim we did.
          if (!this.deps.recycleBin) {
            await this.deps.events.append("upgrade.replace.reconciliation_required", {
              ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
              payload: {
                path: oldPath,
                reason: "no recycle bin configured — old file left in place",
              },
            });
            await observeVideoRetirement(
              this.deps.db,
              grab.id,
              plan.id,
              oldPath,
              "reconciliation_required",
              opts.assertActive
            );
            continue; // old file remains the truth; keep its domain mappings intact
          }
          try {
            await this.deps.recycleBin.recycleFile(
              oldPath,
              `replaced by upgrade: ${grab.release_title}`
            );
          } catch (err) {
            // Recycling failed (permission/IO/verification): the old file is STILL on disk. Do NOT
            // delete its mappings or mark it missing — that would desync the DB from the filesystem.
            // Flag it; the integrity scan retries the recycle once the underlying condition clears.
            await this.deps.events.append("upgrade.replace.reconciliation_required", {
              ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
              payload: { path: oldPath, reason: err instanceof Error ? err.message : String(err) },
            });
            await observeVideoRetirement(
              this.deps.db,
              grab.id,
              plan.id,
              oldPath,
              "reconciliation_required",
              opts.assertActive
            );
            continue; // old file remains the truth; keep its domain mappings intact
          }
          const oldAsset = await this.#files.getByPath(oldPath);
          if (oldAsset) {
            await this.deps.db
              .deleteFrom("movie_edition_files")
              .where("file_asset_id", "=", oldAsset.id)
              .execute();
            await this.deps.db
              .deleteFrom("episode_file_mappings")
              .where("file_asset_id", "=", oldAsset.id)
              .execute();
            await this.#files.markMissing(oldAsset.id);
          }
          replaced.push(oldPath);
          await observeVideoRetirement(
            this.deps.db,
            grab.id,
            plan.id,
            oldPath,
            "retired",
            opts.assertActive
          );
        }
      }

      if (/^(movie|episode|season|seasons|series):/.test(grab.resource_ref)) {
        const finalization = await finalizeVideoUpgradeHistory(this.deps.db, grab.id, plan, {
          liveCompleted: true,
          importedPaths: mappings.map((mapping) => mapping.targetPath),
          replacedPaths: replaced,
          ...(opts.assertActive ? { assertActive: opts.assertActive } : {}),
        });
        if (!finalization.completed)
          return {
            status: "needs_review",
            planId: plan.id,
            importedFiles: mappings.map((mapping) => mapping.targetPath),
            replacedFiles: replaced,
            reason: "recorded import metadata requires review",
          };
        for (const event of finalization.events) await this.deps.events.publishCommitted(event);
      } else {
        await recordGrabImportCompletion(
          this.deps.db,
          grab.id,
          plan.id,
          mappings.map((m) => m.targetPath),
          opts.assertActive
        );
        await this.deps.events.append("import.completed", {
          correlationId: grab.correlation_id,
          ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
          payload: { planId: plan.id, files: mappings.map((m) => m.targetPath), replaced },
        });
      }

      if (prepared?.staged) {
        try {
          await prepared.cleanup();
        } catch (error) {
          // The target files are already journaled and verified. Never roll them back or touch the
          // original archive because staging cleanup failed; expose the residual for reconciliation.
          await this.deps.events.append("unpack.cleanup_reconciliation_required", {
            correlationId: grab.correlation_id,
            ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
            payload: {
              grabId: grab.id,
              reason: error instanceof Error ? error.message : String(error),
              sourcePreserved: true,
            },
          });
        }
      }

      return {
        status: "imported",
        planId: plan.id,
        importedFiles: mappings.map((m) => m.targetPath),
        replacedFiles: replaced,
        reason: null,
      };
    } finally {
      // a stopped job resumes its journal, which expects the recycled file's path to stay free
      if (restoreInPlace && !opts.signal?.aborted)
        await this.#restoreSamePathUpgrades(grab, recycledInPlace);
    }
  }

  /**
   * The grab's own video import journal when its execution did not finish: interrupted (a stopped
   * job) or failed (the executor re-runs a failed journal, skipping the steps it already did).
   */
  async #resumableVideoPlan(grab: GrabsTable): Promise<ImportPlan | null> {
    if (!grab.import_plan_id) return null;
    const row = await this.deps.db
      .selectFrom("import_plans")
      .select(["status", "error", "plan"])
      .where("id", "=", grab.import_plan_id)
      .executeTakeFirst();
    const resumable =
      row?.status === "planned" ||
      row?.status === "executing" ||
      row?.status === "failed" ||
      (row?.status === "needs_review" && (row.error ?? "").startsWith(INTERRUPTED_EXECUTION));
    if (!row || !resumable) return null;
    try {
      const plan = JSON.parse(row.plan) as ImportPlan;
      return plan.id === grab.import_plan_id &&
        Array.isArray(plan.files) &&
        plan.files.some((file) => file.role === "media")
        ? plan
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Recycle each existing file a mapping replaces at its own target path (same-path upgrade). A
   * resumed journal that already started placing a target owns what is there now. A target that an
   * earlier, stopped attempt of this grab already recycled is taken over, so this attempt restores
   * it on failure and reports it as replaced on success.
   */
  async #recycleSamePathUpgrades(
    grab: GrabsTable,
    mappings: VideoImportMapping[],
    opts: { allowDestructive?: boolean },
    resumePlan: ImportPlan | null
  ): Promise<{ path: string; itemId: string }[]> {
    const recycled: { path: string; itemId: string }[] = [];
    if (opts.allowDestructive === false || !this.deps.recycleBin) return recycled;
    const placing = resumePlan
      ? new Set(
          (
            await this.deps.db
              .selectFrom("file_operations")
              .select("target_path")
              .where("plan_id", "=", resumePlan.id)
              .where("kind", "in", ["hardlink", "reflink", "place"])
              .where("state", "in", ["in_progress", "done", "needs_review"])
              .execute()
          ).map((row) => row.target_path)
        )
      : new Set<string | null>();
    const reason = `replaced by upgrade: ${grab.release_title}`;
    for (const mapping of mappings) {
      if (!mapping.replaces.includes(mapping.targetPath)) continue;
      const current = await fsp.lstat(mapping.targetPath).catch(() => null);
      if (!current) {
        const earlier = await this.deps.db
          .selectFrom("recycle_items")
          .select("id")
          .where("original_path", "=", mapping.targetPath)
          .where("reason", "=", reason)
          .where("restored_at", "is", null)
          .where("purged_at", "is", null)
          .orderBy("deleted_at", "desc")
          .executeTakeFirst();
        if (earlier) recycled.push({ path: mapping.targetPath, itemId: earlier.id });
        continue;
      }
      if (placing.has(mapping.targetPath) || !current.isFile()) continue;
      const held = await this.#files.getByPath(mapping.targetPath);
      if (held?.post_processing_until && held.post_processing_until > new Date().toISOString())
        continue; // the held file stays; planning reports the collision for review
      try {
        const item = await this.deps.recycleBin.recycleFile(mapping.targetPath, reason);
        recycled.push({ path: mapping.targetPath, itemId: item.id });
      } catch (err) {
        await this.deps.events.append("upgrade.replace.reconciliation_required", {
          ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
          payload: { path: mapping.targetPath, reason: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    return recycled;
  }

  /** The import did not complete: put each file recycled for a same-path upgrade back. */
  async #restoreSamePathUpgrades(
    grab: GrabsTable,
    recycled: { path: string; itemId: string }[]
  ): Promise<void> {
    for (const item of recycled) {
      try {
        if (!this.deps.recycleBin?.restore) throw new Error("the recycle bin cannot restore files");
        await this.deps.recycleBin.restore(item.itemId);
      } catch (err) {
        await this.deps.events.append("upgrade.replace.reconciliation_required", {
          ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
          payload: {
            path: item.path,
            reason: `the upgrade did not complete and the replaced file stays in the recycle bin: ${err instanceof Error ? err.message : String(err)}`,
          },
        });
      }
    }
  }

  async #isSeedingSource(grab: GrabsTable): Promise<boolean> {
    // A torrent grab keeps its source while the seed contract exists. Without one (an adopted intent
    // or an interrupted dispatch) the source is kept unless its client is proven not to seed.
    if (await this.#seedContracts.getByGrab(grab.id)) return true;
    if (!grab.download_client_id) return false;
    let protocol: string | null;
    try {
      protocol = await this.deps.clientRouter.protocolOf(grab.download_client_id);
    } catch {
      protocol = null;
    }
    return protocol !== "usenet" && protocol !== "direct";
  }

  async #holdPathImport(
    grab: GrabsTable,
    code: string,
    opts: {
      signal?: AbortSignal;
      assertActive?: (transaction?: Db) => Promise<void>;
    }
  ): Promise<ImportResult> {
    opts.signal?.throwIfAborted();
    const reason = `${IMPORT_PATH_BLOCKED_PREFIX} ${code}`;
    await this.deps.db.transaction().execute(async (trx) => {
      await opts.assertActive?.(trx);
      await trx
        .updateTable("grabs")
        .set({ failure_reason: `${reason}: ${nowIso()}` })
        .where("id", "=", grab.id)
        .where("status", "=", grab.status)
        .where("status", "not in", ["abandoned", "imported"])
        .execute();
      await opts.assertActive?.(trx);
    });
    return { status: "needs_review", planId: null, importedFiles: [], replacedFiles: [], reason };
  }

  /** End an import that kept failing: the grab fails and its exact release is blocklisted. */
  async failGrabImport(grabId: string, reason: string): Promise<void> {
    const grab = await this.deps.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirst();
    if (grab?.status === "completed") await this.#markGrabFailed(grab, reason);
  }

  async #markGrabFailed(grab: GrabsTable, reason: string): Promise<void> {
    await this.deps.db
      .updateTable("grabs")
      .set({ status: "failed", failure_reason: `import_failure: ${reason}` })
      .where("id", "=", grab.id)
      .execute();
    await this.deps.events.append("import.failed", {
      correlationId: grab.correlation_id,
      ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
      payload: { reason },
    });
  }
}

class LiveGrabSlotOccupiedError extends Error {}

/** One bounded SQL-only critical section for every writer entering grab(). No external IO or
 * remote dispatch occurs under this lock, and intent-specific book/audio parent locks stay intact.
 */
async function withGrabAdmissionLock<T>(
  db: Db,
  write: (transaction: Db) => Promise<T>
): Promise<T> {
  const apply = async (trx: Db) => {
    const key = "acquisition.grab-admission";
    await trx
      .insertInto("app_settings")
      .values({ key, value: "1", updated_at: nowIso() })
      .onConflict((conflict) => conflict.column("key").doNothing())
      .execute();
    await trx
      .updateTable("app_settings")
      .set({ value: sql.ref("value") })
      .where("key", "=", key)
      .execute();
    return write(trx);
  };
  return db.isTransaction ? apply(db) : db.transaction().execute(apply);
}

async function collectMediaFiles(rootPath: string): Promise<{ path: string; size: number }[]> {
  const stat = await fsp.lstat(rootPath);
  if (stat.isFile()) {
    return MEDIA_EXTENSIONS.has(path.extname(rootPath).toLowerCase())
      ? [{ path: rootPath, size: stat.size }]
      : [];
  }
  if (!stat.isDirectory()) throw new Error("Unsupported download source");
  const out: { path: string; size: number }[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) throw new Error("Download source exceeds bounded inventory depth");
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && MEDIA_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        const s = await fsp.lstat(full);
        if (!/\bsample\b/i.test(entry.name)) out.push({ path: full, size: s.size });
      }
    }
  };
  await walk(rootPath, 0);
  return out;
}

/**
 * EVERY file in the payload, regardless of extension. The §30 payload gate must see the whole payload:
 * scanning only recognised media would miss precisely the unexpected file it exists to catch.
 */
async function collectAllPayloadFiles(rootPath: string, strict = false): Promise<string[]> {
  const stat = await fsp.lstat(rootPath).catch(() => null);
  if (!stat) return [];
  if (stat.isFile()) return [rootPath];
  if (!stat.isDirectory()) return [];
  const out: string[] = [];
  let scannedEntries = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6 || out.length >= 5000) {
      if (strict) throw new Error("Audio payload exceeds the bounded complete source inventory");
      return;
    }
    const entries = strict
      ? await fsp.opendir(dir)
      : await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for await (const entry of entries) {
      if (strict && ++scannedEntries > 6000)
        throw new Error("Audio payload exceeds the bounded complete source inventory");
      if (out.length >= 5000) {
        if (strict) throw new Error("Audio payload exceeds the bounded complete source inventory");
        return;
      }
      const full = path.join(dir, entry.name);
      // a link is never followed here — it is not part of the payload's own bytes
      if (entry.isSymbolicLink()) {
        if (strict) throw new Error("Audio payload contains an unreviewed symbolic link");
        continue;
      }
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile()) out.push(full);
      else if (strict) throw new Error("Audio payload contains an unsupported filesystem object");
    }
  };
  await walk(rootPath, 0);
  return out;
}

async function collectContainedPayloadFiles(
  rootPath: string,
  registeredRoot: string,
  strict = false
): Promise<string[]> {
  const files = await collectAllPayloadFiles(rootPath, strict);
  const contained: string[] = [];
  for (const file of files) {
    const resolved = await containExistingPath(registeredRoot, file);
    if (!resolved) throw new Error("completed payload escaped its registered download root");
    contained.push(resolved);
  }
  return contained;
}

async function collectSidecarFiles(rootPath: string): Promise<string[]> {
  const stat = await fsp.lstat(rootPath).catch(() => null);
  if (!stat || stat.isFile() || !stat.isDirectory()) return [];
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile()) {
        const kind = classifySidecar(entry.name).kind;
        if (kind === "subtitle" || kind === "nfo") out.push(full);
      }
    }
  };
  await walk(rootPath, 0);
  return out;
}

function sanitizeFileStem(name: string): string {
  return name.replace(/[/\\?%*:|"<>]/g, "_").slice(0, 150);
}

/**
 * Deterministic grab idempotency key (R4). Same target (resource + representation slot) + same
 * release identity (infohash when known, else normalized title) ⇒ same key ⇒ a retry adopts the
 * existing intent instead of starting a duplicate download. A DIFFERENT release for the same target
 * (an upgrade) yields a different key, so upgrades are never blocked.
 */
export function grabIdempotencyKey(
  resourceRef: string,
  representationTag: string | null,
  releaseIdentity: string
): string {
  const normalizedRelease = releaseIdentity.trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha1")
    .update(`${resourceRef}|${representationTag ?? ""}|${normalizedRelease}`)
    .digest("hex");
}

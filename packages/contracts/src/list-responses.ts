import type { ApiMessageDescriptor } from "./core.js";

export interface AcquisitionSourceView {
  key: string;
  kind: string;
  displayName: string;
  displayNameMessage?: ApiMessageDescriptor | undefined;
  resourceKinds?: readonly string[] | undefined;
  available: boolean;
  reason: string | null;
  reasonMessage?: ApiMessageDescriptor | undefined;
}
export interface CollectionAcquisitionPreview {
  collectionId: string;
  monitored: boolean;
  monitorMode: "all" | "future-only" | "none";
  wouldQueue: number;
  blocked: number;
  unsupported: number;
  statuses: {
    resourceRef: string;
    title: string;
    status: "available" | "would_queue" | "blocked" | "not_monitored" | "not_supported";
    reason?: string | undefined;
    reasonMessage?: ApiMessageDescriptor | undefined;
  }[];
}

/** Shared v1 list/detail response projections. Keep wire field names unchanged. */
export interface NamedProfilesResponse {
  profiles: Array<{ id: string; name: string; isDefault?: boolean }>;
}
export interface RootFoldersResponse {
  /** VI061: free/total bytes are null when the root cannot be read; absent on older servers. */
  rootFolders: Array<{ id: string; label: string; domain?: string; created_at?: string; freeBytes?: number | null; totalBytes?: number | null }>;
}
export interface AudiobookChapter {
  idx: number;
  title: string;
  startSeconds: number;
  endSeconds: number | null;
  locked: boolean;
  source: string;
  provenance?: string | null;
}
export interface AudiobookMonitoringSnapshot {
  edition: boolean;
  work: boolean;
  author: boolean;
  effective: boolean;
}
export interface AudiobookEditionAggregate {
  identityId: string;
  workIdentityId: string;
  title: string;
  author: string | null;
  seriesName: string | null;
  seriesPosition: number | null;
  subtitle: string | null;
  publisher: string | null;
  publicationDate: string | null;
  narrators: string[];
  language: string | null;
  abridged: number | null;
  posterUrl: string | null;
  totalDurationSeconds: number | null;
  chapters: AudiobookChapter[];
}
export interface AudiobookDetailResponse {
  edition: AudiobookEditionAggregate;
  monitoring: AudiobookMonitoringSnapshot | null;
  /** SN106: the same work also has book editions in the library (its Book page). */
  alsoAsBook?: { workId: string } | null;
  /** OM051: every edition of this work when there is more than one (else empty). */
  versions?: AudiobookVersion[];
}

export interface AudiobookVersion {
  identityId: string;
  subtitle: string | null;
  narrators: string[];
  durationSeconds: number | null;
  /** null = unknown */
  abridged: boolean | null;
  year: number | null;
  language: string | null;
  monitored: boolean;
}

export interface RootMoveTransfer {
  mode: "rename" | "copy" | "unknown";
  requiredBytes: number | null;
  availableBytes: number | null;
  supported: boolean;
  reason:
    | "incomplete-preview"
    | "linux-required"
    | "unsupported-filesystem"
    | "observation-unavailable"
    | null;
}

export interface CreatorRow {
  posterUrl?: string | null;
  backdropUrl?: string | null;
  sizeBytes?: number | null;
  identity_id: string;
  provider: string;
  provider_channel_id: string;
  name: string;
  handle: string | null;
  description: string | null;
  monitored: number;
  representation_profile_id: string | null;
}

export interface CreatorMediaRow {
  posterUrl?: string | null;
  sizeBytes?: number | null;
  identity_id: string;
  creator_identity_id: string | null;
  provider: string;
  provider_media_id: string;
  title: string;
  url: string;
  content_kind: string;
  live_status: string | null;
  published_at: string | null;
  duration_seconds: number | null;
  description: string | null;
  language: string | null;
  monitored: number;
  wanted: number;
  file_asset_id: string | null;
}

export interface Membership {
  source_id: string;
  source_kind: string;
  observed_at: string;
  removed_at: string | null;
}

export interface PolicyExplanation {
  sourceId: string;
  sourceKind: string;
  label?: string;
  action: string;
  reason: string;
}

/** OM116 — the policy facts of the source that decided an item's action, for a one-line summary. */
export interface CreatorPolicyFacts {
  futureMode: string;
  initialHistory: { kind: string; count?: number; sinceDate?: string };
  contentKinds?: Partial<Record<string, string>>;
  filter?: {
    sinceDate?: string;
    minDurationSeconds?: number;
    maxDurationSeconds?: number;
    excludeLive?: boolean;
    language?: string;
    contentKinds?: string[];
  };
  upgrades?: "off" | "on";
  retention?: { keepLatest: number | null; maxAgeDays: number | null };
}

export interface MediaDetailResponse {
  media: CreatorMediaRow;
  memberships: Membership[];
  effectivePolicy: {
    action: string;
    decidedBySourceId: string | null;
    explanation: PolicyExplanation[];
  };
  /** Optional for older servers; null when no source decided. */
  decidingPolicy?: { sourceLabel: string | null; policy: CreatorPolicyFacts } | null;
  failure: {
    kind: string;
    permanent: number;
    attempts: number;
    last_error: string | null;
    next_retry_at: string | null;
  } | null;
  snapshots: {
    id: string;
    selected_format: string | null;
    extractor_version: string | null;
    policy_version: string | null;
    captured_at: string;
  }[];
}

/** Durable grabs still needing transport, reconciliation or import work. */
export const ACTIVE_GRAB_STATUSES = ["pending", "dispatching", "dispatch_unknown", "sent", "downloading", "completed", "reconciliation_required"] as const;

export interface DownloadListResponse {
  downloads: DownloadRow[];
  total: number;
  nextCursor: string | null;
  /** VI019: active lists only — when the next automatic search round is scheduled (null when off). */
  nextSearchAt?: string | null;
}

export interface DownloadRow {
  id: string;
  title: string;
  status: string;
  progress: number | null;
  failureReason: string | null;
  grabbedAt: string;
  downloadClientId: string | null;
  externalClientJobId: string | null;
  resourceRef: string | null;
  /** The title's own page (movie or series), when the ref resolves to one. Optional for older servers. */
  resourceHref?: string | null;
  completedAt: string | null;
  correlationId: string;
  /** VI008: the linked title's poster (artwork proxy path), when there is one. */
  posterUrl?: string | null;
  /** VI014: an import plan was made for the finished download (the "checked" phase). */
  importPlanned?: boolean;
  /**
   * OP032 / OP033 / OP037: what the download client last reported for this grab; null when no
   * observation pass has seen it. Optional for older servers.
   */
  transfer?: DownloadRowTransfer | null;
  /** OP032: the seed ratio the grab's indexer asks for, when one is configured. */
  seedRatioGoal?: number | null;
  /**
   * OP035: an active grab whose target already has a present file is an upgrade; from = the best
   * known quality of that file, to = the release's parsed quality; null = unknown ("onbekend").
   * Absent when the grab is not an upgrade or the domain cannot tell (see grabUpgrades.ts).
   */
  upgrade?: DownloadRowUpgrade | null;
  /** OP125: a job the client reports as queued — its place and expected start (null = unknown). */
  queue?: DownloadRowQueue | null;
  /** OP039 / OP063: where the import journal placed the grab's files; null = no import plan. */
  importOutcome?: DownloadRowImport | null;
  /** OP045: the indexer the release came from; null = none (adopted) or since removed. */
  indexerName?: string | null;
  /** OP045: when the indexer says the release was published; null = not recorded. */
  releasePublishedAt?: string | null;
  /** OP034: current canonical title-folder policy; no filename or import authority is implied. */
  plannedDestination?: DownloadRowDestination | null;
  /** OP059: a fresh, explicitly native upstream category observation, never labels. */
  categoryDrift?: DownloadRowCategoryDrift | null;
}

export interface DownloadRowDestination {
  state: "planned" | "unknown";
  scope: "title-folder";
  rootLabel: string | null;
  relativeFolder: string | null;
  source: "current-canonical-policy" | null;
  reason: "unsupported-domain" | "multi-target" | "slot-unbound" | "root-unavailable" | "naming-unknown" | "configuration-changed" | null;
}

export interface DownloadRowCategoryDrift {
  state: "match" | "changed" | "unknown";
  expected: string | null;
  reported: string | null;
  observedAt: string | null;
  reason: "not-reported" | "identity-unproven" | "stale" | "client-unhealthy" | "configuration-changed" | null;
}

export interface DownloadRowQueue {
  /** 1 = next to start, among the jobs the client reports as queued; null = the client gives no order */
  position: number | null;
  /** seconds until it is expected to start; null = cannot be computed defensibly ("onbekend") */
  expectedStartSeconds: number | null;
}

export interface DownloadRowImport {
  /** the import plan's journal status (planned, executing, completed, failed, needs_review, …) */
  planStatus: string;
  /** media files in the plan (the list below is capped) */
  totalFiles: number;
  files: {
    path: string;
    sizeBytes: number | null;
    /** the strategy the plan chose for this file; null = not recorded */
    mode: "hardlink" | "reflink" | "copy" | "move" | null;
    /** a journaled placing step for this target finished */
    placed: boolean;
  }[];
}

export interface DownloadRowUpgrade {
  from: string | null;
  to: string | null;
}

export interface DownloadRowTransfer {
  state: ObservedJob["state"];
  sizeBytes: number | null;
  downloadedBytes: number | null;
  ratio: number | null;
  seeding: boolean;
  lastSeenAt: string;
  /** OP038: the client's own error text for this job; null = none reported. Optional for older servers. */
  errorMessage?: string | null;
  /** OP038: the tracker status the client reports; null = none reported. */
  trackerState?: string | null;
}

export interface ObservedJob {
  id: string;
  clientId: string;
  externalId: string;
  name: string;
  state: "queued" | "downloading" | "paused" | "completed" | "failed";
  progress: number;
  sizeBytes: number | null;
  ratio: number | null;
  seeding: boolean;
  category: string | null;
  ownership: "mediarr" | "donor" | "unknown";
  grabId: string | null;
  lastSeenAt: string;
  errorMessage: string | null;
  downloadedBytes: number | null;
  uploadedBytes: number | null;
  tags: string[];
  savePath: string | null;
  contentPath: string | null;
  firstSeenAt: string;
  goneAt: string | null;
}

export interface ObservedResponse {
  jobs: ObservedJob[];
  total: number;
  counts: {
    byClient: Record<string, number>;
    byState: Record<string, number>;
    byOwnership: Record<string, number>;
  };
  observedAt: string | null;
}

export interface ClientHealth {
  state: "untested" | "healthy" | "failed";
  version: string | null;
  lastTestAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  jobCount: number | null;
}

export interface ClientRow {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  host: string | null;
  port: number | null;
  category: string | null;
  health: ClientHealth;
  /** OP056: the verdict of the last path check; absent on older servers, null when never checked. */
  lastPathCheck?: ClientPathCheckSummary | null;
  /** VI011: total reported download speed per observation over the last 15 minutes, oldest first */
  throughput?: { at: string; bps: number | null }[];
  reportedStorage?: ClientReportedStorage;
  capabilities?: Record<string, unknown> | null;
}

/** Client API evidence for configured default folders; custom job/category overrides are outside scope. */
export interface ClientReportedStorage {
  source: "client-api";
  scope: "configured-default-folders";
  state: "reported" | "unknown";
  reason: "unsupported" | "not-reported" | "stale" | "client-unhealthy" | "configuration-changed" | "read-failed" | null;
  observedAt: string | null;
  folders: { role: "default-save" | "incomplete" | "complete"; freeBytes: number | null; totalBytes: number | null;
    approximate: boolean; state: "ok" | "low" | "unknown" | "disabled" }[];
  warning: { minFreeBytes: number; enabled: boolean; revision: string };
}

export interface ClientPathCheckSummary {
  verdict: "ok" | "problems" | "no_evidence" | "failed";
  badFolders: number;
  badMappings: number;
  checkedAt: string;
}

export interface MovieListRow {
  id: string;
  title: string;
  year: number | null;
  monitored: boolean;
  hasFile: boolean;
  posterUrl: string | null;
  sizeBytes?: number | null;
  /** FE001: from media-server play states; absent when no enabled server reported this file */
  watchState?: "watched" | "unwatched";
  /** FS014 — table columns; optional for older servers. */
  quality?: string | null;
  profileName?: string | null;
  rootFolder?: string | null;
  addedAt?: string | null;
  /** FS001 — a wanted movie without a file that has not reached its minimum availability yet. */
  notYetAvailable?: { availableFrom: string | null };
  /** FS008 — the enriched runtime in minutes; absent when enrichment has none. */
  runtimeMinutes?: number;
}

export interface SeriesListRow {
  id: string;
  title: string;
  year: number | null;
  monitored: boolean;
  posterUrl: string | null;
  episodeCount: number;
  episodeFileCount: number;
  sizeBytes?: number | null;
  /** FE001: over episodes with a present file; absent when no enabled server reported any */
  watchState?: "watched" | "partial" | "unwatched";
  watchedEpisodeCount?: number;
  /** FE017: present (true) when the series ended per stored status or provider metadata */
  ended?: boolean;
  /** VI017: when the series was added; optional for older servers. */
  addedAt?: string | null;
}

export interface OpenLibraryWorkHit {
  olid: string;
  title: string;
  authors: string[];
  firstPublishYear: number | null;
  coverUrl: string | null;
  isbns: string[];
  subjects: string[];
  languages: string[];
  editionCount: number;
}

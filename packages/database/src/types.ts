/**
 * Kysely table types for the current schema. Timestamps are ISO-8601 UTC strings (TEXT) in BOTH
 * dialects — uniform semantics beats dialect-native types while the repository contract is young;
 * revisit with an ADR if a domain milestone needs native time arithmetic.
 */

import type { Generated, Selectable } from "kysely";
import type { VideoUpgradeAdmissionsTable, VideoUpgradeHistoryTable } from "./video-upgrade-history-types.js";
import type { VideoUpgradeProtectionTable, VideoUpgradeProtectionOperationsTable } from "./video-upgrade-protection-types.js";

export interface UsersTable {
  id: string;
  /** stored lowercase; uniqueness is enforced on the lowercased value in the app layer */
  username: string;
  password_hash: string;
  role: "admin" | "operator" | "user";
  created_at: string;
  updated_at: string;
  disabled_at: string | null;
}

export interface BookIsbnWriteGuardTable {
  id: number;
}

export interface SessionsTable {
  /** SHA-256 hex of the opaque session token; the raw token never touches the database */
  token_hash: string;
  user_id: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
  mfa_verified_at: string | null;
  ip: string | null;
  user_agent: string | null;
}

export interface ApiTokensTable {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  /** JSON array of scope strings, e.g. ["seerr-compat"] — no all-powerful default token */
  scopes: string;
  created_at: string;
  /** Mandatory at runtime; migration 0054 backfills every legacy token. Null is rejected fail-closed. */
  expires_at: string | null;
  last_used_at: string | null;
  /** Paired with the throttled recorded last_used_at; legacy rows remain unknown. */
  last_used_ip: Generated<string | null>;
  revoked_at: string | null;
}

// -- identity graph (migration 0002) --------------------------------------

export type IdentityKind =
  | "movie"
  | "series"
  | "season"
  | "episode"
  | "artist"
  | "album"
  | "author"
  | "work"
  | "comic-series"
  | "comic-issue"
  | "manga-series"
  | "podcast-show"
  | "podcast-episode"
  | "creator"
  | "creator-media"
  | "audiobook-edition"
  | "game"
  | "video-source"
  | "video"
  | "course"
  | "scene"
  | "collection"
  | "periodical"
  | "periodical-issue"
  | "adult-scene"
  | "adult-movie"
  | "adult-studio"
  | "adult-performer";

export interface MediaIdentitiesTable {
  id: string;
  kind: IdentityKind;
  created_at: string;
  updated_at: string;
}

export interface ExternalAliasesTable {
  id: string;
  identity_id: string;
  /** provider key, e.g. "tmdb", "tvdb", "imdb" */
  provider: string;
  /** provider-side namespace, e.g. "movie", "series", "episode" */
  namespace: string;
  value: string;
  confidence: number;
  verified_at: string | null;
  created_at: string;
}

export interface TitleAliasesTable {
  id: string;
  identity_id: string;
  title: string;
  language: string | null;
  region: string | null;
  type: "primary" | "aka" | "scene" | "romanized" | "translated";
  created_at: string;
}

export interface IdentityConflictsTable {
  id: string;
  provider: string;
  namespace: string;
  value: string;
  identity_a: string;
  identity_b: string;
  status: "open" | "resolved";
  resolution: string | null;
  detected_at: string;
  resolved_at: string | null;
}

export interface MetadataFieldsTable {
  identity_id: string;
  field: string;
  /** JSON-encoded value */
  value: string;
  /** provider key or "manual" */
  source_provider: string;
  source_id: string | null;
  fetched_at: string;
  confidence: number;
  /** 0|1 — manual lock; locked fields are never overwritten by provider refreshes */
  locked: number;
  locked_at: string | null;
  stale: number;
}

export interface MetadataFieldCandidatesTable {
  id: string;
  identity_id: string;
  field: string;
  value: string;
  source_provider: string;
  fetched_at: string;
  confidence: number;
}

// -- file inventory ---------------------------------------------------------

export interface FileAssetsTable {
  id: string;
  path: string;
  size_bytes: number;
  mtime: string | null;
  media_info: string | null;
  discovered_at: string;
  verified_at: string | null;
  missing_since: string | null;
  created_at: string;
  updated_at: string;
  device_id: string | null;
  inode: string | null;
  link_count: number | null;
  quick_hash: string | null;
  /** quality decided at import time — upgrade decisions read this, never a filename re-parse */
  import_quality: string | null;
  /** Selected release-title revision at import; null means legacy/unknown provenance. */
  import_revision: string | null;
  /** while set+future, an external post-processor owns this file — upgrades must not replace it */
  post_processing_until: string | null;
}

export interface RenameOperationsTable {
  plan_id: string;
  root_move_token: Generated<string | null>;
  resource_ref: string;
  file_asset_id: string;
  active_file_asset_id: string | null;
  payload: string;
  status: "planned" | "executing" | "metadata_pending" | "completed" | "needs_review" | "cancelled";
  error: string | null;
  actor_id: string | null;
  created_at: string;
  updated_at: string;
}

/** Immutable journal-backed periodical archive completion; never a deletion grant. */
export interface PeriodicalArchivesTable {
  plan_id: string;
  issue_identity_id: string;
  file_asset_id: string;
  target_root_folder_id: string;
  target_root_path: string;
  target_path: string;
  device_id: string;
  inode: string;
  size_bytes: number;
  mtime: string;
  sha256: string;
  completed_at: string;
}

// -- movie aggregate --------------------------------------------------------

export interface MoviesTable {
  identity_id: string;
  title: string;
  sort_title: string;
  year: number | null;
  status: "announced" | "in_production" | "released" | "unknown";
  monitored: number;
  monitor_policy: string | null;
  representation_profile_id: string | null;
  /** Minimum availability gate (migration 0131); new rows `released`, pre-0131 rows `legacy_status`. */
  minimum_availability: Generated<MovieMinimumAvailability>;
  added_at: string;
  updated_at: string;
}

export interface MovieDiaryImportsTable {
  movie_id: string;
  rating_half_stars: number | null;
  watched_date: string | null;
  source_key: string;
  revision: string;
  imported_by: string;
  imported_at: string;
}

export interface ReaderItemBindingsTable {
  integration_id: string;
  file_asset_id: string;
  remote_item_id: string;
  account_id: string;
  config_revision: string;
  source_revision: string;
  created_at: string;
  updated_at: string;
}
export type MusicPlayCountBindingsTable = ReaderItemBindingsTable;

export interface MusicPlayCountObservationsTable {
  integration_id: string;
  file_asset_id: string;
  binding_revision: string;
  source_db_revision: string;
  play_count: number | string | null;
  count_evidence: string;
  last_played_at: string | null;
  observed_at: string;
}

export interface MusicManagedPlaylistsTable {
  id: string;
  integration_id: string | null;
  template: string;
  scope_json: string;
  title: string;
  actor_user_id: string;
  revision: string;
  config_revision: string;
  account_id: string;
  remote_playlist_id: string | null;
  ownership_json: string | null;
  status: string;
  auto_enabled: Generated<number>;
  policy_revision: string;
  created_at: string;
  updated_at: string;
}

export interface MusicPlaylistOperationsTable {
  id: string;
  playlist_id: string;
  actor_user_id: string;
  policy_revision: string;
  expected_playlist_revision: string;
  config_revision: string;
  selection_json: string;
  native_before_json: string | null;
  native_after_json: string | null;
  status: string;
  phase: string;
  job_id: string | null;
  reason_code: string | null;
  created_at: string;
  updated_at: string;
  dispatched_at: string | null;
  completed_at: string | null;
}

export interface ComicIssueCreatorObservationsTable {
  issue_identity_id: string;
  source_kind: "comicinfo" | "comicvine";
  file_asset_id: string | null;
  source_revision: string;
  source_binding: string;
  state: "known" | "empty" | "unreadable" | "unsupported";
  observed_at: string;
}

export interface ComicIssueCreatorLabelsTable {
  issue_identity_id: string;
  source_kind: "comicinfo" | "comicvine";
  role: "writer" | "penciller";
  label_key: string;
  label: string;
}

/**
 * `legacy_status` (owner decision 2026-10-28, DECISION_LOG): rows that existed before migration
 * 0131 keep the previous rule — Wanted uses the status rule, Hunts and RSS are not gated. New
 * movies default to the Radarr `released` rule.
 */
export type MovieMinimumAvailability = "announced" | "in_cinemas" | "released" | "legacy_status";

/**
 * Operator surface over the failed-grab blocklist (migration 0131). `manual` rows block while
 * `removed_at` is null; `failed_grab` rows clear exactly one failed grab (`grab_id`).
 */
export interface ReleaseBlocklistTable {
  id: string;
  source: "manual" | "failed_grab";
  resource_ref: string;
  release_title: string;
  grab_id: string | null;
  reason: string | null;
  created_at: string;
  created_by: string | null;
  removed_at: string | null;
  removed_by: string | null;
  /** OP088 (0216): when a temporary manual block stops blocking; null = until removed. */
  expires_at?: string | null;
}

// -- first-class movie/series/anime collections (migration 0071) -----------

export type MediaCollectionDomain = "movie" | "series" | "anime";
export type MediaCollectionMonitorMode = "all" | "future-only" | "none";

export interface MediaCollectionsTable {
  identity_id: string;
  /** Monotonic write fence for collection configuration, membership and recovery mutations. */
  revision: number;
  domain: MediaCollectionDomain;
  title: string;
  sort_title: string;
  description: string | null;
  provider: string | null;
  external_ref: string | null;
  monitored: number;
  monitor_mode: MediaCollectionMonitorMode;
  policy: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  deleted_by: string | null;
  last_refresh_at: string | null;
  last_refresh_error: string | null;
}

export interface MediaCollectionMembersTable {
  id: string;
  collection_identity_id: string;
  position: number;
  resource_ref: string;
  member_identity_id: string | null;
  title: string;
  year: number | null;
  created_at: string;
  updated_at: string;
}

export type MediaCollectionChangeOperation =
  "update" | "members" | "refresh" | "delete" | "restore";

export interface MediaCollectionChangesTable {
  id: string;
  collection_identity_id: string;
  operation: MediaCollectionChangeOperation;
  before_collection: string;
  before_members: string;
  created_at: string;
  created_by: string | null;
  undone_at: string | null;
  undone_by: string | null;
}

export interface MovieEditionsTable {
  id: string;
  movie_identity_id: string;
  /** null = default/theatrical edition */
  name: string | null;
  is_default: number;
  created_at: string;
}

export interface MovieEditionFilesTable {
  edition_id: string;
  file_asset_id: string;
}

// -- series aggregate -------------------------------------------------------

export interface SeriesTable {
  identity_id: string;
  title: string;
  sort_title: string;
  year: number | null;
  status: "continuing" | "ended" | "upcoming" | "unknown";
  monitored: number;
  monitor_policy: string | null;
  representation_profile_id: string | null;
  added_at: string;
  updated_at: string;
}

export interface SeasonsTable {
  id: string;
  series_identity_id: string;
  season_number: number;
  monitored: number;
}

export interface EpisodesTable {
  identity_id: string;
  series_identity_id: string;
  season_number: number;
  episode_number: number;
  absolute_number: number | null;
  title: string | null;
  air_date: string | null;
  monitored: number;
  updated_at: string;
}

export interface EpisodeFileMappingsTable {
  episode_identity_id: string;
  file_asset_id: string;
}

// -- jobs / events / outbox (migration 0003) --------------------------------

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface JobsTable {
  id: string;
  type: string;
  status: JobStatus;
  priority: number;
  resource_ref: string | null;
  payload: string;
  idempotency_key: string | null;
  attempt: number;
  max_attempts: number;
  backoff_base_ms: number;
  run_at: string;
  timeout_ms: number | null;
  queued_at: string;
  started_at: string | null;
  finished_at: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  worker_id: string | null;
  cancel_requested: number;
  parent_job_id: string | null;
  progress_current: number | null;
  progress_total: number | null;
  progress_unit: string | null;
  phase: string | null;
  result: string | null;
  error: string | null;
  correlation_id: string;
  workload: string | null;
  waiting_reason: string | null;
  execution_generation: number;
  /** SN098: the signed-in person whose action created the job; null = the system (0149). */
  actor_user_id?: string | null | undefined;
}

export interface ResourceLeasesTable {
  id: string;
  job_id: string;
  /** Null denotes a legacy or standalone lease; engine claims bind the exact generation. */
  execution_generation: Generated<number | null>;
  workload: string;
  resource_class: string;
  keys: string; // JSON string[]
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
  released_at: string | null;
}

// -- durable feeds + release push (M32) -------------------------------------
export interface FeedCursorsTable {
  id: string;
  last_seen_key: string | null;
  last_pub_at: string | null;
  last_poll_at: string | null;
  last_success_at: string | null;
  gap_detected: number;
  catchup_state: string | null;
  updated_at: string;
}

export interface FeedSeenTable {
  feed_id: string;
  candidate_key: string;
  first_seen_at: string;
}

export interface ReleasePushEventsTable {
  id: string;
  token_id: string | null;
  source: string;
  received_at: string;
  candidate: string;
  candidate_key: string;
  validation: string;
  identity_result: string | null;
  policy_result: string | null;
  accepted: number;
  reason: string | null;
  acquisition_result: string | null;
  dry_run: number;
  correlation_id: string;
  idempotency_key: string | null;
}

// -- unified operations layer (M35) -----------------------------------------
export type AttentionSeverity = "critical" | "warning" | "info";
export type AttentionState = "open" | "snoozed" | "resolved";
export type RuntimeMode = "normal" | "paused" | "maintenance" | "safe" | "drain";

export interface AttentionIncidentsTable {
  id: string;
  fingerprint: string;
  kind: string;
  severity: AttentionSeverity;
  title: string;
  detail: string | null;
  source: string;
  affected: string | null;
  actions: string;
  occurrences: number;
  first_seen_at: string;
  last_seen_at: string;
  state: AttentionState;
  snoozed_until: string | null;
  resolved_at: string | null;
  updated_at: string;
  /** JSON IncidentExplanation; null on incidents recorded before migration 0109 */
  explanation: string | null;
  /** migration 0127: "adult" hides the incident from users outside that privacy scope */
  privacy_scope: Generated<string | null>;
}

export interface ConfigChangesTable {
  id: string;
  area: string;
  actor: string | null;
  before: string;
  after: string;
  reason: string | null;
  config_version: number;
  rollback: string | null;
  status: "planned" | "applied" | "rolled-back";
  created_at: string;
  applied_at: string | null;
}

/** ST004: a settings change prepared during Observe; it applies nothing by itself. */
/** migration 0195 — SN004 per-account presentation preferences (bounded JSON) */
export interface UserPreferencesTable {
  user_id: string;
  key: string;
  value: string;
  updated_at: string;
}

export interface MediaServerCollectionRulesTable {
  id: string; integration_id: string | null; source_kind: string; source_id: string; domain: string;
  library_id: string; title: string; actor_user_id: string; revision: string; config_revision: string;
  policy_revision: string; context_json: string; status: string; remote_collection_id: string | null;
  ownership_json: string | null; auto_enabled: Generated<number>; created_at: string; updated_at: string;
}
export interface MediaServerCollectionOperationsTable {
  id: string; rule_id: string; actor_user_id: string; policy_revision: string; expected_rule_revision: string;
  config_revision: string; source_revision: string; selection_json: string; status: string; phase: string;
  native_before_json: string | null; native_after_json: string | null; job_id: string | null;
  reason_code: string | null; dispatched_at: string | null; completed_at: string | null;
  created_at: string; updated_at: string;
}

export interface TelegramAdminLinksTable {
  target_id: string; actor_user_id: string; telegram_user_id: string; chat_id: string;
  enabled: Generated<number>; revision: string; target_binding: string; webhook_url: string; webhook_secret: string;
  webhook_state: Generated<"pending" | "registered" | "unknown">; created_at: string; updated_at: string;
}
export interface TelegramDownloadActionsTable {
  id: string; nonce_hash: string; target_id: string; actor_user_id: string; link_revision: string;
  incident_id: string; grab_id: string; source_binding: string; action: "retry" | "block";
  state: Generated<"ready" | "queued" | "done" | "refused">; job_id: string | null; reason: string | null;
  created_at: string; expires_at: string; consumed_at: string | null;
}

export interface TraktWatchlistSettingsTable {
  id: string; revision: string; account_uuid: string; link_revision: string; actor_user_id: string;
  incoming_enabled: Generated<number>; outgoing_enabled: Generated<number>; enabled_at: string; updated_at: string;
  movie_source_id: string | null; series_source_id: string | null;
}
export interface TraktWatchlistOperationsTable {
  id: string; settings_revision: string; account_uuid: string; link_revision: string;
  identity_id: string; kind: string; provider_id: string; status: string; job_id: string | null;
  reason_code: string | null; dispatched_at: string | null; completed_at: string | null;
  created_at: string; updated_at: string;
}

export interface ObserveActionIntentsTable {
  id: string; actor_id: string; action_json: string; source_revision: string; revision: string;
  state: "pending" | "applying" | "unknown" | "succeeded" | "refused" | "discarded" | "outdated";
  reason: string | null; created_at: string; updated_at: string; attempted_at: string | null;
}

export interface ConfigDraftsTable {
  id: string;
  actor_id: string | null;
  kind: "quality-profile";
  target_id: string;
  label: string;
  payload: string;
  base_revision: string | null;
  state: "draft" | "applied" | "discarded";
  created_at: string;
  updated_at: string;
  applied_at: string | null;
}

/** FE007: a series on trial; `followed` once the first season was watched and monitoring widened. */
export interface SeriesTrialFollowsTable {
  series_identity_id: string;
  watched_threshold: number;
  state: "trial" | "followed";
  created_at: string;
  created_by: string | null;
  followed_at: string | null;
  last_checked_at: string | null;
  last_error: string | null;
}

/** OP082: one operator-approved, time-boxed extra quality for one search of one item. */
export interface QualityRelaxationsTable {
  id: string;
  resource_ref: string;
  representation_slot: string | null;
  extra_quality: string;
  profile_id: string | null;
  cutoff: string;
  actor_id: string | null;
  status: "pending" | "grabbed" | "no_result" | "expired" | "refused";
  job_id: string | null;
  grab_id: string | null;
  outcome: string | null;
  created_at: string;
  expires_at: string;
  finished_at: string | null;
}

/** FE009: if-then rule for new items; `definition` is the validated JSON rule. */
export interface NewItemRulesTable {
  id: string;
  name: string;
  enabled: number;
  definition: string;
  created_at: string;
  updated_at: string;
}

export interface NewItemRuleApplicationsTable {
  id: string;
  rule_id: string;
  resource_ref: string;
  outcome: "applied" | "already_set" | "no_match" | "failed";
  detail: string | null;
  evaluated_at: string;
}

/** ST003: central settings history; field NAMES only, never values. */
export interface SettingsChangeLogTable {
  id: string;
  actor_id: string | null;
  area: string;
  action: "added" | "changed" | "removed" | "applied";
  method: string;
  route: string;
  params: string;
  fields: string;
  status_code: number;
  created_at: string;
}

export interface JobSchedulesTable {
  name: string;
  job_type: string;
  /** JSON {kind:"interval", everyMs} — forward-compatible with cron kinds */
  schedule: string;
  payload: string;
  enabled: number;
  next_run_at: string;
  last_enqueued_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface EventsTable {
  id: string;
  type: string;
  occurred_at: string;
  correlation_id: string | null;
  resource_ref: string | null;
  job_id: string | null;
  payload: string;
}

export interface OutboxTable {
  id: string;
  kind: string;
  payload: string;
  dedupe_key: string | null;
  status: "pending" | "delivering" | "delivered" | "dead";
  attempt: number;
  max_attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
  /** When the current "delivering" claim was taken (migration 0060); NULL outside an active claim. */
  claimed_at: string | null;
}

// -- storage / import (migration 0004) --------------------------------------

export type ImportPlanStatus =
  | "planned"
  | "executing"
  | "completed"
  | "failed"
  | "needs_review"
  // V4-J1 — a legacy/unprovable plan (NULL op_count, or a source-consuming op with no captured source
  // identity) that the executor refuses unconditionally: it must be REPLANNED, never executed as-is.
  | "invalidated"
  | "cancelled";

export interface DomainImportCompletionsTable {
  plan_id: string;
  domain: "podcast" | "periodical" | "creator" | "comic";
  entity_id: string;
  parent_id: string | null;
  origin_job_id: string | null;
  origin_actor_id: string | null;
  operation_ref: string;
  source_key: string;
  payload: string;
  payload_sha256: string;
  status: "pending" | "completed" | "needs_review";
  result: string | null;
  created_at: string;
  completed_at: string | null;
}
export interface DomainImportCompletionReviewsTable {
  id: string;
  plan_id: string;
  payload_sha256: string;
  review_revision: string;
  evidence_revision: string;
  actor_id: string;
  job_id: string;
  created_at: string;
}

export interface ImportPlansTable {
  id: string;
  status: ImportPlanStatus;
  plan: string;
  correlation_id: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  error: string | null;
  op_count: number | null;
}

export interface AudiobookImportFulfillmentsTable {
  plan_id: string;
  edition_identity_id: string;
  payload: string;
  status: "pending" | "completed";
  representation_id: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface AudiobookAcquisitionIntentsTable {
  grab_id: string;
  edition_identity_id: string;
  payload: string;
  status: "pending" | "journaled" | "completed";
  plan_id: string | null;
  representation_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface BookImportFulfillmentsTable {
  plan_id: string;
  edition_id: string;
  format: "epub" | "pdf" | "mobi" | "azw3";
  payload: string;
  /** Set once by the guarded writer when an initially missing library root materializes. */
  materialized_root: string | null;
  status: "pending" | "completed";
  file_asset_id: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface MusicImportFulfillmentsTable {
  plan_id: string;
  transfer_id: string;
  edition_id: string;
  track_id: string;
  payload: string;
  status: "pending" | "completed";
  file_asset_id: string | null;
  created_at: string;
  completed_at: string | null;
  execution_token: Generated<string | null>;
  execution_owner: Generated<string | null>;
  execution_phase: Generated<"physical" | "metadata" | null>;
}

export type StagedDerivationPhase =
  | "planned"
  | "copying"
  | "copied"
  | "mutating"
  | "sealed"
  | "placing"
  | "metadata_pending"
  | "completed"
  | "needs_review"
  | "cancelled";

export interface StagedDerivationsTable {
  id: string;
  kind: string;
  resource_ref: string;
  request_key: string;
  source_file_asset_id: string;
  active_source_file_asset_id: string | null;
  derived_file_asset_id: string | null;
  copy_plan_id: string;
  placement_plan_id: string | null;
  stage_path: string;
  target_path: string;
  placement_plan: string | null;
  intent: string;
  phase: StagedDerivationPhase;
  revision: Generated<number>;
  execution_job_id: string | null;
  execution_owner: string | null;
  execution_token: string | null;
  execution_generation: number | null;
  created_identity: string | null;
  copy_receipt: string | null;
  sealed_evidence: string | null;
  placement_receipt: string | null;
  retirement_evidence: Generated<string | null>;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface StagedDerivationArtifactHoldsTable {
  derivation_id: string;
  role: "stage" | "partial" | "target";
  path: string;
  normalized_path: string;
  device_id: string | null;
  inode: string | null;
}

export type FileOperationKind =
  "mkdir" | "hardlink" | "reflink" | "copy" | "place" | "verify" | "unlink" | "recycle";

export type FileOperationState = "pending" | "in_progress" | "done" | "failed" | "needs_review";

export interface FileOperationsTable {
  id: string;
  plan_id: string;
  step_index: number;
  kind: FileOperationKind;
  source_path: string | null;
  target_path: string | null;
  expected: string;
  state: FileOperationState;
  attempt: number;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
}

export interface MonitorAcquisitionsTable {
  id: string;
  /** the discovered item this intent acquires — UNIQUE, so the handoff is exactly-once */
  discovered_item_id: string;
  source_id: string;
  status: "pending" | "dispatching" | "done" | "failed";
  reason: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
}

export interface SpaceReservationsTable {
  id: string;
  plan_id: string;
  /** V3-H11 — the filesystem (device) the bytes are reserved on; the capacity key. */
  device_id: string;
  /** human-readable representative root on that filesystem (metadata, not the capacity key) */
  volume_root: string;
  bytes: number;
  created_at: string;
  released_at: string | null;
}

/** S4 — the executor currently owning a plan; an expired lease marks an interrupted execution. */
export interface ImportPlanExecutionsTable {
  plan_id: string;
  owner: string;
  started_at: string;
  lease_expires_at: string;
}

/** S4/S6 — a `.mediarr-partial` the executor created, by exact identity, with its copy digest. */
export interface ImportPartialArtifactsTable {
  id: string;
  plan_id: string;
  step_index: number;
  path: string;
  device_id: string;
  inode: string;
  sha256: string | null;
  /** JSON ContentFence of the copied source object */
  source_fence: string | null;
  created_at: string;
  removed_at: string | null;
}

export interface UnpackOperationsTable {
  id: string;
  grab_id: string;
  source_path: string;
  source_identity: string;
  staging_path: string | null;
  status: "inspecting" | "extracting" | "staged" | "imported" | "failed" | "needs_review";
  device_id: string | null;
  volume_root: string | null;
  reserved_bytes: number;
  archive_count: number;
  entry_count: number;
  extracted_bytes: number;
  manifest: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  released_at: string | null;
}

export interface UserMfaTable {
  user_id: string;
  /** encrypted at rest when a secrets key is configured */
  secret: string;
  confirmed_at: string | null;
  /** replay defence: the newest TOTP step already accepted for this user */
  last_used_step: number | null;
  created_at: string;
  updated_at: string;
}

export interface MfaRecoveryCodesTable {
  id: string;
  user_id: string;
  code_hash: string;
  created_at: string;
  used_at: string | null;
}

export interface MfaChallengesTable {
  token_hash: string;
  user_id: string;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
  attempts: number;
  ip: string | null;
}

export interface WebauthnCredentialsTable {
  /** base64url credential id supplied by the authenticator */
  id: string;
  user_id: string;
  name: string;
  /** base64url-encoded COSE public key bytes */
  public_key: string;
  counter: number;
  device_type: string;
  backed_up: number;
  /** JSON array of authenticator transports */
  transports: string | null;
  created_at: string;
  last_used_at: string | null;
}

export interface WebauthnChallengesTable {
  id: string;
  user_id: string;
  purpose: "registration" | "authentication" | "step-up";
  challenge: string;
  /** SHA-256 of the existing password-first MFA challenge for login ceremonies */
  mfa_challenge_hash: string | null;
  rp_id: string;
  origin: string;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

export interface ReleaseStrikesTable {
  id: string;
  /** EXACT release fingerprint — never a group or indexer, so one bad release cannot ban a publisher */
  fingerprint: string;
  resource_ref: string | null;
  release_title: string;
  indexer_id: string | null;
  strikes: number;
  last_reason: string | null;
  last_category: string | null;
  evidence: string | null;
  blocked: number;
  blocked_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

export interface RecoveryRehuntsTable {
  resource_ref: string;
  representation: string | null;
  attempts: number;
  last_reason: string | null;
  last_category: string | null;
  last_attempt_at: string | null;
  next_attempt_at: string | null;
  exhausted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface QuarantineItemsTable {
  id: string;
  grab_id: string | null;
  original_path: string;
  quarantine_path: string;
  size_bytes: number;
  device_id: string;
  inode: string;
  reason: string;
  classification: string;
  evidence: string;
  quarantined_at: string;
  released_at: string | null;
  released_reason: string | null;
}

export type WorkbenchPlanStatus =
  "draft" | "reviewed" | "executing" | "executed" | "stale" | "cancelled";

export interface WorkbenchPlansTable {
  id: string;
  plan_hash: string;
  status: WorkbenchPlanStatus;
  /** where the operator entered the workbench from (manual, activity, attention, unpack, repair) */
  origin: string;
  origin_ref: string | null;
  operation_count: number;
  total_storage_delta_bytes: number;
  safe_mode_at_review: number;
  conflicts: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  executed_at: string | null;
  job_id: string | null;
}

export interface WorkbenchPlanItemsTable {
  id: string;
  plan_id: string;
  position: number;
  source_path: string;
  source_device_id: string;
  source_inode: string;
  source_type: string;
  source_size_bytes: number;
  /** Full SHA-256 of the reviewed source bytes; null only for fail-closed legacy plans. */
  source_content_sha256: string | null;
  target_path: string;
  target_device_id: string | null;
  target_root: string;
  target_root_real_path: string | null;
  target_root_device_id: string | null;
  target_root_inode: string | null;
  target_relative_path: string | null;
  domain: string;
  strategy: string;
  preserve_source: number;
  ownership_expectation: string;
  identity_revision: string | null;
  representation_target: string | null;
  episode_targets: string | null;
  storage_delta_bytes: number;
  ops: string;
  warnings: string | null;
  status: string;
  result_reason: string | null;
  import_plan_id: string | null;
}

export interface RecycleItemsTable {
  id: string;
  original_path: string;
  recycle_path: string;
  size_bytes: number;
  reason: string;
  deleted_at: string;
  retention_until: string;
  restored_at: string | null;
  purged_at: string | null;
}

export interface RecycleIntentsTable {
  id: string;
  original_path: string;
  recycle_path: string;
  expected: string;
  sha256: string;
  reason: string;
  created_at: string;
  /** "restoring": S7 write-ahead state of a link+unlink restore (Unraid shfs) */
  state: "planned" | "moved" | "completed" | "needs_review" | "restoring";
}

export interface SeriesEpisodeOrderSelectionsTable {
  series_identity_id: string;
  kind: "aired" | "dvd" | "absolute";
  provider: string | null;
  provider_order_id: string | null;
  provider_series_id: string | null;
  revision: string;
  catalog_revision: string;
  provider_revision: string | null;
  selected_by: string | null;
  updated_at: string;
}
export interface SeriesEpisodeOrderMembersTable {
  series_identity_id: string;
  episode_identity_id: string;
  provider_episode_id: string;
  canonical_season: number;
  canonical_episode: number;
  ordered_season: number | null;
  ordered_episode: number;
  absolute_number: number | null;
}
export interface VideoUpgradeBudgetReservationsTable {
  grab_id: string;
  resource_ref: string;
  representation_slot_id: string | null;
  representation_slot_key: string | null;
  week_start: string;
  reserved_bytes: number;
  observed_bytes: number | null;
  observation_at: string | null;
  observation_binding: string | null;
  state: "reserved" | "attempt_intent" | "released";
  witness: string;
  reserved_at: string;
  attempted_at: string | null;
  released_at: string | null;
  updated_at: string;
}

export interface VideoFileReleaseClaimsTable {
  file_asset_id: string;
  grab_id: string;
  import_plan_id: string;
  source_digest: string;
  release_digest: string;
  resource_ref: string;
  claimed_language: string | null;
  claim_reason: "single-language" | "ambiguous" | "unlabelled" | "unsupported";
  source_identity: string;
  recorded_at: string;
}

export interface GrabsTable {
  id: string;
  /** FS106: null/absent legacy intents never authorize reinterpreting an explicit alternative order. */
  episode_order_revision?: string | null | undefined;
  /** SN098: the signed-in person whose action caused the grab; null = the system (0149). */
  actor_user_id?: string | null | undefined;
  release_title: string;
  resource_ref: string | null;
  indexer_id: string | null;
  download_client_id: string | null;
  external_client_job_id: string | null;
  /**
   * Dispatch lifecycle (C2/B4). `pending` = durable intent created; `dispatching` = about to call the
   * client (persisted so a crash mid-add is reconcilable); `dispatch_unknown` = add() threw a
   * NON-rejection (transport/lost response) so a side effect MAY exist — reconcilable, never terminal;
   * `sent` = client confirmed; then `downloading`/`completed`/`imported`. `failed` is terminal and
   * covers a PROVEN client rejection or proven-absent unknown outcome.
   */
  status:
    | "pending"
    | "dispatching"
    | "dispatch_unknown"
    | "sent"
    | "downloading"
    | "completed"
    | "imported"
    | "failed"
    // V3-H9 — a dispatch outcome that could NOT be authoritatively resolved (unknown external id, so
    // absence is unprovable). NOT auto-retried; surfaced for manual/authoritative reconciliation.
    | "reconciliation_required"
    | "abandoned";
  grabbed_at: string;
  completed_at: string | null;
  import_plan_id: string | null;
  correlation_id: string;
  stall_strikes: number | null;
  last_progress: number | null;
  last_progress_at: string | null;
  failure_reason: string | null;
  output_path: string | null;
  /**
   * CURRENT client-routing / category / idempotency tag (`clientTag ?? key`); M18. NOT the durable
   * identity import resolves against — that is representation_slot_id / representation_slot_key below.
   * null = legacy / single-representation.
   */
  representation_slot: string | null;
  /**
   * V4-C3 — durable immutable identity of the realized representation this grab serves: the
   * movie_representations.id / episode_representations.id minted by ensureSlot at dispatch. That row
   * carries its own root_folder_id / slot_key, so import resolves placement WITHOUT re-consulting the
   * (possibly-edited) profile. Set for movie & single-episode grabs; null for season packs & legacy.
   */
  representation_slot_id: string | null;
  /**
   * V4-C3 — the canonical, stable slot KEY captured at dispatch. Set for every representation-scoped
   * grab (movie / episode / season); the key season-pack import ensures each episode's rep against
   * without re-deriving it from the current profile. null = legacy / single-representation.
   */
  representation_slot_key: string | null;
  /** deterministic idempotency key (R4): resource+representation+release — dedupes crash/retry adds */
  idempotency_key: string | null;
}

// -- download clients / seed contracts (migration 0005) ---------------------

export interface DownloadClientsTable {
  id: string;
  name: string;
  kind: string;
  enabled: number;
  priority: number;
  host: string | null;
  port: number | null;
  use_ssl: number;
  url_base: string | null;
  username: string | null;
  password: string | null;
  api_key: string | null;
  category: string | null;
  settings: string;
  created_at: string;
  updated_at: string;
}

/** P0E — durable outcome of the last download-client connection test (evidence, not assumption). */
export interface DownloadClientHealthTable {
  client_id: string;
  state: "untested" | "healthy" | "failed";
  version: string | null;
  last_test_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
  job_count: number | null;
  updated_at: string;
  /** FE072 (0171): when the client's API reports the paid account ends; null = not reported */
  account_expires_at: string | null;
  /** ST057: bounded native download-folder capacity with source/config/freshness proof. */
  storage_evidence: Generated<string | null>;
}

/** OP121 (0217): one operator action on a download problem (blocked, forgiven, searched again). */
export interface ReleaseActionHistoryTable {
  id: string;
  fingerprint: string | null;
  release_title: string | null;
  resource_ref: string | null;
  action: "blocked" | "forgiven" | "rehunt" | "rehunt_cleared";
  actor_user_id: string | null;
  occurred_at: string;
}

/** OP056 (0215): the verdict of the last read-only path check of a download client. */
export interface DownloadClientPathChecksTable {
  client_id: string;
  verdict: "ok" | "problems" | "no_evidence" | "failed";
  bad_folders: number;
  bad_mappings: number;
  checked_at: string;
}

/** FE075 (0235): health checks of one connection in one UTC hour (counts only). */
export interface ConnectionHealthSamplesTable {
  kind: "download-client" | "integration" | "metadata";
  ref_id: string;
  /** YYYY-MM-DDTHH (UTC) */
  hour: string;
  ok_count: number;
  fail_count: number;
}

/** FE051 (0265): one server-reported transcode of one Mediarr file in one six-hour window. */
export interface TranscodeObservationsTable {
  integration_id: string;
  /** the file path as Mediarr sees it (after the server's path mapping); never sent to the browser */
  local_path: string;
  /** YYYY-MM-DDTHH of the window start (UTC, hours 00/06/12/18) */
  bucket: string;
  title: string | null;
  /** JSON array of cause codes */
  causes: string;
  video_from: string | null;
  audio_from: string | null;
  observed_at: string;
}

/** VI011 (0260): the total download speed a client reported at one observation pass. */
export interface DownloadClientThroughputSamplesTable {
  client_id: string;
  sampled_at: string;
  /** bytes per second; null when no job reported a speed */
  download_bps: number | string | null;
}

/** FE004 (0170): one free-space measurement of a registered library root. */
export interface StorageCapacitySamplesTable {
  id: string;
  root_id: string;
  root_path: string;
  total_bytes: number;
  free_bytes: number;
  sampled_at: string;
}

/** ST092 (0172): when a stored secret was last set — owner and time only, never the value. */
export interface SecretSetEventsTable {
  id: string;
  owner_kind: "indexer" | "download-client" | "integration";
  owner_id: string;
  actor_id: string | null;
  set_at: string;
}

/** P0E — every job a download client reports, Mediarr-owned or not; never deleted, only marked gone. */
export interface DownloadClientObservedJobsTable {
  id: string;
  client_id: string;
  external_id: string;
  name: string;
  state: "queued" | "downloading" | "paused" | "completed" | "failed";
  progress: number;
  size_bytes: number | null;
  downloaded_bytes: number | null;
  uploaded_bytes: number | null;
  ratio: number | null;
  seeding: number;
  category: string | null;
  /** OP059: versioned native category plus current client binding; null is unavailable evidence. */
  native_category_evidence: Generated<string | null>;
  tags: string | null;
  save_path: string | null;
  content_path: string | null;
  error_message: string | null;
  /** OP038 (0185): the tracker status the client reports; null = not reported. */
  tracker_state: Generated<string | null>;
  /** OP125 (0185): current download speed in bytes/s; null = not reported. */
  download_speed: Generated<number | null>;
  /** OP125 (0185): the job's position in the client's own queue (1 = next); null = not reported. */
  queue_position: Generated<number | null>;
  ownership: "mediarr" | "donor" | "unknown";
  grab_id: string | null;
  first_seen_at: string;
  last_seen_at: string;
  gone_at: string | null;
}

/** Ledger #219 � a read-only batch proposal over observed client jobs (migration 0138). */
export interface DownloadAdoptionBatchesTable {
  id: string;
  created_by: string | null;
  status: "proposed" | "applying" | "done" | "cancelled";
  created_at: string;
  updated_at: string;
  evidence_hash: string;
}

export type DownloadAdoptionBatchItemState =
  | "proposed"
  | "needs_review"
  | "approved"
  | "adopted"
  | "failed"
  | "dismissed"
  | "released";

export interface DownloadAdoptionBatchItemsTable {
  id: string;
  batch_id: string;
  observation_id: string;
  client_id: string;
  external_id: string;
  state: DownloadAdoptionBatchItemState;
  resource_ref: string | null;
  representation_slot_id: string | null;
  /** pack items: the slot key the pack fills (packs have no single representation id) */
  slot_key: string | null;
  /** JSON array of bounded candidate summaries */
  candidates_json: string;
  /** JSON array of stable reason codes */
  reason_codes: string;
  evidence_hash: string | null;
  grab_id: string | null;
  idempotency_key: string;
  updated_at: string;
}

export interface SeedContractsTable {
  id: string;
  grab_id: string;
  min_ratio: number | null;
  min_seed_time_seconds: number | null;
  pack_min_seed_time_seconds: number | null;
  source: string;
  created_at: string;
  satisfied_at: string | null;
}

export interface IntegrityDuplicateAssessmentsTable {
  id: string;
  low_asset_id: string;
  high_asset_id: string;
  generation: number;
  current_event_id: string;
  privacy_scope: "adult" | "public";
  created_at: string;
  updated_at: string;
}
export interface IntegrityDuplicateAssessmentEventsTable {
  id: string;
  assessment_id: string;
  generation: number;
  classification: "keep_distinct" | "review_redundant_copy" | "unresolved" | "reopened";
  reason_code:
    | "declared_variant"
    | "different_edition"
    | "different_rendition"
    | "different_recording_context"
    | "intentional_separate_copy"
    | "possible_redundant_copy"
    | "insufficient_evidence"
    | "conflicting_evidence"
    | "reopened";
  actor_id: string;
  reviewed_at: string;
  evidence_schema_version: number;
  evidence_hash: string;
  evidence_snapshot: string;
  request_id: string;
  request_hash: string;
  previous_event_id: string | null;
}

export interface FileRecordRetirementsTable {
  id: string;
  file_asset_id: string;
  plan_id: string;
  revision: string;
  actor_id: string;
  private_scope: "adult" | "public";
  before_image: string;
  absence_evidence: string;
  retired_at: string;
}
export interface IntegrityPodcastRepairsTable {
  plan_id: string;
  deletion_plan_id: string;
  episode_id: string;
  file_asset_id: string;
  canonical_json: string;
  created_at: string;
}

export type MediaRequestStatus = "pending" | "approved" | "declined" | "available";

/** FE024-FE026 (0149): a household member's request for a film or series. */
export interface MediaRequestsTable {
  id: string;
  user_id: string;
  domain: "movie" | "series";
  title: string;
  year: number | null;
  tmdb_id: string | null;
  note: string | null;
  status: MediaRequestStatus;
  entity_id: string | null;
  /** user id of the approver/decliner, or "auto" for an approval policy */
  decided_by: string | null;
  decided_at: string | null;
  decision_reason: string | null;
  available_at: string | null;
  notified_at: string | null;
  created_at: string;
  updated_at: string;
}

/** FE026 (0149): per person and media type, approve requests without an administrator. */
export interface UserRequestPoliciesTable {
  user_id: string;
  domain: "movie" | "series";
  auto_approve: number;
  max_gb: number | null;
  /** at most this many policy approvals per 24 hours; null = server default (0151) */
  max_auto_per_day: number | null;
  updated_at: string;
}

export interface Database {
  domain_import_completions: DomainImportCompletionsTable;
  domain_import_completion_reviews: DomainImportCompletionReviewsTable;
  media_requests: MediaRequestsTable;
  user_request_policies: UserRequestPoliciesTable;
  file_record_retirements: FileRecordRetirementsTable;
  integrity_podcast_repairs: IntegrityPodcastRepairsTable;
  integrity_audiobook_repairs: {
    plan_id: string;
    deletion_plan_id: string;
    part_id: string;
    file_asset_id: string;
    gap_completed_at: string | null;
    gap_representation_updated_at: string | null;
    canonical_json: string;
    created_at: string;
  };
  integrity_music_repairs: {
    plan_id: string;
    deletion_plan_id: string;
    grant_id: string;
    representation_id: string;
    track_id: string;
    file_asset_id: string;
    canonical_json: string;
    created_at: string;
  };
  integrity_duplicate_assessments: IntegrityDuplicateAssessmentsTable;
  integrity_duplicate_assessment_events: IntegrityDuplicateAssessmentEventsTable;
  book_isbn_write_guard: BookIsbnWriteGuardTable;
  series_search_requests: SeriesSearchRequestsTable;
  series_search_targets: SeriesSearchTargetsTable;
  acquisition_delays: AcquisitionDelaysTable;
  users: UsersTable;
  sessions: SessionsTable;
  api_tokens: ApiTokensTable;
  media_identities: MediaIdentitiesTable;
  external_aliases: ExternalAliasesTable;
  title_aliases: TitleAliasesTable;
  identity_conflicts: IdentityConflictsTable;
  metadata_fields: MetadataFieldsTable;
  metadata_field_candidates: MetadataFieldCandidatesTable;
  file_assets: FileAssetsTable;
  rename_operations: RenameOperationsTable;
  movies: MoviesTable;
  movie_diary_imports: MovieDiaryImportsTable;
  reader_item_bindings: ReaderItemBindingsTable;
  music_play_count_bindings: MusicPlayCountBindingsTable;
  music_play_count_observations: MusicPlayCountObservationsTable;
  music_managed_playlists: MusicManagedPlaylistsTable;
  music_playlist_operations: MusicPlaylistOperationsTable;
  comic_issue_creator_observations: ComicIssueCreatorObservationsTable;
  comic_issue_creator_labels: ComicIssueCreatorLabelsTable;
  media_collections: MediaCollectionsTable;
  media_collection_members: MediaCollectionMembersTable;
  media_collection_changes: MediaCollectionChangesTable;
  movie_editions: MovieEditionsTable;
  movie_edition_files: MovieEditionFilesTable;
  series: SeriesTable;
  seasons: SeasonsTable;
  episodes: EpisodesTable;
  episode_file_mappings: EpisodeFileMappingsTable;
  jobs: JobsTable;
  job_schedules: JobSchedulesTable;
  events: EventsTable;
  outbox: OutboxTable;
  media_analysis_failures: MediaAnalysisFailuresTable;
  import_plans: ImportPlansTable;
  video_upgrade_admissions: VideoUpgradeAdmissionsTable;
  video_upgrade_history: VideoUpgradeHistoryTable;
  video_upgrade_protection: VideoUpgradeProtectionTable;
  video_upgrade_protection_operations: VideoUpgradeProtectionOperationsTable;
  audiobook_import_fulfillments: AudiobookImportFulfillmentsTable;
  audiobook_acquisition_intents: AudiobookAcquisitionIntentsTable;
  book_import_fulfillments: BookImportFulfillmentsTable;
  music_import_fulfillments: MusicImportFulfillmentsTable;
  staged_derivations: StagedDerivationsTable;
  staged_derivation_artifact_holds: StagedDerivationArtifactHoldsTable;
  file_operations: FileOperationsTable;
  space_reservations: SpaceReservationsTable;
  import_plan_executions: ImportPlanExecutionsTable;
  import_partial_artifacts: ImportPartialArtifactsTable;
  unpack_operations: UnpackOperationsTable;
  workbench_plans: WorkbenchPlansTable;
  workbench_plan_items: WorkbenchPlanItemsTable;
  release_strikes: ReleaseStrikesTable;
  quarantine_items: QuarantineItemsTable;
  recovery_rehunts: RecoveryRehuntsTable;
  user_mfa: UserMfaTable;
  mfa_recovery_codes: MfaRecoveryCodesTable;
  mfa_challenges: MfaChallengesTable;
  webauthn_credentials: WebauthnCredentialsTable;
  webauthn_challenges: WebauthnChallengesTable;
  monitor_acquisitions: MonitorAcquisitionsTable;
  recycle_items: RecycleItemsTable;
  recycle_intents: RecycleIntentsTable;
  grabs: GrabsTable;
  video_upgrade_budget_reservations: VideoUpgradeBudgetReservationsTable;
  video_file_release_claims: VideoFileReleaseClaimsTable;
  series_episode_order_selections: SeriesEpisodeOrderSelectionsTable;
  series_episode_order_members: SeriesEpisodeOrderMembersTable;
  download_clients: DownloadClientsTable;
  download_client_health: DownloadClientHealthTable;
  download_client_path_checks: DownloadClientPathChecksTable;
  download_client_throughput_samples: DownloadClientThroughputSamplesTable;
  release_action_history: ReleaseActionHistoryTable;
  storage_capacity_samples: StorageCapacitySamplesTable;
  connection_health_samples: ConnectionHealthSamplesTable;
  transcode_observations: TranscodeObservationsTable;
  workbench_ignored_folders: WorkbenchIgnoredFoldersTable;
  held_grabs: HeldGrabsTable;
  notification_title_mutes: NotificationTitleMutesTable;
  permission_requests: PermissionRequestsTable;
  secret_set_events: SecretSetEventsTable;
  download_client_observed_jobs: DownloadClientObservedJobsTable;
  seed_contracts: SeedContractsTable;
  download_adoption_batches: DownloadAdoptionBatchesTable;
  download_adoption_batch_items: DownloadAdoptionBatchItemsTable;
  indexers: IndexersTable;
  indexer_definitions: IndexerDefinitionsTable;
  indexer_events: IndexerEventsTable;
  search_attempts: SearchAttemptsTable;
  quality_profiles: QualityProfilesTable;
  release_restrictions: ReleaseRestrictionsTable;
  custom_formats: CustomFormatsTable;
  delay_profiles: DelayProfilesTable;
  decision_snapshots: DecisionSnapshotsTable;
  campaigns: CampaignsTable;
  config_docs: ConfigDocsTable;
  artists: ArtistsTable;
  music_catalogs: MusicCatalogsTable;
  music_catalog_generations: MusicCatalogGenerationsTable;
  music_catalog_entries: MusicCatalogEntriesTable;
  music_artist_follows: MusicArtistFollowsTable;
  source_links: SourceLinksTable;
  source_item_states: SourceItemStatesTable;
  subtitle_profile_assignments: SubtitleProfileAssignmentsTable;
  subtitle_search_state: SubtitleSearchStateTable;
  subtitle_wanted: SubtitleWantedTable;
  album_groups: AlbumGroupsTable;
  album_editions: AlbumEditionsTable;
  tracks: TracksTable;
  track_file_mappings: TrackFileMappingsTable;
  authors: AuthorsTable;
  book_author_pseudonyms: BookAuthorPseudonymsTable;
  works: WorksTable;
  book_editions: BookEditionsTable;
  book_edition_bibliography: BookEditionBibliographyTable;
  book_edition_metadata_fields: BookEditionMetadataFieldsTable;
  book_format_targets: BookFormatTargetsTable;
  edition_format_assets: EditionFormatAssetsTable;
  audiobook_editions: AudiobookEditionsTable;
  audiobook_desired_assignments: AudiobookDesiredAssignmentsTable;
  audiobook_representation_wishes: AudiobookRepresentationWishesTable;
  audiobook_representation_retirements: AudiobookRepresentationRetirementsTable;
  music_rendition_desired_assignments: MusicRenditionDesiredAssignmentsTable;
  audiobook_narrators: AudiobookNarratorsTable;
  audiobook_representations: AudiobookRepresentationsTable;
  audiobook_parts: AudiobookPartsTable;
  audiobook_chapters: AudiobookChaptersTable;
  policy_assignments: PolicyAssignmentsTable;
  policy_templates: PolicyTemplatesTable;
  policy_revisions: PolicyRevisionsTable;
  physical_files: PhysicalFilesTable;
  ownership_claims: OwnershipClaimsTable;
  file_quality_overrides: FileQualityOverridesTable;
  file_release_group_overrides: FileReleaseGroupOverridesTable;
  file_custom_format_overrides: FileCustomFormatOverridesTable;
  media_relations: MediaRelationsTable;
  creator_pending_vods: CreatorPendingVodsTable;
  creator_upgrade_checks: CreatorUpgradeChecksTable;
  scene_mappings: SceneMappingsTable;
  anime_id_mappings: AnimeIdMappingsTable;
  websub_subscriptions: WebSubSubscriptionsTable;
  media_transcripts: MediaTranscriptsTable;
  tdarr_derivations: TdarrDerivationsTable;
  file_language_overrides: FileLanguageOverridesTable;
  integrity_duplicate_plans: IntegrityDuplicatePlansTable;
  torrent_retirements: TorrentRetirementsTable;
  owned_torrents: OwnedTorrentsTable;
  torrent_content: TorrentContentTable;
  resource_leases: ResourceLeasesTable;
  feed_cursors: FeedCursorsTable;
  feed_seen: FeedSeenTable;
  movie_representation_root_overrides: MovieRepresentationRootOverridesTable;
  series_representation_root_overrides: SeriesRepresentationRootOverridesTable;
  series_slot_monitor_intents: SeriesSlotMonitorIntentsTable;
  series_slot_season_monitor_intents: SeriesSlotSeasonMonitorIntentsTable;
  series_native_monitor_revisions: SeriesNativeMonitorRevisionsTable;
  episode_monitor_origins: EpisodeMonitorOriginsTable;
  release_push_events: ReleasePushEventsTable;
  attention_incidents: AttentionIncidentsTable;
  config_changes: ConfigChangesTable;
  settings_change_log: SettingsChangeLogTable;
  config_drafts: ConfigDraftsTable;
  observe_action_intents: ObserveActionIntentsTable;
  media_server_collection_rules: MediaServerCollectionRulesTable;
  media_server_collection_operations: MediaServerCollectionOperationsTable;
  telegram_admin_links: TelegramAdminLinksTable;
  telegram_download_actions: TelegramDownloadActionsTable;
  trakt_watchlist_settings: TraktWatchlistSettingsTable;
  trakt_watchlist_operations: TraktWatchlistOperationsTable;
  series_trial_follows: SeriesTrialFollowsTable;
  quality_relaxations: QualityRelaxationsTable;
  new_item_rules: NewItemRulesTable;
  new_item_rule_applications: NewItemRuleApplicationsTable;
  user_preferences: UserPreferencesTable;
  game_dat_files: GameDatFilesTable;
  game_dat_roms: GameDatRomsTable;
  game_dump_checks: GameDumpChecksTable;
  comic_series: ComicSeriesTable;
  comic_issues: ComicIssuesTable;
  manga_series: MangaSeriesTable;
  manga_chapters: MangaChaptersTable;
  game_platforms: GamePlatformsTable;
  periodical_archives: PeriodicalArchivesTable;
  games: GamesTable;
  game_editions: GameEditionsTable;
  video_sources: VideoSourcesTable;
  videos: VideosTable;
  courses: CoursesTable;
  course_lessons: CourseLessonsTable;
  course_lesson_progress: CourseLessonProgressTable;
  music_album_acquisitions: MusicAlbumAcquisitionsTable;
  activity_attention_dismissals: ActivityAttentionDismissalsTable;
  adult_scenes: AdultScenesTable;
  adult_studios: AdultStudiosTable;
  adult_performers: AdultPerformersTable;
  adult_scene_performers: AdultScenePerformersTable;
  user_permissions: UserPermissionsTable;
  web_push_vapid: WebPushVapidTable;
  web_push_subscriptions: WebPushSubscriptionsTable;
  release_blocklist: ReleaseBlocklistTable;
  integrity_repair_plans: IntegrityRepairPlansTable;
  integrity_repair_steps: IntegrityRepairStepsTable;
  privacy_correlations: PrivacyCorrelationsTable;
  list_sources: ListSourcesTable;
  list_items: ListItemsTable;
  list_exclusions: ListExclusionsTable;
  deletion_tombstones: DeletionTombstonesTable;
  acquisition_exclusions: AcquisitionExclusionsTable;
  language_profiles: LanguageProfilesTable;
  subtitle_providers: SubtitleProvidersTable;
  subtitle_translation_providers: SubtitleTranslationProvidersTable;
  subtitle_artifacts: SubtitleArtifactsTable;
  compat_numeric_ids: CompatNumericIdsTable;
  compat_id_sequence: CompatIdSequenceTable;
  compat_tags: CompatTagsTable;
  resource_tags: ResourceTagsTable;
  integrations: IntegrationsTable;
  notification_targets: NotificationTargetsTable;
  notification_rules: NotificationRulesTable;
  policy_sources: PolicySourcesTable;
  managed_items: ManagedItemsTable;
  notification_incidents: NotificationIncidentsTable;
  migration_reports: MigrationReportsTable;
  sonarr_report_holds: { report_id: string; position: number; reason: string; finding: string };
  /** 0350: links an administrator settled for source files no provider can prove. */
  source_link_decisions: {
    source_app: string;
    path: string;
    /** JSON, sorted: the source's own episode ids for this file */
    source_episodes: string;
    /** JSON, sorted: the Mediarr episodes the file stays linked to (none = deliberately unlinked) */
    episode_ids: string;
    size_bytes: number;
    decided_at: string;
    decided_by: string | null;
  };
  arr_history_imports: ArrHistoryImportsTable;
  trakt_watched: TraktWatchedTable;
  migration_conflict_reviews: MigrationConflictReviewsTable;
  app_settings: AppSettingsTable;
  login_lockouts: LoginLockoutsTable;
  root_folders: RootFoldersTable;
  representation_profiles: RepresentationProfilesTable;
  movie_representations: MovieRepresentationsTable;
  movie_representation_files: MovieRepresentationFilesTable;
  episode_representations: EpisodeRepresentationsTable;
  episode_representation_files: EpisodeRepresentationFilesTable;
  series_file_assignments: {
    file_asset_id: string;
    series_identity_id: string;
    revision: string;
    updated_at: string;
  };
  metadata_cache: MetadataCacheTable;
  movie_file_assignments: {
    file_asset_id: string;
    movie_identity_id: string;
    revision: string;
    updated_at: string;
  };
  music_file_assignments: {
    file_asset_id: string;
    album_identity_id: string;
    edition_id: string;
    revision: string;
    updated_at: string;
  };
  music_representations: {
    id: string;
    edition_id: string;
    slot_key: string;
    profile_id: string;
    root_folder_id: string;
    audio_target: string;
    configuration_revision: string;
    status: "prepared";
    created_at: string;
  };
  music_add_requests: {
    id: string;
    actor_user_id: string;
    input_json: string;
    input_hash: string;
    revision: number;
    status: "queued" | "verifying" | "failed" | "cancelled" | "applied";
    cursor: number;
    total: number;
    reverify_rounds: number;
    current_job_id: string | null;
    error: string | null;
    result_json: string | null;
    result_hash: string | null;
    correlation_id: string;
    created_at: string;
    updated_at: string;
  };
  music_add_witnesses: {
    request_id: string;
    revision: number;
    group_index: number;
    evidence_json: string;
    evidence_hash: string;
  };
  music_representation_files: {
    representation_id: string;
    edition_id: string;
    track_id: string;
    file_asset_id: string;
  };
  music_representation_release_grants: {
    id: string;
    plan_id: string;
    album_id: string;
    edition_id: string;
    representation_id: string;
    purpose: "replace" | "upgrade" | "retire";
    status: "active" | "consumed" | "revoked";
    reason: string | null;
    created_by: string | null;
    created_at: string;
    closed_at: string | null;
  };
  music_representation_release_files: {
    grant_id: string;
    representation_id: string;
    track_id: string;
    file_asset_id: string;
    path: string;
    device_id: string;
    inode: string;
    size_bytes: number;
    mtime: string;
  };
  music_rendition_imports: {
    plan_id: string;
    representation_id: string;
    edition_id: string;
    track_id: string;
  };
  metadata_provider_health: MetadataProviderHealthTable;
  metadata_provider_credentials: MetadataProviderCredentialsTable;
  soulseek_candidate_snapshots: SoulseekCandidateSnapshotsTable;
  soulseek_peer_history: SoulseekPeerHistoryTable;
  soulseek_transfers: SoulseekTransfersTable;
  podcast_shows: PodcastShowsTable;
  podcast_episodes: PodcastEpisodesTable;
  periodical_publications: PeriodicalPublicationsTable;
  periodical_volumes: PeriodicalVolumesTable;
  periodical_issues: PeriodicalIssuesTable;
  media_server_play_states: MediaServerPlayStatesTable;
  creators: CreatorsTable;
  creator_media: CreatorMediaTable;
  creator_source_memberships: CreatorSourceMembershipsTable;
  creator_extraction_snapshots: CreatorExtractionSnapshotsTable;
  creator_media_failures: CreatorMediaFailuresTable;
  comic_story_arcs: ComicStoryArcsTable;
  comic_arc_issues: ComicArcIssuesTable;
  comic_reading_lists: ComicReadingListsTable;
  comic_reading_list_items: ComicReadingListItemsTable;
  monitorable_sources: MonitorableSourcesTable;
  discovered_items: DiscoveredItemsTable;
  secret_rotations: SecretRotationsTable;
}

export interface SeriesSearchRequestsTable {
  id: string;
  series_identity_id: string;
  tmdb_id: string | null;
  status: "pending" | "syncing" | "ready" | "searching" | "completed" | "failed" | "cancelled";
  sync_job_id: string | null;
  job_id: string | null;
  scan_cursor: string | null;
  targets_registered: number;
  error: string | null;
  correlation_id: string;
  created_at: string;
  updated_at: string;
}

export interface SeriesSearchTargetsTable {
  request_id: string;
  cursor_key: string;
  resource_ref: string;
  representation_slot: string | null;
  job_id: string;
  created_at: string;
}

export interface AcquisitionDelaysTable {
  /** Exact Book format target for new Hunt intents; null preserves legacy rows. */
  book_target_id: string | null;
  /** Bounded original automatic Audio target binding; null preserves all legacy/non-Audio rows. */
  audiobook_binding: Generated<string | null>;
  id: string;
  resource_ref: string;
  slot_id: string | null;
  slot_key: string | null;
  representation_tag: string | null;
  profile_id: string;
  policy_fingerprint: string;
  state: "pending" | "running" | "completed" | "cancelled" | "exhausted";
  next_at: string;
  lease_until: string | null;
  generation: number;
  attempts: number;
  reason: string;
  correlation_id: string;
  created_at: string;
  updated_at: string;
  /** ST041 (0281): an operator ended the delay hold ("Grab now"); null = the hold runs its course */
  hold_ended_at?: string | null | undefined;
  hold_ended_by?: string | null | undefined;
}

export type AcquisitionDelayRow = Selectable<AcquisitionDelaysTable>;

// -- secret key rotation (migration 0043, V4-S1) ----------------------------

export type SecretRotationState = "reencrypting" | "verifying" | "complete" | "failed";

export interface SecretRotationsTable {
  id: string;
  from_fingerprint: string | null;
  to_fingerprint: string;
  state: SecretRotationState;
  /** JSON { doneStores: string[] } — stores already re-encrypted, so a resume skips them */
  progress: string;
  reason: string | null;
  started_at: string;
  updated_at: string;
  completed_at: string | null;
}

// -- Soulseek / slskd (migration 0019) --------------------------------------

export interface SoulseekCandidateSnapshotsTable {
  id: string;
  search_id: string;
  resource_ref: string;
  candidate: string; // JSON PeerCandidate
  completeness: string | null;
  match_evidence: string;
  peer_score: number;
  decision: string;
  reason: string | null;
  captured_at: string;
}

export interface SoulseekPeerHistoryTable {
  username: string;
  successes: number;
  failures: number;
  last_result: string | null;
  updated_at: string;
}

export interface SoulseekTransfersTable {
  id: string;
  resource_ref: string;
  album_identity_id: string;
  snapshot_id: string | null;
  username: string;
  candidate: string; // JSON PeerCandidate
  state: string; // queued|downloading|completed|needs_review|imported|failed
  completed_path: string | null;
  error: string | null;
  correlation_id: string | null;
  created_at: string;
  updated_at: string;
}

// -- creator / web media (migration 0022) -----------------------------------

export type CreatorContentKind =
  "video" | "short" | "livestream" | "vod" | "premiere" | "audio" | "clip" | "unknown";

export interface CreatorsTable {
  identity_id: string;
  provider: string;
  provider_channel_id: string;
  name: string;
  handle: string | null;
  description: string | null;
  image_url: string | null;
  monitored: number;
  root_folder: string | null;
  representation_profile_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreatorMediaTable {
  identity_id: string;
  creator_identity_id: string | null;
  provider: string;
  provider_media_id: string;
  title: string;
  url: string;
  content_kind: CreatorContentKind;
  live_status: string | null;
  published_at: string | null;
  duration_seconds: number | null;
  description: string | null;
  language: string | null;
  monitored: number;
  wanted: number;
  file_asset_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreatorSourceMembershipsTable {
  media_identity_id: string;
  source_id: string;
  source_kind: string;
  position: number | null;
  observed_at: string;
  removed_at: string | null;
}

export interface CreatorExtractionSnapshotsTable {
  id: string;
  media_identity_id: string;
  provider_media_id: string;
  channel_id: string | null;
  playlist_ids: string;
  title: string;
  published_at: string | null;
  extractor_version: string | null;
  format_candidates: string;
  selected_format: string | null;
  subtitles: string;
  assets: string;
  source_url: string;
  policy_version: string | null;
  effective_policy: string | null;
  captured_at: string;
}

export interface CreatorMediaFailuresTable {
  media_identity_id: string;
  kind: string;
  permanent: number;
  attempts: number;
  last_error: string | null;
  next_retry_at: string | null;
  updated_at: string;
}

// -- podcasts (migration 0021) ----------------------------------------------

export interface PodcastShowsTable {
  identity_id: string;
  title: string;
  feed_url: string;
  author: string | null;
  description: string | null;
  image_url: string | null;
  language: string | null;
  monitored: number;
  root_folder: string | null;
  retention_keep_recent: number | null;
  /** migration 0110 */
  retention_max_age_days: number | null;
  retention_listened_only: Generated<number>;
  /** migration 0293 (FE091): remove an episode this many days after it was listened to; null = off */
  retention_listened_days?: number | null;
  created_at: string;
  updated_at: string;
  /** migration 0063 */
  link: string | null;
  /** JSON string[] */
  categories: string | null;
  /** null = unknown */
  explicit: number | null;
  feed_etag: string | null;
  feed_last_modified: string | null;
  /** migration 0064 — sealed JSON { username, password } for private feeds */
  feed_auth: string | null;
  /** migration 0065 — Podcasting 2.0 extras JSON (persons, funding, live items) */
  extras: string | null;
}

// -- media-server watched state (migration 0125) ------------------------------
export interface MediaServerPlayStatesTable {
  integration_id: string;
  file_asset_id: string;
  /** 1 when the server reports the file's item as played */
  played: number;
  last_played_at: string | null;
  observed_at: string;
  file_size_bytes: number | string | null;
  file_mtime: string | null;
}

// -- periodicals (migration 0124) --------------------------------------------
export interface PeriodicalPublicationsTable {
  retention_action: Generated<"recycle" | "archive">;
  archive_root_folder_id: Generated<string | null>;
  archive_actor_id: Generated<string | null>;
  retention_revision: Generated<string | null>;
  identity_id: string;
  title: string;
  publisher: string | null;
  description: string | null;
  language: string | null;
  feed_url: string;
  feed_etag: string | null;
  feed_last_modified: string | null;
  root_folder: string | null;
  monitored: number;
  /** JSON array of accepted formats */
  formats: string;
  retention_keep_latest: number | null;
  created_at: string;
  updated_at: string;
}

export interface PeriodicalVolumesTable {
  id: string;
  publication_identity_id: string;
  label: string;
  created_at: string;
}

export interface PeriodicalIssuesTable {
  identity_id: string;
  publication_identity_id: string;
  volume_id: string;
  guid: string;
  title: string;
  published_at: string | null;
  enclosure_url: string | null;
  enclosure_type: string | null;
  enclosure_length: number | null;
  format: string | null;
  monitored: number;
  wanted: number;
  file_asset_id: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface PodcastEpisodesTable {
  identity_id: string;
  show_identity_id: string;
  guid: string;
  title: string;
  enclosure_url: string | null;
  enclosure_type: string | null;
  published_at: string | null;
  duration_seconds: number | null;
  season: number | null;
  episode: number | null;
  description: string | null;
  monitored: number;
  wanted: number;
  file_asset_id: string | null;
  created_at: string;
  updated_at: string;
  /** migration 0063 */
  image_url: string | null;
  episode_type: string | null;
  link: string | null;
  enclosure_length: number | null;
  chapters_url: string | null;
  transcript_url: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  /** migration 0065 — Podcasting 2.0 extras JSON (persons, alternate enclosures) */
  extras: string | null;
  /** migration 0110 — a favorite is never removed by retention */
  favorite: Generated<number>;
  listened_at: string | null;
  /** migration 0112 — the feed replaced the enclosure of a downloaded episode (review only) */
  revision_detected_at: string | null;
  revision_previous_url: string | null;
  revision_previous_length: number | null;
}

// -- comics domain (migration 0018) -----------------------------------------

export type ComicSeriesStatus = "ongoing" | "ended" | "cancelled" | "unknown";
export type ComicIssueKind = "numbered" | "annual" | "special" | "one-shot" | "collected" | "named";
export type ComicEditionType = "single" | "annual" | "one-shot" | "tpb" | "hardcover" | "omnibus";

export interface ComicSeriesTable {
  quality_profile_id: Generated<string | null>;
  identity_id: string;
  title: string;
  sort_title: string;
  publisher: string | null;
  start_year: number | null;
  description: string | null;
  cover_url: string | null;
  status: ComicSeriesStatus;
  monitored: number;
  monitor_new_issues: number;
  root_folder: string | null;
  total_issues: number | null;
  created_at: string;
  updated_at: string;
}

export interface ComicIssuesTable {
  detected_archive_format: "cbz" | "cbr" | "pdf" | null;
  observed_page_count: number | null;
  observed_page_count_source: string | null;
  declared_page_count: number | null;
  declared_page_count_source: string | null;
  identity_id: string;
  series_identity_id: string;
  issue_identifier: string;
  issue_sort_key: string;
  issue_number: number | null;
  issue_kind: ComicIssueKind;
  edition_type: ComicEditionType;
  title: string | null;
  cover_date: string | null;
  store_date: string | null;
  description: string | null;
  cover_url: string | null;
  monitored: number;
  wanted: number;
  file_asset_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ComicStoryArcsTable {
  id: string;
  name: string;
  publisher: string | null;
  description: string | null;
  external_ref: string | null;
  monitored: number;
  created_at: string;
  updated_at: string;
}

export interface ComicArcIssuesTable {
  arc_id: string;
  position: number;
  issue_identity_id: string | null;
  series_title: string;
  issue_identifier: string;
}

export interface ComicReadingListsTable {
  id: string;
  name: string;
  description: string | null;
  source: string;
  created_at: string;
  updated_at: string;
  archived_at: Generated<string | null>;
}

export interface ComicReadingListItemsTable {
  cbl_volume_year: Generated<number | null>;
  list_id: string;
  position: number;
  issue_identity_id: string | null;
  series_title: string;
  issue_identifier: string;
}

// -- MonitorableSource (migration 0016) -------------------------------------

export type MonitoringMode =
  "discover_only" | "review" | "future_only" | "auto_future" | "future_filtered" | "paused";

export type DiscoveredItemState =
  "discovered" | "review" | "accepted" | "acquiring" | "acquired" | "skipped" | "ignored";

export interface MonitorableSourcesTable {
  id: string;
  kind: string;
  provider: string;
  locator: string;
  label: string;
  identity_ref: string | null;
  mode: MonitoringMode;
  filter: string;
  policy: string;
  cursor: string | null;
  backfill_state: string | null;
  paused: number;
  poll_interval_seconds: number;
  next_check_at: string;
  last_check_at: string | null;
  last_success_at: string | null;
  last_change_at: string | null;
  last_error: string | null;
  /** monitor execution fence (H-monitor): bumped on claim; finalizing writes must match it */
  check_generation: number;
  /** V3-H10b — backfill execution fence (independent of check_generation) */
  backfill_generation: number;
  created_at: string;
  updated_at: string;
}

export interface DiscoveredItemsTable {
  id: string;
  source_id: string;
  external_id: string;
  title: string;
  published_at: string | null;
  metadata: string;
  state: DiscoveredItemState;
  reason: string | null;
  discovered_at: string;
  updated_at: string;
}

// -- metadata provider resilience (migration 0015) --------------------------

export interface MetadataCacheTable {
  cache_key: string;
  provider: string;
  domain: string;
  payload: string;
  fetched_at: string;
  expires_at: string;
}

export interface MetadataProviderHealthTable {
  provider: string;
  ok_count: number;
  fail_count: number;
  consecutive_failures: number;
  last_ok_at: string | null;
  last_fail_at: string | null;
  last_error: string | null;
  last_latency_ms: number | null;
  breaker_open_until: string | null;
  updated_at: string;
}

// -- metadata provider credentials (migration 0017) -------------------------

export interface MetadataProviderCredentialsTable {
  provider: string;
  secrets: string; // JSON {credentialKey: value}; redacted on API read, never re-exposed
  created_at: string;
  updated_at: string;
}

// -- representation model (migration 0013) ----------------------------------

export type RepresentationStatus = "wanted" | "filled" | "upgradable" | "unmet";

export interface SeriesNativeMonitorRevisionsTable {
  series_identity_id: string;
  revision: number;
}

export interface EpisodeMonitorOriginsTable {
  episode_identity_id: string;
  origin: "metadata" | "native-episode" | "native-season" | "reapply";
}

export interface SeriesSlotSeasonMonitorIntentsTable {
  series_identity_id: string;
  slot_key: string;
  season_number: number;
  monitored: number;
}

export interface SeriesSlotMonitorIntentsTable {
  series_identity_id: string;
  slot_key: string;
  monitored: number;
  revision: number;
  updated_at: string;
}

export interface VideoRootOverrideColumns {
  slot_key: string;
  root_folder_id: string | null;
  revision: number;
  pending_move_token: string | null;
  previous_root_folder_id: string | null;
  updated_at: string;
}
export interface MovieRepresentationRootOverridesTable extends VideoRootOverrideColumns { movie_identity_id: string; }
export interface SeriesRepresentationRootOverridesTable extends VideoRootOverrideColumns { series_identity_id: string; }

export interface RootFoldersTable {
  id: string;
  domain: string;
  path: string;
  label: string;
  created_at: string;
}

export interface RepresentationProfilesTable {
  id: string;
  name: string;
  domain: string;
  /** JSON RepresentationSlot[] */
  slots: string;
  is_default: number;
  created_at: string;
  updated_at: string;
}

export interface MovieRepresentationsTable {
  id: string;
  edition_id: string;
  slot_key: string;
  quality_profile_id: string | null;
  root_folder_id: string | null;
  monitored: number;
  status: RepresentationStatus;
  created_at: string;
  updated_at: string;
}

export interface MovieRepresentationFilesTable {
  representation_id: string;
  file_asset_id: string;
}

export interface EpisodeRepresentationsTable {
  id: string;
  episode_identity_id: string;
  slot_key: string;
  quality_profile_id: string | null;
  root_folder_id: string | null;
  monitored: number;
  status: RepresentationStatus;
  created_at: string;
  updated_at: string;
}

export interface EpisodeRepresentationFilesTable {
  representation_id: string;
  file_asset_id: string;
}

// -- migration center (migration 0011) --------------------------------------

/** migration 0296 (ST119): review marks on migration "decision required" notes */
export interface MigrationConflictReviewsTable {
  source_location: string;
  area: string;
  name: string;
  reason_hash: string;
  state: "handled" | "later";
  actor_id: string | null;
  reviewed_at: string;
}

/** migration 0295 (FE092): watched state from the linked Trakt account (presentation only) */
export interface TraktWatchedTable {
  identity_id: string;
  kind: "movie" | "episode";
  last_watched_at: string | null;
  plays: Generated<number>;
  synced_at: string;
}

/** migration 0294 (ST122): read-only grab/import history copied from Radarr/Sonarr */
export interface ArrHistoryImportsTable {
  source_id: string;
  source_app: string;
  source_location: string;
  event_type: string;
  source_title: string;
  occurred_at: string;
  quality: string | null;
  indexer: string | null;
  tmdb_id: number | null;
  tvdb_id: number | null;
  season_number: number | null;
  episode_number: number | null;
  imported_at: string;
}

export interface MigrationReportsTable {
  id: string;
  source_app: string;
  source_version: string | null;
  source_location: string;
  mode:
    | "preview"
    | "apply"
    | "quality-bases-preview"
    | "files-preview"
    | "files-apply"
    | "radarr-links-rules-preview"
    | "radarr-ignored-phrase-removal-preview"
    | "sonarr-links-rules-preview"
    | "indexers-preview"
    /** ST120: operator-selected takeover of indexers that existed only in Prowlarr */
    | "indexers-apply"
    | "takeover-preview"
    | "takeover-transition"
    | "adoption-preview"
    | "adoption-apply"
    /** Reviewed episode pin of an adopted season/multi-season pack (source_location grab:<id>). */
    | "adoption-pack-pin"
    /** Undo of an adopted grab that never imported (source_location grab:<id>). */
    | "adoption-release"
    /** Batch adoption proposal audit (source_location batch:<id>). */
    | "adoption-batch";
  /** REDACTED plan JSON — reports never store raw secrets */
  plan: string;
  result: string | null;
  created_at: string;
  /** deterministic hash of the FULL plan (R7) — apply verifies the rebuilt plan matches this */
  plan_hash: string | null;
}

export interface AppSettingsTable {
  key: string;
  value: string;
  updated_at: string;
}

export interface LoginLockoutsTable {
  lock_key: string;
  failures: number;
  locked_until: string | null;
  updated_at: string;
}

// -- external integrations (migration 0010) ---------------------------------

/** Stable numeric ids handed to Sonarr/Radarr-compat consumers (Seerr). Never re-issued. */
export interface CompatIdSequenceTable {
  id: string;
  next_value: number;
}

export interface CompatNumericIdsTable {
  numeric_id: number;
  resource_ref: string;
  created_at: string;
}

export interface CompatTagsTable {
  id: number;
  label: string;
  created_at: string;
}

export interface ResourceTagsTable {
  resource_ref: string;
  tag_id: number;
  created_at: string;
}

export type IntegrationKind =
  "seerr" | "tdarr" | "plex" | "jellyfin" | "emby" | "slskd" | "audiobookshelf" | "kavita" | "komga" | "navidrome" | "lastfm" | "romm" | "booklore" | "cross-seed" | "calibre";

export interface IntegrationsTable {
  id: string;
  kind: IntegrationKind;
  name: string;
  /** JSON: url/credentials/options (redacted in every API response) */
  settings: string;
  enabled: number;
  /** JSON {ok, version?, detail?} from the last test/poll */
  last_health: string | null;
  last_health_at: string | null;
  created_at: string;
  updated_at: string;
}

export type NotificationKind =
  | "webhook" | "discord" | "slack" | "telegram" | "pushover" | "gotify" | "ntfy" | "smtp" | "webpush"
  | "arr-webhook" | "notifiarr" | "apprise" | "custom-script" | "pushbullet" | "join" | "signal";

export interface NotificationTargetsTable {
  id: string;
  kind: NotificationKind;
  name: string;
  /** JSON per-kind delivery config (redacted in every API response) */
  settings: string;
  /** JSON event-type patterns, e.g. ["grab.*","import.*"] */
  events: string;
  enabled: number;
  created_at: string;
  updated_at: string;
  /** delivery health — "is this channel actually working?" */
  health: string;
  last_success_at: string | null;
  last_failure_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  /** ST087: set after repeated failures; deliveries are dropped until the operator resumes it */
  paused_at?: string | null;
  /** ST089 (0241): "compact" = title and one short line; NULL/"extended" = the full message */
  message_format?: string | null;
}
/** §26 — where a managed policy set comes from, pinned to a revision the operator chose. */
export interface PolicySourcesTable {
  id: string;
  kind: string;
  name: string;
  url: string | null;
  pinned_revision: string | null;
  last_synced_revision: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  enabled: number;
  auto_adopt: number;
  created_at: string;
  updated_at: string;
}

export type ManagedItemMode = "managed" | "override" | "ignored";

/** §27–§30 — what a source owns, and the operator's decision where they disagree with it. */
export interface ManagedItemsTable {
  id: string;
  source_id: string;
  kind: string;
  external_id: string | null;
  name: string;
  desired_hash: string;
  revision: string | null;
  mode: ManagedItemMode;
  override_reason: string | null;
  adopted_at: string | null;
  deprecated_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NotificationRulesTable {
  id: string;
  target_id: string;
  name: string;
  enabled: number;
  /** lower runs first; ties broken by id so evaluation is fully deterministic */
  priority: number;
  /** JSON string[]; empty = every class */
  event_classes: string;
  min_severity: string;
  /** JSON string[]; empty = every domain */
  domains: string;
  user_id: string | null;
  /** "HH:MM-HH:MM" window during which non-critical delivery is deferred */
  quiet_hours: string | null;
  quiet_hours_bypass_critical: number;
  group_window_seconds: number;
  digest: number;
  created_at: string;
  updated_at: string;
  /** FE067 (0236): 1 = new-episode news only for series watched in the last three months */
  watched_series_only: Generated<number>;
}

export interface NotificationIncidentsTable {
  id: string;
  fingerprint: string;
  rule_id: string;
  target_id: string;
  event_class: string;
  severity: string;
  domain: string | null;
  resource_ref: string | null;
  title: string;
  detail: string | null;
  occurrences: number;
  first_seen_at: string;
  last_seen_at: string;
  delivered_at: string | null;
  digest_pending: number;
  deferred_until: string | null;
  correlation_id: string | null;
  /** migration 0127: "adult" hides the incident from users outside that privacy scope */
  privacy_scope: Generated<string | null>;
}

// -- subtitles (migration 0009) ---------------------------------------------

export interface LanguageProfilesTable {
  id: string;
  name: string;
  requirements: string;
  audio_exclusions: string;
  equivalences: string;
  created_at: string;
}

export interface SubtitleProvidersTable {
  id: string;
  name: string;
  kind: string;
  settings: string;
  enabled: number;
  priority: number;
  created_at: string;
}

/** Configured machine-translation endpoints; distinct from subtitle catalog/download providers. */
export interface SubtitleTranslationProvidersTable {
  id: string;
  name: string;
  kind: string;
  config_revision: string;
  settings: string;
  enabled: number;
  priority: number;
  last_health: string | null;
  last_health_at: string | null;
  last_success_at: string | null;
  last_failure_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  created_at: string;
  updated_at: string;
}

export interface SubtitleArtifactsTable {
  id: string;
  media_file_asset_id: string;
  language: string;
  forced: number;
  hearing_impaired: number;
  kind: "embedded" | "external";
  origin: "original" | "extracted" | "downloaded" | "synced" | "translated" | "transcribed" | "ocr";
  parent_artifact_id: string | null;
  path: string | null;
  stream_index: number | null;
  provider: string | null;
  score: number | null;
  format: string | null;
  superseded_at: string | null;
  created_at: string;
}

// -- deep media domains (migration 0008) ------------------------------------

export interface ArtistsTable {
  identity_id: string;
  name: string;
  sort_name: string;
  monitored: number;
  added_at: string;
  updated_at: string;
}

export interface AlbumGroupsTable {
  identity_id: string;
  artist_identity_id: string;
  title: string;
  release_year: number | null;
  first_release_date: string | null;
  album_type: "album" | "ep" | "single" | "compilation" | "live";
  monitored: number;
}

export interface AlbumEditionsTable {
  id: string;
  album_group_identity_id: string;
  name: string | null;
  is_default: number;
  disc_count: number;
  external_release_id: string | null;
  artist_credits: Generated<string | null>;
  /** JSON array of medium names indexed by disc number - 1; null entries are unknown. */
  media_formats: Generated<string | null>;
}

export interface TracksTable {
  id: string;
  album_edition_id: string;
  disc_number: number;
  track_number: number;
  title: string;
  recording_external_id: string | null;
  duration_seconds: number | null;
  monitored: number;
}

export interface TrackFileMappingsTable {
  track_id: string;
  file_asset_id: string;
}

export interface AuthorsTable {
  identity_id: string;
  name: string;
  sort_name: string;
  monitored: number;
  added_at: string;
}

/** OM038 (migration 0245): a pseudonym author linked to its primary author. */
export interface BookAuthorPseudonymsTable {
  author_identity_id: string;
  pseudonym_identity_id: string;
  created_by: string | null;
  created_at: string;
}

export interface WorksTable {
  identity_id: string;
  author_identity_id: string;
  title: string;
  series_name: string | null;
  series_position: number | null;
  first_published_year: number | null;
  monitored: number;
}

export interface BookFormatTargetsTable {
  id: string;
  work_identity_id: string;
  /** NULL follows the current default; explicit assignment never silently falls back. */
  quality_profile_id: Generated<string | null>;
  /** null = any edition of the work satisfies this format */
  edition_id: string | null;
  format: string;
  requirement: "required" | "optional";
  monitored: number;
  state: "wanted" | "fulfilled";
  fulfilled_asset_id: string | null;
  last_evaluated_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BookEditionsTable {
  id: string;
  work_identity_id: string;
  isbn: string | null;
  language: string | null;
  edition_name: string | null;
  kind: "ebook" | "audiobook" | "print-ref";
  narrator: string | null;
  monitored: number;
}

export interface BookEditionBibliographyTable {
  edition_id: string;
  binding_hash: string;
  provider_value: string | null;
  manual_credits: string | null;
  fetched_at: string | null;
  updated_at: string;
}

export interface BookEditionMetadataFieldsTable {
  edition_id: string;
  field: string;
  value_json: string;
  source_provider: string;
  locked: number;
  locked_at: string;
  updated_at: string;
}

export interface EditionFormatAssetsTable {
  edition_id: string;
  file_asset_id: string;
  format: string;
  part_number: number | null;
}

// -- first-class audiobooks (M39) -------------------------------------------
export type AudiobookRepresentationStatus =
  | "wanted"
  | "validating"
  | "filled"
  | "incomplete"
  | "failed"
  /** files recycled by a reviewed "keep monitoring" deletion; history kept, acquirable again */
  | "retired";
export type AudiobookPartStatus = "expected" | "present" | "missing" | "duplicate";
export type AudiobookChapterSource = "embedded" | "provider" | "manual";

export interface MusicRenditionDesiredAssignmentsTable {
  representation_id: string;
  profile_id: string;
  root_folder_id: string;
  audio_target: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface AudiobookDesiredAssignmentsTable {
  edition_identity_id: string;
  quality_profile_id: string | null;
  root_folder_id: string | null;
  audio_target: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

/** Ledger #286 (migration 0133): one wanted extra representation beside the current copy. */
export interface AudiobookRepresentationWishesTable {
  id: string;
  edition_identity_id: string;
  purpose: "alternative" | "upgrade";
  /** JSON AudioRenditionTarget; null = follow the edition's current profile target (upgrade) */
  audio_target: string | null;
  label: string;
  source_representation_id: string | null;
  status: "wanted" | "filled" | "cancelled";
  representation_id: string | null;
  reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** Ledger #286 (migration 0133): durable marker of one reviewed representation retirement. */
export interface AudiobookRepresentationRetirementsTable {
  representation_id: string;
  edition_identity_id: string;
  replacement_representation_id: string;
  state: "retiring" | "retired" | "review";
  plan_id: string | null;
  reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AudiobookEditionsTable {
  identity_id: string;
  work_identity_id: string;
  subtitle: string | null;
  language: string | null;
  abridged: number | null; // null=unknown, 0=unabridged, 1=abridged
  publisher: string | null;
  publication_date: string | null;
  isbn: string | null;
  total_duration_seconds: number | null;
  expected_part_count: number | null;
  quality_profile_id: string | null;
  monitored: number;
  manual_locks: string; // JSON string[]
  created_at: string;
  updated_at: string;
}

export interface AudiobookNarratorsTable {
  edition_identity_id: string;
  position: number;
  name: string;
  sort_name: string;
}

export interface AudiobookRepresentationsTable {
  id: string;
  edition_identity_id: string;
  kind: "multi-file" | "single-file";
  container: string | null;
  quality: string | null;
  source: "acquired" | "generated";
  total_duration_seconds: number | null;
  part_count: number;
  is_default: number;
  status: AudiobookRepresentationStatus;
  provenance: string | null;
  created_at: string;
  updated_at: string;
}

export interface AudiobookPartsTable {
  id: string;
  representation_id: string;
  disc_number: number | null;
  part_number: number;
  file_asset_id: string | null;
  title: string | null;
  duration_seconds: number | null;
  status: AudiobookPartStatus;
}

export interface AudiobookChaptersTable {
  id: string;
  edition_identity_id: string;
  idx: number;
  title: string;
  start_seconds: number;
  end_seconds: number | null;
  source: AudiobookChapterSource;
  locked: number;
  provenance: string | null;
}

// -- hierarchical policy layer (M27) ----------------------------------------
export type PolicyScopeType =
  "global" | "domain" | "library" | "source" | "tag" | "entity" | "edition" | "representation";

export interface PolicyAssignmentsTable {
  id: string;
  scope_type: PolicyScopeType;
  scope_id: string | null;
  fields: string; // JSON partial policy document
  conditions: string | null; // JSON [{path,op,value}]
  priority: number;
  version: number;
  enabled: number;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface PolicyTemplatesTable {
  id: string;
  name: string;
  domain: string | null;
  fields: string;
  created_at: string;
  updated_at: string;
}

export interface PolicyRevisionsTable {
  id: string;
  assignment_id: string;
  version: number;
  fields: string;
  changed_at: string;
  actor: string | null;
}

// -- torrent data ownership graph (M29) -------------------------------------
export type OwnershipOwnerKind = "torrent" | "library" | "import-source" | "recycle" | "tombstone";
export type OwnershipClassification =
  | "owned-by-library"
  | "cross-seeded"
  | "torrent-only"
  | "library-only"
  | "orphan-data"
  | "missing-data"
  | "broken-hardlink"
  | "unregistered-torrent"
  | "ownership-ambiguous";

export interface PhysicalFilesTable {
  id: string;
  device_id: string;
  inode: string;
  size_bytes: number;
  link_count: number;
  sample_hash: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

/** migration 0113 — audited operator quality correction of an imported file */
export interface FileQualityOverridesTable {
  file_asset_id: string;
  original_quality: string | null;
  quality: string;
  reason: string;
  set_by: string | null;
  set_at: string;
}

/** migration 0123 — audited audio-language corrections (TODO 142) */
export interface FileLanguageOverridesTable {
  file_asset_id: string;
  /** JSON string[] of the corrected spoken languages */
  audio_languages: string;
  /** JSON string[] of what Media Truth reported when the correction was made */
  analysed_languages: string;
  /** size:mtime of the corrected file */
  file_fingerprint: string;
  reason: string;
  set_by: string | null;
  set_at: string;
}

/** migration 0122 — Tdarr-generated secondary representations (TODO 49) */
export interface TdarrDerivationsTable {
  id: string;
  integration_id: string;
  movie_id: string;
  slot_key: string;
  source_file_asset_id: string;
  stage_path: string;
  state: "requested" | "imported" | "failed" | "cancelled";
  output_path: string | null;
  output_size: number | null;
  output_seen_at: string | null;
  imported_file_asset_id: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

/** migration 0121 — speech-to-text transcripts (TODO 297/187) */
export interface MediaTranscriptsTable {
  resource_ref: string;
  file_asset_id: string;
  format: "vtt";
  content: string;
  service: string;
  model: string;
  created_at: string;
}

/** migration 0120 — WebSub subscriptions per monitored source (TODO 21) */
export interface WebSubSubscriptionsTable {
  id: string;
  source_id: string;
  hub: string;
  topic: string;
  /** HMAC secret for push signatures; SecretBox-sealed when a master key is configured */
  secret: string;
  state: "pending" | "active" | "denied" | "failed";
  lease_expires_at: string | null;
  last_push_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/** migration 0119 — cross-provider anime ids (TODO 350) */
export interface AnimeIdMappingsTable {
  anidb_id: number;
  anilist_id: number | null;
  mal_id: number | null;
  tvdb_id: number | null;
  tvdb_season: number | null;
  tmdb_id: number | null;
  kind: string | null;
  synced_at: string;
}

/** migration 0118 — scene numbering per episode from TheXEM (TODO 272) */
export interface SceneMappingsTable {
  episode_identity_id: string;
  series_identity_id: string;
  scene_season: number | null;
  scene_episode: number | null;
  scene_absolute: number | null;
  source: string;
  fetched_at: string;
}

/** migration 0117 — last upgrade probe per creator media item (TODO 15/16) */
export interface CreatorUpgradeChecksTable {
  media_identity_id: string;
  checked_at: string;
  current_height: number | null;
  best_height: number | null;
  outcome: string;
}

/** migration 0116 — upcoming/live creator streams waiting for their final VOD */
export interface CreatorPendingVodsTable {
  media_identity_id: string;
  representation: string;
  source_id: string | null;
  created_at: string;
  last_checked_at: string | null;
  checks: Generated<number>;
  gave_up_at: string | null;
}

/** migration 0115 — operator-curated links between library items across domains */
export interface MediaRelationsTable {
  id: string;
  from_ref: string;
  to_ref: string;
  kind: string;
  created_by: string | null;
  created_at: string;
}

/** migration 0114 — audited release-group correction bound to the file identity */
export interface FileReleaseGroupOverridesTable {
  file_asset_id: string;
  release_group: string;
  reason: string;
  device_id: string | null;
  inode: string | null;
  size_bytes: number;
  quick_hash: string | null;
  active: Generated<number>;
  set_by: string | null;
  set_at: string;
}

/** migration 0126 — audited custom-format correction bound to the file identity */
export interface FileCustomFormatOverridesTable {
  file_asset_id: string;
  /** JSON array of custom_formats.id */
  format_ids: string;
  reason: string;
  device_id: string | null;
  inode: string | null;
  size_bytes: number;
  quick_hash: string | null;
  active: Generated<number>;
  set_by: string | null;
  set_at: string;
}

export interface OwnershipClaimsTable {
  id: string;
  physical_file_id: string;
  owner_kind: OwnershipOwnerKind;
  owner_ref: string;
  path: string;
  active: number;
  created_at: string;
  removed_at: string | null;
}

// -- review-only exact-audio duplicate evidence (migration 0075) -----------

export type IntegrityDuplicatePlanStatus =
  "review_required" | "approved" | "stale" | "ready_for_journal";

export interface IntegrityDuplicatePlansTable {
  id: string;
  status: IntegrityDuplicatePlanStatus;
  plan_hash: string;
  /** Server-only serialized DuplicateRepairPlan; its paths and fingerprints are never API output. */
  plan: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  last_revalidated_at: string | null;
  /** Sanitized revalidation summary: asset IDs and mismatch field codes only. */
  revalidation: string | null;
}

export interface OwnedTorrentsTable {
  id: string;
  client_id: string;
  hash: string;
  name: string;
  save_path: string | null;
  category: string | null;
  tags: string | null;
  state: string | null;
  progress: number | null;
  tracker: string | null;
  ratio: number | null;
  seed_time_seconds: number | null;
  seed_contract: string | null;
  mediarr_ref: string | null;
  missing: number;
  last_seen_at: string;
}

export interface TorrentContentTable {
  id: string;
  torrent_id: string;
  rel_path: string;
  abs_path: string;
  size_bytes: number;
  physical_file_id: string | null;
  missing: number;
}

export interface MangaSeriesTable {
  identity_id: string;
  title: string;
  monitored: number;
}

export interface MangaChaptersTable {
  id: string;
  series_identity_id: string;
  chapter_number: number;
  volume_number: number | null;
  title: string | null;
  source_key: string;
  source_chapter_id: string | null;
  language: string | null;
  scanlation_group: string | null;
  monitored: number;
  file_asset_id: string | null;
}

export interface GamePlatformsTable {
  id: string;
  name: string;
  maker: string | null;
}

export interface GamesTable {
  identity_id: string;
  platform_id: string;
  title: string;
  monitored: number;
}

/** OM092 (0205): an operator-supplied No-Intro/Redump DAT, imported locally. */
export interface GameDatFilesTable {
  id: string;
  name: string;
  description: string | null;
  version: string | null;
  source: "no-intro" | "redump" | "other";
  file_name: string | null;
  sha256: string;
  rom_count: number;
  imported_at: string;
  imported_by: string | null;
}

export interface GameDatRomsTable {
  dat_id: string;
  game_name: string;
  rom_name: string;
  rom_name_lower: string;
  size_bytes: number | null;
  crc32: string | null;
  md5: string | null;
  sha1: string | null;
}

/** OM092 (0205): read-only hashes of one game file, valid while size and mtime match. */
export interface GameDumpChecksTable {
  file_asset_id: string;
  size_bytes: number;
  mtime: string | null;
  crc32: string | null;
  sha1: string | null;
  checked_at: string;
  note: string | null;
}

export interface GameEditionsTable {
  id: string;
  game_identity_id: string;
  region: string | null;
  revision: string | null;
  disc_number: number | null;
  file_asset_id: string | null;
  directory_path: string | null;
  directory_size_bytes: number | null;
}

export interface VideoSourcesTable {
  identity_id: string;
  site: string;
  creator_name: string;
  source_url: string;
  monitored: number;
}

export interface VideosTable {
  id: string;
  source_identity_id: string;
  title: string;
  external_video_id: string | null;
  published_at: string | null;
  monitored: number;
  file_asset_id: string | null;
}

export interface CoursesTable {
  identity_id: string;
  title: string;
  site: string | null;
  creator: string | null;
  monitored: number;
  /** 0329: optional plain-text description entered by the operator */
  description: string | null;
}

export interface CourseLessonsTable {
  id: string;
  course_identity_id: string;
  module_name: string | null;
  module_position: number | null;
  lesson_position: number;
  title: string;
  file_asset_id: string | null;
}

/** 0329: one account's place in one course lesson (resume position and finished state). */
export interface CourseLessonProgressTable {
  user_id: string;
  lesson_id: string;
  position_seconds: number;
  duration_seconds: number | null;
  finished: number;
  updated_at: string;
}

/** 0335: the music wanted sweep's per-album round (indexers first, then one Soulseek handover). */
export interface MusicAlbumAcquisitionsTable {
  album_identity_id: string;
  round_started_at: string | null;
  last_searched_at: string | null;
  search_count: Generated<number>;
  first_grab_at: string | null;
  soulseek_requested_at: string | null;
  next_attempt_at: string | null;
  last_outcome: string | null;
  updated_at: string;
}

/** 0345: an administrator acknowledged a finished failure; it leaves the Activity Attention tab. */
export interface ActivityAttentionDismissalsTable {
  /** the activity id, e.g. `grab:<id>` or `job:<id>` */
  activity_id: string;
  dismissed_at: string;
  dismissed_by: string | null;
}

export interface AdultScenesTable {
  identity_id: string;
  title: string;
  /** display cache of the studio name; studio_identity_id is the link */
  studio: string | null;
  site: string | null;
  release_date: string | null;
  /** display cache (JSON string[]); adult_scene_performers is the link */
  performers: string | null;
  monitored: number;
  file_asset_id: string | null;
  /** migration 0127 */
  content_kind: Generated<"scene" | "movie">;
  studio_identity_id: string | null;
  stashdb_id: string | null;
  code: string | null;
  details: string | null;
  duration_seconds: number | null;
  image_url: string | null;
  wanted: Generated<number>;
  quality_profile_id: string | null;
  last_search_at: string | null;
  last_error: string | null;
  created_at: Generated<string>;
  updated_at: Generated<string>;
}

/** migration 0127 */
export interface AdultStudiosTable {
  identity_id: string;
  name: string;
  parent_identity_id: string | null;
  stashdb_id: string | null;
  url: string | null;
  image_url: string | null;
  created_at: string;
  updated_at: string;
}

/** migration 0127 */
export interface AdultPerformersTable {
  identity_id: string;
  name: string;
  disambiguation: string | null;
  /** JSON string[] */
  aliases: string | null;
  gender: string | null;
  stashdb_id: string | null;
  image_url: string | null;
  created_at: string;
  updated_at: string;
}

/** migration 0127 */
export interface AdultScenePerformersTable {
  scene_identity_id: string;
  performer_identity_id: string;
  as_name: string | null;
}

/** migration 0127 — explicit, audited per-user permissions (only "adult" today) */
export interface UserPermissionsTable {
  user_id: string;
  permission: "adult";
  granted_by: string | null;
  granted_at: string;
}

/** migration 0127 — correlations whose jobs/events/grabs belong to a private domain */
export interface PrivacyCorrelationsTable {
  correlation_id: string;
  scope: "adult";
  created_at: string;
}

export interface ListSourcesTable {
  id: string;
  name: string;
  kind: string;
  domain: string;
  url: string | null;
  settings: string;
  enabled: number;
  policy: string;
  created_at: string;
  interval_minutes: number;
  /** ST062 (0150): at most this many new titles per sync run */
  max_additions_per_run?: number | undefined;
  /** ST063 (0280): nothing | unmonitor | review when a title leaves the list; never delete */
  on_removal?: string | undefined;
  last_run_at: string | null;
  next_run_at: string | null;
  last_error: string | null;
  health: string;
  items_last_run: number;
  target_root: string | null;
  quality_profile_id: string | null;
  /** all | future-only | none */
  monitor_mode: string;
  filters: string;
  tags: string;
  updated_at: string | null;
}

export interface ListExclusionsTable {
  id: string;
  /** null = excluded from EVERY list */
  source_id: string | null;
  external_key: string | null;
  title: string;
  year: number | null;
  reason: string;
  created_at: string;
  created_by: string | null;
}

/**
 * Why an entity left the library. `manually_deleted` means the operator decided, and an Import List
 * must not overrule that on its next sync.
 */
export type DeletionReason =
  | "never_acquired"
  | "acquisition_failed"
  | "manually_deleted"
  | "externally_deleted_unknown"
  | "storage_offline"
  | "representation_retired"
  | "moved_unknown"
  | "operator_deleted"
  | "retention_pruned"
  | "duplicate_removed"
  | "replaced"
  | "policy_removed"
  | "other";

export interface DeletionTombstonesTable {
  id: string;
  resource_ref: string | null;
  identity_id: string | null;
  title: string;
  year: number | null;
  reason: DeletionReason;
  detail: string | null;
  blocks_reacquire: number;
  created_at: string;
  created_by: string | null;
  cleared_at: string | null;
}

export type AcquisitionExclusionScope = "global" | "domain" | "item" | "representation";

export interface AcquisitionExclusionsTable {
  id: string;
  scope_type: AcquisitionExclusionScope;
  domain: string | null;
  resource_ref: string | null;
  title: string;
  reason: string;
  detail: string | null;
  created_at: string;
  created_by: string | null;
  cleared_at: string | null;
  cleared_by: string | null;
}

export interface ListItemsTable {
  id: string;
  source_id: string;
  external_key: string;
  title: string;
  year: number | null;
  resolved_identity_id: string | null;
  first_seen_at: string;
  last_seen_at: string;
  absent_since: string | null;
  /** ST063 (0280): the removal choice applied to this absent title (null = none applied yet) */
  removal_outcome?: string | null | undefined;
  removal_applied_at?: string | null | undefined;
}

// -- release intelligence / policy (migration 0007) -------------------------

export interface QualityProfilesTable {
  comic_policy: Generated<string | null>;
  id: string;
  name: string;
  items: string;
  quality_groups: Generated<string | null>;
  audio_policy: Generated<string | null>;
  cutoff: string;
  upgrades_allowed: number;
  min_format_score: number;
  cutoff_format_score: number | null;
  format_scores: string;
  size_limits: string;
  created_at: string;
  updated_at: string;
}

export interface ReleaseRestrictionsTable {
  id: string;
  name: string;
  enabled: number;
  mode: string;
  scope_type: string;
  scope_id: string | null;
  alternatives: string;
  preference_score: number;
  version: number;
  provenance: string | null;
  created_at: string;
  updated_at: string;
}

export interface CustomFormatsTable {
  id: string;
  name: string;
  spec: string;
  media_domains: string | null;
  trash_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface DelayProfilesTable {
  id: string;
  name: string;
  preferred_protocol: "torrent" | "usenet" | "either";
  torrent_delay_minutes: number;
  usenet_delay_minutes: number;
  bypass_above_format_score: number | null;
  /** 0322: 1 = a release in the profile's highest allowed quality on the preferred protocol is not delayed */
  bypass_if_highest_quality: Generated<number>;
  created_at: string;
  /** ST040: JSON media-domain keys, or null = every domain. */
  media_domains: string | null;
  /** ST040: JSON compat tag ids, or null = no tag restriction. */
  tag_ids: string | null;
}

export interface DecisionSnapshotsTable {
  id: string;
  resource_ref: string | null;
  search_attempt_id: string | null;
  profile_id: string | null;
  config_fingerprint: string;
  candidates: string;
  winner_title: string | null;
  decided_at: string;
  correlation_id: string;
  /** Exact effective DecisionPolicy JSON; null for snapshots recorded before migration 0108. */
  policy: string | null;
  /** Full sha256 over `policy`; config_fingerprint remains the historical 16-hex short form. */
  policy_version: string | null;
  /** Winner/second-choice rationale and representation routing context. */
  ranking: string | null;
  /** Bounded release-group input for historical replay; null when absent or over budget. */
  inputs: string | null;
}

export interface CampaignsTable {
  id: string;
  name: string;
  type: "missing" | "cutoff" | "upgrade";
  domain: string | null;
  state: "active" | "paused" | "completed" | "cancelled";
  batch_size: number;
  cooldown_hours: number;
  max_queue_depth: number;
  cursor: string | null;
  last_serviced_at: string | null;
  items_searched: number;
  items_found: number;
  created_at: string;
  updated_at: string;
}

export interface ConfigDocsTable {
  id: string;
  kind: string;
  version: number;
  content: string;
  source: string;
  source_detail: string | null;
  comment: string | null;
  applied_at: string | null;
  created_at: string;
}

// -- indexers (migration 0006) ----------------------------------------------

export interface IndexersTable {
  id: string;
  name: string;
  protocol: "torznab" | "newznab" | "rss" | "definition" | "getcomics";
  enabled: number;
  priority: number;
  url: string;
  api_key: string | null;
  categories: string;
  definition_id: string | null;
  settings: string;
  request_delay_ms: number | null;
  rate_limit_per_hour: number | null;
  query_limit_per_day: number | null;
  grab_limit_per_day: number | null;
  minimum_seeders: number | null;
  seed_ratio: number | null;
  seed_time_minutes: number | null;
  pack_seed_time_minutes: number | null;
  proxy: string | null;
  /** ST045: JSON string[] of media domains this indexer is switched off for; absent or [] = all on. */
  disabled_domains?: string | undefined;
  /** ST051 (0240): when a temporarily disabled indexer switches itself on again; NULL = never. */
  reenable_at?: string | null | undefined;
  created_at: string;
  updated_at: string;
}

export interface IndexerDefinitionsTable {
  id: string;
  name: string;
  yaml: string;
  source_url: string | null;
  sha256: string;
  imported_at: string;
  schema_valid: number;
  validation_errors: string | null;
}

export interface IndexerEventsTable {
  id: string;
  indexer_id: string;
  kind: "search" | "grab" | "test" | "search_reserved" | "grab_reserved";
  ok: number;
  status_code: number | null;
  duration_ms: number;
  result_count: number | null;
  error: string | null;
  occurred_at: string;
}

/** A14 — a file ffprobe could not analyse: attempt count and the backoff deadline. */
export interface MediaAnalysisFailuresTable {
  file_asset_id: string;
  attempts: number;
  failed_at: string;
  next_attempt_at: string;
  last_error: string | null;
}

export interface SearchAttemptsTable {
  id: string;
  intent: string;
  intent_hash: string;
  trigger: "interactive" | "campaign" | "rss" | "auto";
  resource_ref: string | null;
  /** Canonical representation slot for a scoped automated search; null is the legacy item-wide scope. */
  representation_slot: string | null;
  plan: string;
  dispatched_count: number;
  skipped_count: number;
  result_count: number;
  group_count: number;
  duration_ms: number;
  outcome: "completed" | "cancelled" | "failed";
  started_at: string;
  correlation_id: string;
}

export interface MusicCatalogsTable {
  artist_identity_id: string;
  current_generation_id: string | null;
  active_generation_id: string | null;
  last_generation_id: string | null;
  revision: number;
}
export interface MusicCatalogGenerationsTable {
  id: string;
  artist_identity_id: string;
  artist_mbid: string;
  status: string;
  cursor: number;
  revision: number;
  provider_total: number | null;
  received_count: number;
  skipped_count: number;
  duplicate_count: number;
  job_id: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}
/** migration 0323 — Lidarr "monitor new items": artists whose new release groups are added */
/** A kept, opted-in donor app link for the scheduled source sync (0326). `api_key` is sealed. */
export interface SourceLinksTable {
  id: string;
  app: string;
  location: string;
  api_key: string;
  path_mappings: Generated<string>;
  enabled: Generated<number>;
  created_at: string;
  updated_at: string;
  last_run_at: string | null;
  last_status: string | null;
  last_detail: string | null;
}
/** What a kept source app last said about one item (0327). */
export interface SourceItemStatesTable {
  source_app: string;
  source_location: string;
  item_key: string;
  kind: string;
  resource_ref: string;
  title: string;
  donor_monitored: number;
  mediarr_owned: Generated<number>;
  missing_since: string | null;
  review: string | null;
  updated_at: string;
}
/** Per-item subtitle language profile (0328); `source` "bazarr" follows a kept Bazarr source. */
/** When the subtitle sweep or an import-triggered search last evaluated a file (0340). */
export interface SubtitleSearchStateTable {
  file_asset_id: string;
  last_searched_at: string;
  /** "sweep" or "import" */
  trigger: string;
  wanted_count: number;
}
/** One still-wanted subtitle requirement of an evaluated file, replaced on each evaluation (0340). */
export interface SubtitleWantedTable {
  file_asset_id: string;
  position: number;
  language: string;
  forced: string;
  hearing_impaired: string;
  reason: string;
  existing_score: number | null;
  recorded_at: string;
}
export interface SubtitleProfileAssignmentsTable {
  /** `movie:<identity>` or `series:<identity>` */
  resource_ref: string;
  language_profile_id: string;
  source: string;
  updated_at: string;
}
export interface MusicArtistFollowsTable {
  artist_identity_id: string;
  created_at: string;
  updated_at: string;
}
export interface MusicCatalogEntriesTable {
  generation_id: string;
  release_group_mbid: string;
  title: string;
  primary_type: string | null;
  secondary_types: string;
  first_release_date: string | null;
  release_year: number | null;
  album_type: string;
  source_offset: number;
}

/** migration 0128 — Mediarr's own VAPID key pair (one row, id "default"; private key sealed) */
export interface WebPushVapidTable {
  id: string;
  /** base64url uncompressed P-256 point (65 bytes) — the applicationServerKey browsers subscribe with */
  public_key: string;
  /** sealed (SecretBox envelope) JWK of the P-256 private key; never returned by any API */
  private_key: string;
  created_at: string;
}

/** migration 0128 — one subscribed browser/device per row, owned by the user who subscribed it */
export interface WebPushSubscriptionsTable {
  id: string;
  user_id: string;
  /** SHA-256 hex of the endpoint URL (uniqueness without storing the capability URL in clear) */
  endpoint_hash: string;
  /** sealed push endpoint URL */
  endpoint: string;
  /** the push service origin (for display and diagnostics), e.g. https://fcm.googleapis.com */
  endpoint_origin: string;
  /** sealed JSON {p256dh, auth} */
  keys: string;
  label: string | null;
  created_at: string;
  updated_at: string;
  last_success_at: string | null;
  last_error_at: string | null;
  last_error: string | null;
}

/** migration 0129 — generic Library Integrity repair plan lifecycle (master TODO 340) */
export type IntegrityRepairPlanStatus =
  | "planned"
  | "executing"
  | "completed"
  | "refused"
  | "failed";

/** migration 0129 — one durable reviewed repair plan built by a registered finding class */
export interface IntegrityRepairPlansTable {
  id: string;
  finding_class: string;
  /** SHA-256 of the canonical target, for "an open plan for this finding" lookups */
  target_key: string;
  /** canonical JSON target (server-side; may name host paths) */
  target: string;
  resource_ref: string | null;
  /** "adult" hides the plan from callers outside the adult privacy scope */
  privacy_scope: string | null;
  status: IntegrityRepairPlanStatus;
  evidence_revision: string;
  /** SHA-256 of the single-use review token (first run only, 24 h TTL); returned once, never stored */
  token_hash: string;
  mutation_op: string;
  title: string;
  /** JSON, safe to project (no host paths) */
  summary: string;
  correlation_id: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  job_id: string | null;
  refusal: string | null;
  completed_at: string | null;
}

export type IntegrityRepairStepStatus =
  | "pending"
  | "running"
  | "done"
  | "already_done"
  | "refused"
  | "failed";

/** migration 0129 — one concrete step of a repair plan with its own durable status */
export interface IntegrityRepairStepsTable {
  plan_id: string;
  ordinal: number;
  kind: string;
  description: string;
  /** JSON, server-side only */
  params: string;
  /** JSON, safe to project */
  preconditions: string;
  status: IntegrityRepairStepStatus;
  attempts: number;
  result: string | null;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

export interface TorrentRetirementsTable {
  private_scope: Generated<"adult" | null>;
  is_current: Generated<number>;
  supersedes_id: string | null;
  review_revision: string;
  id: string;
  torrent_id: string;
  client_id: string;
  external_id: string;
  grab_id: string;
  evidence_hash: string;
  config_hash: string;
  evidence_json: string | null;
  snapshot_ids: string;
  requested_by: string;
  status: "queued" | "dispatching" | "uncertain" | "needs_review" | "retired";
  job_id: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

/** OP102: a source folder the operator never wants to import (hides suggestions only). */
export interface WorkbenchIgnoredFoldersTable {
  id: string;
  root_id: string;
  relative_path: string;
  created_at: string;
}

/** FE082 (0290): a grab held back because its download client was down; no download was started. */
export interface HeldGrabsTable {
  id: string;
  resource_ref: string;
  representation_slot: string | null;
  release_title: string;
  download_client_id: string;
  correlation_id: string;
  status: "held" | "released";
  held_at: string;
  released_at: string | null;
  search_job_id: string | null;
}

/** SN099 (0286): one request for one action a role does not allow; a decision is a record only. */
export interface PermissionRequestsTable {
  id: string;
  requester_user_id: string;
  action: string;
  resource_ref: string | null;
  label: string;
  status: "pending" | "approved" | "denied";
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
}

/** SN089 (0285): one muted title; `muted_until` null = until lifted. */
export interface NotificationTitleMutesTable {
  id: string;
  resource_ref: string;
  title: string;
  muted_until: string | null;
  privacy_scope: string | null;
  created_at: string;
}

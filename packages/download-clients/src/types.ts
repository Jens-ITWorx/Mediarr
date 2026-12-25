/**
 * Capability-aware download client contract. Adapters translate one external system into these
 * normalized shapes; NOTHING outside this package branches on client kind. Every adapter must
 * report client-side job identity (hash/NZO id) and output paths — deterministic import identity
 * (M04) depends on it; the donor's fuzzy directory-walk import is the anti-goal.
 */

import type { EffectCapability } from "@mediarr/effects";
import type {
  ScopedFilmPilotAddInput,
  ScopedFilmPilotBinding,
  ScopedFilmPilotEvidence,
} from "./scoped-film-pilot.js";

export type ClientProtocol = "torrent" | "usenet" | "direct";
export type FilePriority = "skip" | "low" | "normal" | "high";

export interface FilePriorityNormalization {
  normalizedTo: FilePriority;
  warning: string;
}

/**
 * §13 — the CANONICAL capability model. Every adapter declares the same 17 capabilities, so a caller
 * (and the UI) can ask "can this client do X?" without knowing which client it is. Two rules make it
 * trustworthy, both enforced by the conformance suite in `contract.test.ts`:
 *
 *   1. a capability declared `true` MUST have its method implemented, and
 *   2. an implemented optional method MUST be declared `true`.
 *
 * So a control is never offered for something a client cannot do, and never hidden for something it
 * can. Nothing branches on `kind`; a new adapter fills in the same table.
 */
export interface ClientCapabilities {
  protocol: ClientProtocol;
  /** Exact values this adapter can preserve across write → client → read. */
  supportedFilePriorities: readonly FilePriority[];
  /** Explicit provenance for legacy/unsupported intent that the external client collapses. */
  filePriorityNormalization: Partial<Record<FilePriority, FilePriorityNormalization>>;
  /** pause and resume an existing job */
  supportsPause: boolean;
  /** remove a job from the client */
  supportsRemove: boolean;
  /** remove can also delete the downloaded data (never defaulted on) */
  supportsRemoveWithData: boolean;
  /** jobs can be filed under a category/label at add time */
  supportsCategories: boolean;
  /** the category/label of an EXISTING job can be changed */
  supportsSetCategory: boolean;
  /** queue position can be changed (top/normal) */
  supportsSetPriority: boolean;
  /** individual files within a job can be skipped or prioritized */
  supportsFilePriorities: boolean;
  /** the file list of a job can be read */
  reportsFiles: boolean;
  /** the client can be told where to place the completed payload */
  supportsMoveCompleted: boolean;
  /** seeding limits can be pushed INTO the client so they hold while Mediarr is down */
  supportsSeedPolicy: boolean;
  /** the seed policy can REMOVE at the ratio, not merely stop — destructive, so separately declared */
  supportsSeedPolicyRemoval: boolean;
  /** per-tracker announce state can be read */
  reportsTrackers: boolean;
  /** the client can be asked to re-announce now */
  supportsReannounce: boolean;
  /** global download/upload speed limits can be set (bandwidth windows) */
  supportsTransferLimits: boolean;
  /** Explicit native alternate-limit mode; absent legacy adapters do not support it. */
  supportsAlternativeSpeedLimits?: boolean;
  /** adapter can report where the completed payload lives */
  reportsOutputPath: boolean;
  /** ratio/seeding state is meaningful (torrents) */
  supportsSeedingState: boolean;
  supportsAddPaused: boolean;
  /** live download/upload speeds are reported */
  reportsTransferRates: boolean;
  /** free-form tags/labels, used to carry the Mediarr correlation id */
  supportsTags: boolean;
  /**
   * getJobs can enumerate jobs that are still downloading. When false (blackhole: an external
   * watcher consumes the dropped file and the payload only becomes visible at completion), a job's
   * ABSENCE from getJobs is NOT evidence of failure and the poller must hold rather than fail.
   */
  reportsInFlightJobs: boolean;
}

/** The capability keys, in declaration order — the conformance suite and the UI iterate this. */
export const CAPABILITY_KEYS = [
  "supportsPause",
  "supportsRemove",
  "supportsRemoveWithData",
  "supportsCategories",
  "supportsSetCategory",
  "supportsSetPriority",
  "supportsFilePriorities",
  "reportsFiles",
  "supportsMoveCompleted",
  "supportsSeedPolicy",
  "supportsSeedPolicyRemoval",
  "reportsTrackers",
  "supportsReannounce",
  "supportsTransferLimits",
  "supportsAlternativeSpeedLimits",
  "reportsOutputPath",
  "supportsSeedingState",
  "supportsAddPaused",
  "reportsTransferRates",
  "supportsTags",
  "reportsInFlightJobs",
] as const satisfies readonly (keyof ClientCapabilities)[];

/**
 * Which optional adapter METHOD backs each capability. A capability with no method entry is a
 * reporting property of `getJobs`/`add` rather than a separate call, and is verified by the adapter's
 * own tests instead.
 */
export const CAPABILITY_METHOD: Partial<
  Record<(typeof CAPABILITY_KEYS)[number], keyof DownloadClientAdapter>
> = {
  supportsPause: "pause",
  supportsRemove: "remove",
  supportsSetPriority: "setPriority",
  supportsFilePriorities: "setFilePriorities",
  reportsFiles: "getFiles",
  supportsSetCategory: "setCategory",
  supportsMoveCompleted: "setMoveCompleted",
  supportsSeedPolicy: "setSeedPolicy",
  reportsTrackers: "getTrackers",
  supportsReannounce: "reannounce",
  supportsTransferLimits: "setTransferLimits",
  supportsAlternativeSpeedLimits: "setAlternativeSpeedLimits",
};

/**
 * Build a capability table with everything OFF except what is passed. Intended for TEST DOUBLES: a
 * real adapter states all 17 explicitly, because writing them out is what forces the author to think
 * about each one. A fake only needs the handful the test is about.
 */
export function capabilityTable(
  protocol: ClientProtocol,
  overrides: Partial<Omit<ClientCapabilities, "protocol">> = {}
): ClientCapabilities {
  const base = Object.fromEntries(CAPABILITY_KEYS.map((k) => [k, false])) as unknown as Omit<
    ClientCapabilities,
    "protocol"
  >;
  return {
    ...base,
    protocol,
    // A test double that returns jobs at all reports them while downloading — matching every real
    // client except blackhole, whose fakes opt out explicitly. Defaulting this false would silently
    // switch the poller's absence handling to hold-forever for every existing fake.
    reportsInFlightJobs: true,
    supportedFilePriorities: overrides.supportsFilePriorities
      ? ["skip", "low", "normal", "high"]
      : [],
    filePriorityNormalization: {},
    ...overrides,
  };
}

/** Human copy for the capability matrix, so the UI does not invent its own wording. */
export const CAPABILITY_LABEL: Record<(typeof CAPABILITY_KEYS)[number], string> = {
  supportsPause: "Pause and resume",
  supportsRemove: "Remove job",
  supportsRemoveWithData: "Remove with data",
  supportsCategories: "Categories at add time",
  supportsSetCategory: "Change category later",
  supportsSetPriority: "Queue priority",
  supportsFilePriorities: "Per-file selection",
  reportsFiles: "File listing",
  supportsMoveCompleted: "Completed path control",
  supportsSeedPolicy: "Seed limits pushed to client",
  supportsSeedPolicyRemoval: "Remove at ratio",
  reportsTrackers: "Tracker detail",
  supportsReannounce: "Force reannounce",
  supportsTransferLimits: "Bandwidth limits",
  supportsAlternativeSpeedLimits: "Native alternative speed limits",
  reportsOutputPath: "Reports output path",
  supportsSeedingState: "Seeding state",
  supportsAddPaused: "Add paused",
  reportsTransferRates: "Live transfer rates",
  supportsTags: "Tags",
  reportsInFlightJobs: "In-flight job visibility",
};

export type NormalizedJobState =
  | "queued"
  | "downloading"
  | "paused"
  | "completed" // payload fully present; for torrents this includes actively seeding
  | "failed";

export interface ClientJob {
  externalId: string;
  name: string;
  state: NormalizedJobState;
  /** 0..1 */
  progress: number;
  /** The client is verifying, repairing, extracting or moving payload bytes. Not download stall evidence. */
  busy?: boolean;
  /** Exact client-reported completed bytes when available; absent is not equivalent to zero. */
  downloadedBytes?: number | null;
  sizeBytes: number | null;
  uploadedBytes: number | null;
  ratio: number | null;
  seedingTimeSeconds: number | null;
  etaSeconds: number | null;
  /** Optional live telemetry. Adapters leave these absent when a client cannot report them. */
  downloadSpeedBytesPerSecond?: number | null;
  uploadSpeedBytesPerSecond?: number | null;
  trackerState?: string | null;
  /**
   * OP125: the job's position in the client's own queue as the client reports it (lower = sooner).
   * Absent/null when the client has no queue or does not report one; never inferred.
   */
  queuePosition?: number | null;
  category: string | null;
  /** OP059: exact native upstream category field, including "" when cleared. Never a label,
   * configured fallback, or a value inferred from tags. Absent means no native category proof. */
  nativeCategory?: string;
  /** V3-H9 — client-side tags/labels (qBittorrent tags, Deluge labels). May carry the Mediarr
   * correlation id so a dispatch_unknown download is adoptable by correlation, not by title. */
  tags?: string[];
  /** directory the client saves into (client's own filesystem view) */
  savePath: string | null;
  /** root path of the payload (file or folder), client view */
  contentPath: string | null;
  /** torrents: still actively seeding */
  seeding: boolean;
  errorMessage: string | null;
}

export interface ClientConfig {
  id: string;
  name: string;
  kind: string;
  host: string | null;
  port: number | null;
  useSsl: boolean;
  urlBase: string | null;
  username: string | null;
  password: string | null;
  apiKey: string | null;
  category: string | null;
  /** adapter-specific extras (blackhole watch/output dirs, etc.) */
  settings: Record<string, unknown>;
}

export interface AddDownloadInput {
  /** magnet:, http(s) .torrent/.nzb URL */
  url?: string;
  /** raw .torrent/.nzb bytes when the caller already fetched them */
  fileContent?: Uint8Array;
  fileName?: string;
  category?: string;
  paused?: boolean;
  releaseTitle?: string;
  /** V3-H9 — the Mediarr correlation id (grab id). Adapters that support it attach it as a tag/label so
   * a dispatch_unknown download is adoptable by correlation, never by an ambiguous title. */
  correlationId?: string;
  /** The seeding goal of this grab, for clients that only accept seed limits when a torrent is
   * added (aria2). Clients with per-torrent limits receive it through applySeedGoal instead. */
  seedGoal?: SeedGoal;
}

export interface AddDownloadResult {
  /** deterministic client job id when resolvable at add time (infohash/NZO id); null when the
   * client cannot report one synchronously — the poller then resolves it by name/category */
  externalId: string | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  version?: string | undefined;
  message?: string | undefined;
  /** FE072: when the client's own API reports the paid account ends (ISO); absent = not reported */
  accountExpiresAt?: string | undefined;
}

/** A fresh, unfiltered inventory accepted by the configured client's authenticated protocol.
 * Absence authority is optional: legacy/partial adapters must never manufacture this proof. */
export interface ClientInventorySnapshot {
  jobs: ClientJob[];
  complete: boolean;
  authenticated: boolean;
  observedAt: string;
}
/** Used only after an adapter validated every raw member of its full-list protocol response. */
export function completeTorrentInventory(jobs: ClientJob[]): ClientInventorySnapshot {
  if (
    jobs.length > 10_000 ||
    jobs.some((job) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(job.externalId)) ||
    new Set(jobs.map((job) => job.externalId.toLowerCase())).size !== jobs.length
  )
    throw new Error("Torrent inventory is incomplete or invalid");
  return { jobs, complete: true, authenticated: true, observedAt: new Date().toISOString() };
}

/** Client API reports for configured default folders, not arbitrary category/job overrides. */
export interface ClientStorageFolder {
  role: "default-save" | "incomplete" | "complete";
  freeBytes: number | null;
  totalBytes: number | null;
  approximate: boolean;
}

export interface DownloadClientAdapter {
  readonly kind: string;
  readonly capabilities: ClientCapabilities;
  /** Configuration can narrow/choose a transport without changing the registered adapter. */
  capabilitiesFor?(config: ClientConfig): ClientCapabilities;
  testConnection(config: ClientConfig): Promise<ConnectionTestResult>;
  /** Fresh bounded upstream read. No Mediarr-host filesystem fallback. Unsupported fields stay null. */
  getStorage?(config: ClientConfig): Promise<ClientStorageFolder[]>;
  /** V3-C1: dispatching to an external client is an EXTERNAL side effect — it REQUIRES a guard-issued
   * ACQUISITION capability (asserted by each adapter), so a download cannot be started without central
   * authorization even if a caller reaches the adapter directly. */
  add(
    cap: EffectCapability,
    config: ClientConfig,
    input: AddDownloadInput
  ): Promise<AddDownloadResult>;
  /** Optional isolated dispatch. Ownership must be persisted before calling the separate resume. */
  addScopedFilmPilot?(
    cap: EffectCapability,
    config: ClientConfig,
    input: ScopedFilmPilotAddInput,
    binding: ScopedFilmPilotBinding
  ): Promise<ScopedFilmPilotEvidence>;
  resumeScopedFilmPilot?(
    cap: EffectCapability,
    config: ClientConfig,
    binding: ScopedFilmPilotBinding
  ): Promise<void>;
  verifyScopedFilmPilot?(
    config: ClientConfig,
    binding: ScopedFilmPilotBinding
  ): Promise<ScopedFilmPilotEvidence>;
  getJobs(
    config: ClientConfig,
    filter?: { category?: string; externalIds?: readonly string[] }
  ): Promise<ClientJob[]>;
  /** Full, unfiltered authenticated inventory; each call must perform a fresh provider read. */
  getJobsSnapshot?(config: ClientConfig): Promise<ClientInventorySnapshot>;
  // V4-C1c: pause/resume/setPriority mutate the EXTERNAL client's state → each REQUIRES a guard-issued
  // EXTERNAL_MUTATION capability (asserted by every adapter), so they fail closed on a direct call.
  pause?(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void>;
  resume?(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void>;
  /** V3-C1: removing a Mediarr-owned job (and, with deleteData, its downloaded files) is an EXTERNAL
   * side effect — it REQUIRES a guard-issued EXTERNAL_MUTATION capability (asserted by each adapter),
   * so it cannot run without central authorization even if a caller reaches the adapter directly.
   * deleteData must NEVER default to true. */
  remove?(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { deleteData: boolean }
  ): Promise<void>;
  setPriority?(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    priority: "top" | "normal"
  ): Promise<void>;

  // ---- contract-level depth (§34) ------------------------------------------
  // Every one of these mutates the EXTERNAL client, so each REQUIRES a guard-issued
  // EXTERNAL_MUTATION capability. They are OPTIONAL on the contract: a client that cannot do a thing
  // must not pretend to, and callers branch on `capabilities`, never on the adapter's `kind`.

  /**
   * Per-file selection. Deselecting a file is how "download only the episodes I want" and "skip the
   * 4GB sample" work. Priorities are expressed in Mediarr terms and translated per client.
   */
  setFilePriorities?(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    priorities: FilePriorityUpdate[]
  ): Promise<void>;
  /** Files in a job, so an operator/automation can decide what to deselect. */
  getFiles?(config: ClientConfig, externalId: string): Promise<ClientJobFile[]>;
  /** Move/apply the label (category) of an already-added job. */
  setCategory?(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    category: string | null
  ): Promise<void>;
  /** Fresh native semantics: future-completion policy and immediate relocation are distinct. */
  getMoveCompleted?(config: ClientConfig, externalId: string): Promise<ClientMoveCompletedState>;
  /** Native completed-path control; getMoveCompleted declares the actual effect timing. */
  setMoveCompleted?(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    options: { enabled: boolean; path?: string | null }
  ): Promise<void>;
  /** Seeding limits pushed INTO the client so it enforces them even when Mediarr is down. */
  setSeedPolicy?(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    policy: SeedPolicyUpdate
  ): Promise<void>;
  /**
   * Hand a grab's seeding goal (ratio and/or seed time from the indexer or profile) to the client
   * so it holds while Mediarr is down. Never removes a torrent; the client either stops at the goal
   * or keeps seeding when it cannot express the goal exactly, and Mediarr's cleanup gate decides.
   */
  applySeedGoal?(
    cap: EffectCapability,
    config: ClientConfig,
    externalId: string,
    goal: SeedGoal
  ): Promise<SeedHandoffResult>;
  /** Detailed tracker state — announce status per tracker, for diagnosing a stalled download. */
  getTrackers?(config: ClientConfig, externalId: string): Promise<ClientTracker[]>;
  /** Ask the client to re-announce now (recovers a stalled/unregistered-looking torrent). */
  reannounce?(cap: EffectCapability, config: ClientConfig, externalId: string): Promise<void>;
  /** Global speed limits in bytes per second; null lifts the limit. */
  setTransferLimits?(
    cap: EffectCapability,
    config: ClientConfig,
    limits: TransferLimits
  ): Promise<void>;
  getAlternativeSpeedLimits?(
    config: ClientConfig,
    signal?: AbortSignal
  ): Promise<AlternativeSpeedLimits>;
  setAlternativeSpeedLimits?(
    cap: EffectCapability,
    config: ClientConfig,
    enabled: boolean,
    signal?: AbortSignal
  ): Promise<void>;
}

export interface AlternativeSpeedLimits {
  enabled: boolean;
  /** Native bytes/second; zero means unlimited, null means not reported. */
  downloadBytesPerSecond: number | null;
  uploadBytesPerSecond: number | null;
}

/** Client-wide transfer limits; null means unlimited. */
export interface TransferLimits {
  downloadBytesPerSecond: number | null;
  uploadBytesPerSecond: number | null;
}

/** Mediarr-level file priority; adapters translate to their client's scale. */
export interface FilePriorityUpdate {
  /** index of the file within the job, as reported by `getFiles` */
  index: number;
  priority: FilePriority;
}

export interface ClientJobFile {
  index: number;
  path: string;
  sizeBytes: number;
  progress: number;
  priority: FilePriority;
}

export interface ClientMoveCompletedState {
  mode: "after-completion" | "relocate-now";
  enabled: boolean;
  path: string | null;
  canDisable: boolean;
  /** Upstream total torrent payload, including unselected files. Never selected-size inference. */
  totalSizeBytes: number | null;
}

export interface SeedPolicyUpdate {
  /** stop seeding at this ratio; null clears the per-torrent override */
  stopRatio?: number | null;
  /** when the ratio is reached, REMOVE rather than merely stop — destructive, so never defaulted */
  removeAtRatio?: boolean;
}

/** A grab's seeding goal; a null dimension is not required. At least one dimension is set. */
export interface SeedGoal {
  minRatio: number | null;
  minSeedTimeSeconds: number | null;
}

export interface SeedHandoffResult {
  /**
   * `stops-at-goal`: the client stops seeding exactly when the goal is met. `keeps-seeding`: the
   * client cannot express the goal (for example ratio AND time together), so its own stop limits
   * were lifted for this torrent and Mediarr's cleanup gate ends seeding once both are met.
   */
  enforcement: "stops-at-goal" | "keeps-seeding";
  /** the native per-torrent settings sent, for the handoff receipt (no secrets) */
  native: Record<string, string | number | boolean>;
}

export interface ClientTracker {
  url: string;
  /** the client's own status string for this tracker */
  status: string | null;
  tier: number | null;
  /** null when the client does not report per-tracker peer counts */
  peers: number | null;
}

export function clientBaseUrl(config: ClientConfig): string {
  const scheme = config.useSsl ? "https" : "http";
  const base = `${scheme}://${config.host}:${config.port}`;
  return config.urlBase ? `${base}/${config.urlBase.replace(/^\/+|\/+$/g, "")}` : base;
}

/** Resolve configuration-dependent transport claims; legacy adapters remain unchanged. */
export function configuredClientCapabilities(
  adapter: DownloadClientAdapter,
  config: ClientConfig
): ClientCapabilities {
  return adapter.capabilitiesFor?.(config) ?? adapter.capabilities;
}

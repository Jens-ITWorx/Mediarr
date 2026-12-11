import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  currentActorId,
  nowIso,
  sql,
  type Db,
  type DownloadClientHealthTable,
  type DownloadClientObservedJobsTable,
  type Selectable,
  type DownloadClientsTable,
  type RootFoldersTable,
} from "@mediarr/database";
import {
  RepresentationProfileRepository,
  resolveVideoSlot,
  withRepresentationWrite,
  type EffectiveVideoRoots,
  type RepresentationProfileView,
} from "@mediarr/domain";
import { TombstoneService } from "@mediarr/metadata";
import { MAX_PACK_SEASONS } from "./migrationScope.js";
import { hideAdultClientJob } from "./adultScope.js";
import { lockDownloadClientOwnership } from "./downloadObservation.js";
import {
  ADOPTION_PACK_PIN_MODE,
  adoptionPackPinDigest,
  adoptionPackPinPlan,
} from "@mediarr/acquisition";

export interface DownloadAdoptionInput {
  observationId: string;
  clientId: string;
  externalId: string;
  /** movie:<id> | episode:<id> | season:<seriesId>:<n> | seasons:<seriesId>:<a>-<b> */
  resourceRef: string;
  /** movie/episode: the exact empty representation (packs have none) */
  representationSlotId?: string | null | undefined;
  /** season/seasons packs: the profile slot key every covered episode fills */
  slotKey?: string | null | undefined;
}

/** Stable refusal codes; batch proposals classify inspection results by these. */
export type AdoptionReasonCode =
  | "observation-mismatch"
  | "stale"
  | "already-owned"
  | "failed-or-missing-path"
  | "invalid-ref"
  | "slot-mismatch"
  | "target-unmonitored"
  | "policy-drift"
  | "tombstone"
  | "occupied"
  | "competing-grab"
  | "pack-unpinned"
  | "evidence-changed"
  | "concurrent"
  | "expired"
  | "not-found"
  | "not-adopted"
  | "import-started"
  | "import-pending";

const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
function reject(
  message: ConstructorParameters<typeof AppError>[1],
  reasonCode: AdoptionReasonCode
): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409, { reasonCode });
}
/** The stable reason code of an adoption refusal, or null for an unexpected error. */
export function adoptionReasonCode(error: unknown): AdoptionReasonCode | null {
  if (!(error instanceof AppError)) return null;
  const code = error.details?.reasonCode;
  return typeof code === "string" ? (code as AdoptionReasonCode) : null;
}

/** Seed hold source after an adoption was released; seed cleanup still refuses it. */
export const RELEASED_SEED_SOURCE = "migration-adoption-released";
const MAX_PACK_EPISODES = 200;
const ACTIVE_GRAB_STATUSES = [
  "pending",
  "dispatching",
  "dispatch_unknown",
  "sent",
  "downloading",
  "completed",
  "reconciliation_required",
] as const;

/** The canonical form of an adoption target (lower-cased id, seasons without leading zeros). */
export function canonicalAdoptionRef(ref: AdoptionResourceRef): string {
  if (ref.kind === "movie" || ref.kind === "episode") return `${ref.kind}:${ref.identityId}`;
  return ref.kind === "season"
    ? `season:${ref.seriesId}:${ref.from}`
    : `seasons:${ref.seriesId}:${ref.from}-${ref.to}`;
}
/** True when a seasons:<sid>:<a>-<b> / season:<sid>:<n> ref of this series covers any of `seasons`. */
function packCoversAny(resourceRef: string | null, seriesId: string, seasons: number[]): boolean {
  const parsed = parseAdoptionResourceRef(resourceRef);
  if (!parsed || (parsed.kind !== "season" && parsed.kind !== "seasons")) return true; // fail closed
  if (parsed.seriesId !== seriesId) return false;
  return seasons.some((season) => season >= parsed.from && season <= parsed.to);
}

export type AdoptionResourceRef =
  | { kind: "movie"; identityId: string }
  | { kind: "episode"; identityId: string }
  | { kind: "season"; seriesId: string; from: number; to: number }
  | { kind: "seasons"; seriesId: string; from: number; to: number };

/** Defensive parse of an adoption target; anything unexpected is null (never guessed). */
export function parseAdoptionResourceRef(resourceRef: unknown): AdoptionResourceRef | null {
  if (typeof resourceRef !== "string" || resourceRef.length > 300) return null;
  const parts = resourceRef.split(":");
  const [kind, rawId, range] = parts;
  if (!rawId || !/^[A-Za-z0-9-]{1,200}$/.test(rawId)) return null;
  // canonical identity: identifiers are compared lower-cased everywhere (uuids), seasons as numbers
  const id = rawId.toLowerCase();
  if ((kind === "movie" || kind === "episode") && parts.length === 2)
    return { kind, identityId: id };
  if (kind === "season" && parts.length === 3 && range && /^\d{1,4}$/.test(range)) {
    const season = Number(range);
    return { kind, seriesId: id, from: season, to: season };
  }
  if (kind === "seasons" && parts.length === 3 && range) {
    const match = /^(\d{1,4})-(\d{1,4})$/.exec(range);
    if (!match) return null;
    const from = Number(match[1]);
    const to = Number(match[2]);
    if (!(from < to) || to - from + 1 > MAX_PACK_SEASONS) return null;
    return { kind, seriesId: id, from, to };
  }
  return null;
}

export interface AdoptionPackFacts {
  resourceRef: string;
  seriesId: string;
  seasons: number[];
  /** sorted monitored episode refs the reviewed pack covers */
  episodeRefs: string[];
  digest: string;
}

type ProfileRecord = RepresentationProfileView;
export interface DownloadAdoptionFacts {
  observed: Selectable<DownloadClientObservedJobsTable>;
  client: DownloadClientsTable;
  health: Selectable<DownloadClientHealthTable>;
  representation: {
    id: string;
    slot_key: string;
    root_folder_id: string | null;
    monitored: number;
  } | null;
  profile: ProfileRecord;
  slot: ProfileRecord["slots"][number];
  root: RootFoldersTable;
  title: string;
  pack: AdoptionPackFacts | null;
  rootPolicy?: EffectiveVideoRoots;
}

/** Pin the reviewed identity and destination. Apply rechecks current health and queue eligibility. */
export function adoptionEvidenceHash({ observed, client, representation, profile, slot, root, title, pack, rootPolicy }: DownloadAdoptionFacts): string {
  return digest({
    observation: {
      id: observed.id,
      clientId: observed.client_id,
      externalId: observed.external_id,
      name: observed.name,
      sizeBytes: observed.size_bytes,
      category: observed.category,
      nativeCategoryEvidence: observed.native_category_evidence,
      tags: observed.tags,
      savePath: observed.save_path,
      contentPath: observed.content_path,
      ownership: observed.ownership,
      firstSeenAt: observed.first_seen_at,
    },
    client, representation, profile, slot, root, title, pack, rootPolicy,
  });
}
const fresh = (value: string | null): boolean =>
  value !== null &&
  Number.isFinite(Date.parse(value)) &&
  Date.parse(value) <= Date.now() + 5_000 &&
  Date.now() - Date.parse(value) < 5 * 60_000;

const freshAt = (value: string | null, assessedAtMs: number): boolean => {
  if (value === null) return false;
  const parsed = Date.parse(value);
  return (
    Number.isFinite(parsed) && parsed <= assessedAtMs + 5_000 && assessedAtMs - parsed < 5 * 60_000
  );
};

interface ReadinessBlocker {
  code: string;
  count: number;
  message: string;
}

const CLIENT_LIMIT = 100;
const JOB_LIMIT = 100;

export interface DownloadAdoptionReadiness {
  assessedAt: string;
  clientLimit: 100;
  truncated: boolean;
  jobLimit: 100;
  jobsTruncated: boolean;
  jobs: Array<{
    observationId: string;
    clientId: string;
    readiness: "ready" | "blocked" | "owned";
    observedAt: string;
    blockerCodes: string[];
    refreshGuidance: string;
  }>;
  totals: {
    clients: number;
    observedJobs: number;
    mediarrOwnedJobs: number;
    readyForMappingJobs: number;
    blockedJobs: number;
    blockedClients: number;
  };
  clients: Array<{
    clientId: string;
    kind: string;
    enabled: boolean;
    healthState: "healthy" | "failed" | "untested";
    observedJobs: number;
    mediarrOwnedJobs: number;
    readyForMappingJobs: number;
    blockedJobs: number;
    blockers: ReadinessBlocker[];
  }>;
  notice: string;
}

const addBlocker = (blockers: ReadinessBlocker[], code: string, message: string, count = 1) => {
  const existing = blockers.find((blocker) => blocker.code === code);
  if (existing) existing.count += count;
  else blockers.push({ code, count, message });
};

const observationKey = (observationId: string): string =>
  digest({ scope: "download-adoption-observation", observationId });

const refreshGuidance = (readiness: "ready" | "blocked" | "owned"): string => {
  if (readiness === "owned")
    return "This job is already owned by Mediarr; review its existing mapping.";
  if (readiness === "blocked")
    return "Refresh the download client observations, then retry the explicit mapping workflow.";
  return "Open the explicit mapping workflow to choose the exact monitored destination.";
};

/** Explicit local registration of an already-observed job. Never calls a client or queues work. */
export class DownloadAdoptionService {
  constructor(private readonly db: Db) {}

  private async boundedObservedRows(clientIds: string[]) {
    if (clientIds.length === 0) return [];
    return this.db
      .selectFrom("download_client_observed_jobs")
      .select(["id", "client_id", "ownership", "grab_id", "state", "content_path", "last_seen_at"])
      .where("client_id", "in", clientIds)
      .where("gone_at", "is", null)
      .orderBy("last_seen_at", "desc")
      .orderBy("id", "asc")
      .limit(JOB_LIMIT + 1)
      .execute();
  }

  /**
   * OP047: the handoff key for exactly one observed queue row, so the queue can open the explicit
   * adoption review with that download pre-selected. Read-only and bounded by the same client and
   * job window as readiness and choices: a row outside it is reported, never silently widened.
   */
  async handoff(
    observationId: string,
    options: { hideAdult: boolean }
  ): Promise<
    | { eligible: true; observationKey: string }
    | { eligible: false; reason: "not_found" | "gone" | "client_disabled" | "owned" | "outside_window" }
  > {
    let lookup = this.db
      .selectFrom("download_client_observed_jobs")
      .innerJoin("download_clients", "download_clients.id", "download_client_observed_jobs.client_id")
      .select([
        "download_client_observed_jobs.id as id",
        "download_client_observed_jobs.client_id as clientId",
        "download_client_observed_jobs.ownership as ownership",
        "download_client_observed_jobs.grab_id as grabId",
        "download_client_observed_jobs.gone_at as goneAt",
        "download_clients.enabled as enabled",
      ])
      .where("download_client_observed_jobs.id", "=", observationId);
    if (options.hideAdult)
      lookup = lookup.where(
        hideAdultClientJob("download_client_observed_jobs.category", "download_client_observed_jobs.grab_id")
      );
    const row = await lookup.executeTakeFirst();
    if (!row) return { eligible: false, reason: "not_found" };
    if (row.goneAt !== null) return { eligible: false, reason: "gone" };
    if (Number(row.enabled) !== 1) return { eligible: false, reason: "client_disabled" };
    if (row.grabId !== null || row.ownership === "mediarr") return { eligible: false, reason: "owned" };
    const boundedClients = await this.db
      .selectFrom("download_clients")
      .select("id")
      .orderBy("id")
      .limit(CLIENT_LIMIT)
      .execute();
    const clientIds = boundedClients.map((client) => client.id);
    if (!clientIds.includes(row.clientId)) return { eligible: false, reason: "outside_window" };
    const window = (await this.boundedObservedRows(clientIds)).slice(0, JOB_LIMIT);
    if (!window.some((job) => job.id === row.id)) return { eligible: false, reason: "outside_window" };
    return { eligible: true, observationKey: observationKey(row.id) };
  }

  /** Read-only readiness assessment for the explicit adoption workflow. */
  async readiness(): Promise<DownloadAdoptionReadiness> {
    const assessedAtMs = Date.now();
    const assessedAt = new Date(assessedAtMs).toISOString();
    const candidates = await this.db
      .selectFrom("download_clients")
      .select(["id", "kind", "enabled", "updated_at"])
      .orderBy("id")
      .limit(CLIENT_LIMIT + 1)
      .execute();
    const truncated = candidates.length > CLIENT_LIMIT;
    const clients = candidates.slice(0, CLIENT_LIMIT);
    const clientIds = clients.map((client) => client.id);
    const freshnessFloor = new Date(assessedAtMs - 5 * 60_000).toISOString();
    const freshnessCeiling = new Date(assessedAtMs + 5_000).toISOString();
    const [healthRows, summaryRows, boundedRows] = clientIds.length
      ? await Promise.all([
          this.db
            .selectFrom("download_client_health")
            .selectAll()
            .where("client_id", "in", clientIds)
            .execute(),
          this.db
            .selectFrom("download_client_observed_jobs")
            .select([
              "client_id",
              sql<number>`count(*)`.as("observed_jobs"),
              sql<number>`sum(case when ownership = 'mediarr' and grab_id is not null then 1 else 0 end)`.as(
                "owned_jobs"
              ),
              sql<number>`sum(case when not (ownership = 'mediarr' and grab_id is not null) then 1 else 0 end)`.as(
                "candidate_jobs"
              ),
              sql<number>`sum(case when not (ownership = 'mediarr' and grab_id is not null) and ((ownership = 'mediarr') <> (grab_id is not null)) then 1 else 0 end)`.as(
                "inconsistent_jobs"
              ),
              sql<number>`sum(case when not (ownership = 'mediarr' and grab_id is not null) and (last_seen_at < ${freshnessFloor} or last_seen_at > ${freshnessCeiling}) then 1 else 0 end)`.as(
                "stale_jobs"
              ),
              sql<number>`sum(case when not (ownership = 'mediarr' and grab_id is not null) and state = 'failed' then 1 else 0 end)`.as(
                "failed_jobs"
              ),
              sql<number>`sum(case when not (ownership = 'mediarr' and grab_id is not null) and (content_path is null or content_path = '') then 1 else 0 end)`.as(
                "missing_path_jobs"
              ),
              sql<number>`sum(case when not (ownership = 'mediarr' and grab_id is not null) and (((ownership = 'mediarr') <> (grab_id is not null)) or last_seen_at < ${freshnessFloor} or last_seen_at > ${freshnessCeiling} or state = 'failed' or content_path is null or content_path = '') then 1 else 0 end)`.as(
                "blocked_jobs"
              ),
            ])
            .where("client_id", "in", clientIds)
            .where("gone_at", "is", null)
            .groupBy("client_id")
            .execute(),
          this.boundedObservedRows(clientIds),
        ])
      : [[], [], []];
    const healthByClient = new Map(healthRows.map((health) => [health.client_id, health]));
    const summaryByClient = new Map(summaryRows.map((summary) => [summary.client_id, summary]));
    const blockerCodesByClient = new Map<string, string[]>();

    let observedJobs = 0;
    let mediarrOwnedJobs = 0;
    let readyForMappingJobs = 0;
    let blockedJobs = 0;
    let blockedClients = 0;
    const resultClients = clients.map((client) => {
      const health = healthByClient.get(client.id);
      const summary = summaryByClient.get(client.id);
      const clientObservedJobs = Number(summary?.observed_jobs ?? 0);
      const ownedJobs = Number(summary?.owned_jobs ?? 0);
      const candidateJobs = Number(summary?.candidate_jobs ?? 0);
      const aggregateBlockedJobs = Number(summary?.blocked_jobs ?? 0);
      const clientBlockers: ReadinessBlocker[] = [];
      const jobBlockers: ReadinessBlocker[] = [];
      observedJobs += clientObservedJobs;
      mediarrOwnedJobs += ownedJobs;

      if (client.enabled !== 1)
        addBlocker(clientBlockers, "disabled", "The download client is disabled");
      if (!health) {
        addBlocker(clientBlockers, "missing-health", "The download client has no health evidence");
      } else {
        if (health.state === "failed")
          addBlocker(
            clientBlockers,
            "failed-health",
            "The latest download-client health check failed"
          );
        else if (health.state === "untested")
          addBlocker(
            clientBlockers,
            "untested-health",
            "The download client has not passed a health check"
          );
        if (!freshAt(health.last_test_at, assessedAtMs))
          addBlocker(
            clientBlockers,
            "stale-health-evidence",
            "Download-client health evidence is stale, invalid, or from the future"
          );
        if (
          health.last_test_at !== null &&
          Number.isFinite(Date.parse(client.updated_at)) &&
          Date.parse(client.updated_at) > Date.parse(health.last_test_at)
        )
          addBlocker(
            clientBlockers,
            "configuration-newer-than-health",
            "The client configuration changed after its health evidence"
          );
        if (health.job_count === null || clientObservedJobs !== health.job_count)
          addBlocker(
            clientBlockers,
            "incomplete-active-inventory",
            "The active observed inventory does not match the health evidence"
          );
      }

      addBlocker(
        jobBlockers,
        "inconsistent-ownership-evidence",
        "The observed ownership label and Mediarr grab evidence disagree",
        Number(summary?.inconsistent_jobs ?? 0)
      );
      addBlocker(
        jobBlockers,
        "stale-job-observation",
        "The job observation is stale, invalid, or from the future",
        Number(summary?.stale_jobs ?? 0)
      );
      addBlocker(
        jobBlockers,
        "failed-job",
        "The observed job is failed",
        Number(summary?.failed_jobs ?? 0)
      );
      addBlocker(
        jobBlockers,
        "missing-content-path",
        "The download client did not report a content path",
        Number(summary?.missing_path_jobs ?? 0)
      );
      const nonEmptyJobBlockers = jobBlockers.filter((blocker) => blocker.count > 0);
      blockerCodesByClient.set(
        client.id,
        clientBlockers.map((blocker) => blocker.code)
      );

      const clientEvidenceReady = clientBlockers.length === 0;
      const clientBlockedJobs = clientEvidenceReady ? aggregateBlockedJobs : candidateJobs;
      const clientReadyJobs = clientEvidenceReady ? candidateJobs - clientBlockedJobs : 0;
      const clientBlocked = clientBlockers.length > 0 || clientBlockedJobs > 0;
      const clientReadyForMappingJobs = Math.max(0, clientReadyJobs);
      readyForMappingJobs += clientReadyForMappingJobs;
      blockedJobs += clientBlockedJobs;
      if (clientBlocked) blockedClients += 1;

      return {
        clientId: digest({ scope: "download-adoption-client", clientId: client.id }),
        kind: client.kind,
        enabled: client.enabled === 1,
        healthState: health?.state ?? "untested",
        observedJobs: clientObservedJobs,
        mediarrOwnedJobs: ownedJobs,
        readyForMappingJobs: clientReadyForMappingJobs,
        blockedJobs: clientBlockedJobs,
        blockers: [...clientBlockers, ...nonEmptyJobBlockers],
      };
    });

    const jobsTruncated = boundedRows.length > JOB_LIMIT;
    const resultJobs = boundedRows.slice(0, JOB_LIMIT).map((job) => {
      const owned = job.ownership === "mediarr" && job.grab_id !== null;
      const blockerCodes = owned
        ? []
        : [
            ...(blockerCodesByClient.get(job.client_id) ?? []),
            ...[
              "inconsistent-ownership-evidence",
              "stale-job-observation",
              "failed-job",
              "missing-content-path",
            ].filter((code) => {
              if (code === "inconsistent-ownership-evidence")
                return (job.ownership === "mediarr") !== (job.grab_id !== null);
              if (code === "stale-job-observation") return !freshAt(job.last_seen_at, assessedAtMs);
              if (code === "failed-job") return job.state === "failed";
              return !job.content_path;
            }),
          ];
      const readiness = owned ? "owned" : blockerCodes.length > 0 ? "blocked" : "ready";
      return {
        observationId: observationKey(job.id),
        clientId: digest({ scope: "download-adoption-client", clientId: job.client_id }),
        readiness,
        observedAt: job.last_seen_at,
        blockerCodes,
        refreshGuidance: refreshGuidance(readiness),
      } satisfies DownloadAdoptionReadiness["jobs"][number];
    });

    return {
      assessedAt,
      clientLimit: CLIENT_LIMIT,
      truncated,
      jobLimit: JOB_LIMIT,
      jobsTruncated,
      jobs: resultJobs,
      totals: {
        clients: clients.length,
        observedJobs,
        mediarrOwnedJobs,
        readyForMappingJobs,
        blockedJobs,
        blockedClients,
      },
      clients: resultClients,
      notice:
        "Read-only readiness evidence for explicit download adoption. Paths, job identifiers, and titles are intentionally omitted; refresh the download client observations before mapping blocked jobs.",
    };
  }

  async choices(query = "", handoffKey?: string) {
    const observationQuery = this.db
      .selectFrom("download_client_observed_jobs")
      .innerJoin(
        "download_clients",
        "download_clients.id",
        "download_client_observed_jobs.client_id"
      )
      .select([
        "download_client_observed_jobs.id as observationId",
        "client_id as clientId",
        "external_id as externalId",
        "download_client_observed_jobs.name as title",
        "download_clients.name as clientName",
        "state",
        "ownership",
        "content_path as contentPath",
        "last_seen_at as observedAt",
      ])
      .where("download_clients.enabled", "=", 1)
      .where("gone_at", "is", null)
      .where("grab_id", "is", null);
    const observations = handoffKey
      ? await (async () => {
          const boundedClients = await this.db
            .selectFrom("download_clients")
            .select("id")
            .orderBy("id")
            .limit(CLIENT_LIMIT)
            .execute();
          if (boundedClients.length === 0) return [];
          const boundedRows = await this.boundedObservedRows(
            boundedClients.map((client) => client.id)
          );
          const boundedIds = boundedRows.slice(0, JOB_LIMIT).map((row) => row.id);
          if (boundedIds.length === 0) return [];
          return (
            await observationQuery
              .where("download_client_observed_jobs.id", "in", boundedIds)
              .execute()
          ).filter(
            (observation) => observationKey(observation.observationId) === handoffKey
          ) as Awaited<ReturnType<typeof observationQuery.execute>>;
        })()
      : await (
          query
            ? observationQuery.where("download_client_observed_jobs.name", "like", `%${query}%`)
            : observationQuery
        )
          .orderBy("last_seen_at", "desc")
          .orderBy("download_client_observed_jobs.id", "asc")
          .limit(100)
          .execute();
    const movieQuery = this.db
      .selectFrom("movie_representations")
      .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
      .innerJoin("movies", "movies.identity_id", "movie_editions.movie_identity_id")
      .select([
        "movie_representations.id as representationSlotId",
        "movies.identity_id as identityId",
        "movies.title",
        "slot_key as slotKey",
      ])
      .where("movie_representations.monitored", "=", 1)
      .where("movies.monitored", "=", 1)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("movie_representation_files")
              .select("file_asset_id")
              .whereRef("representation_id", "=", "movie_representations.id")
          )
        )
      );
    const episodeQuery = this.db
      .selectFrom("episode_representations")
      .innerJoin("episodes", "episodes.identity_id", "episode_representations.episode_identity_id")
      .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
      .select([
        "episode_representations.id as representationSlotId",
        "episodes.identity_id as identityId",
        "series.title as seriesTitle",
        "episodes.title",
        "episodes.season_number",
        "episodes.episode_number",
        "slot_key as slotKey",
      ])
      .where("episode_representations.monitored", "=", 1)
      .where("episodes.monitored", "=", 1)
      .where("series.monitored", "=", 1)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("episode_representation_files")
              .select("file_asset_id")
              .whereRef("representation_id", "=", "episode_representations.id")
          )
        )
      );
    const movies = await (
      query ? movieQuery.where("movies.title", "like", `%${query}%`) : movieQuery
    )
      .orderBy("movies.title")
      .orderBy("movies.identity_id")
      .orderBy("movie_representations.id")
      .limit(100)
      .execute();
    const episodes = await (
      query
        ? episodeQuery.where((eb) =>
            eb.or([
              eb("series.title", "like", `%${query}%`),
              eb("episodes.title", "like", `%${query}%`),
            ])
          )
        : episodeQuery
    )
      .orderBy("series.title")
      .orderBy("episodes.season_number")
      .orderBy("episodes.episode_number")
      .orderBy("episodes.title")
      .orderBy("episodes.identity_id")
      .orderBy("episode_representations.id")
      .limit(100)
      .execute();
    return {
      observations,
      targets: [
        ...movies.map((row) => ({
          resourceRef: `movie:${row.identityId}`,
          representationSlotId: row.representationSlotId,
          title: row.title,
          slotKey: row.slotKey,
        })),
        ...episodes.map((row) => ({
          resourceRef: `episode:${row.identityId}`,
          representationSlotId: row.representationSlotId,
          title: `${row.seriesTitle} — S${String(row.season_number).padStart(2, "0")}E${String(row.episode_number).padStart(2, "0")} — ${row.title ?? row.identityId}`,
          slotKey: row.slotKey,
        })),
      ],
      limitPerDomain: 100,
      notice:
        "Choose the exact movie or single episode and an empty monitored slot. Preview verifies current policy and ownership; no title matching is applied.",
    };
  }

  /**
   * Read-only exact evidence for one mapping. Every refusal is a 409 carrying a stable
   * `reasonCode` so batch proposals can classify it without parsing messages.
   */
  async inspect(input: DownloadAdoptionInput) {
    const observed = await this.db
      .selectFrom("download_client_observed_jobs")
      .selectAll()
      .where("id", "=", input.observationId)
      .executeTakeFirst();
    if (
      !observed ||
      observed.client_id !== input.clientId ||
      observed.external_id !== input.externalId
    )
      reject(
        applicationMessage("apiMessage.observation_does_not_match_the_dbad04acdb"),
        "observation-mismatch"
      );
    if (observed.gone_at || !fresh(observed.last_seen_at))
      reject(applicationMessage("apiMessage.job_observation_is_stale_or_77dc1d1144"), "stale");
    if (observed.ownership === "mediarr" || observed.grab_id)
      reject(
        applicationMessage("apiMessage.this_observed_job_already_has_820e9e07bb"),
        "already-owned"
      );
    if (observed.state === "failed" || !observed.content_path)
      reject(
        applicationMessage("apiMessage.adoption_requires_a_non_failed_5d734ae4a8"),
        "failed-or-missing-path"
      );
    const client = await this.db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", input.clientId)
      .executeTakeFirst();
    const health = await this.db
      .selectFrom("download_client_health")
      .selectAll()
      .where("client_id", "=", input.clientId)
      .executeTakeFirst();
    if (
      !client ||
      client.enabled !== 1 ||
      !health ||
      health.state !== "healthy" ||
      !fresh(health.last_test_at) ||
      Date.parse(client.updated_at) > Date.parse(health.last_test_at!)
    )
      reject(applicationMessage("apiMessage.client_needs_a_fresh_healthy_935bac4d4e"), "stale");
    const inventory = await this.db
      .selectFrom("download_client_observed_jobs")
      .select("id")
      .where("client_id", "=", input.clientId)
      .where("gone_at", "is", null)
      .execute();
    if (inventory.length !== health.job_count)
      reject(
        applicationMessage("apiMessage.client_queue_observation_is_incomplete_a8d3990191"),
        "stale"
      );
    const duplicate = await this.db
      .selectFrom("grabs")
      .select("id")
      .where("download_client_id", "=", input.clientId)
      .where(sql<string>`lower(external_client_job_id)`, "=", input.externalId.toLowerCase())
      .executeTakeFirst();
    if (duplicate)
      reject(
        applicationMessage("apiMessage.this_client_job_is_already_1f7e56bbdc"),
        "already-owned"
      );
    const ref = parseAdoptionResourceRef(input.resourceRef);
    if (!ref)
      reject(
        applicationMessage("apiMessage.adoption_requires_one_explicit_movie_755e678f60"),
        "invalid-ref"
      );
    if (canonicalAdoptionRef(ref) !== input.resourceRef)
      reject(
        applicationMessage("apiMessage.adoption_targets_use_their_canonical_efe766a629"),
        "invalid-ref"
      );
    const base = { observed, client, health };
    if (ref.kind === "season" || ref.kind === "seasons") return this.inspectPack(input, ref, base);
    const { kind, identityId } = ref;
    const representationSlotId = input.representationSlotId;
    if (!representationSlotId || input.slotKey)
      reject(
        applicationMessage("apiMessage.a_movie_or_episode_adoption_dada63fdf9"),
        "slot-mismatch"
      );
    let domain: "movie" | "series";
    let assignedProfile: string | null;
    let title: string;
    let parentResourceRef: string | null = null;
    let episodeSeason: { seriesId: string; season: number } | null = null;
    let representation:
      | { id: string; slot_key: string; root_folder_id: string | null; monitored: number }
      | undefined;
    if (kind === "movie") {
      domain = "movie";
      const movie = await this.db
        .selectFrom("movies")
        .select(["title", "monitored", "representation_profile_id"])
        .where("identity_id", "=", identityId)
        .executeTakeFirst();
      if (!movie || movie.monitored !== 1)
        reject(
          applicationMessage("apiMessage.the_selected_movie_is_missing_4af4bcbb7c"),
          "target-unmonitored"
        );
      assignedProfile = movie.representation_profile_id;
      title = movie.title;
      representation = await this.db
        .selectFrom("movie_representations")
        .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
        .select([
          "movie_representations.id",
          "slot_key",
          "root_folder_id",
          "movie_representations.monitored",
        ])
        .where("movie_representations.id", "=", representationSlotId)
        .where("movie_editions.movie_identity_id", "=", identityId)
        .executeTakeFirst();
    } else {
      domain = "series";
      const episode = await this.db
        .selectFrom("episodes")
        .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
        .select([
          "episodes.title",
          "episodes.monitored",
          "series.monitored as seriesMonitored",
          "series.representation_profile_id",
          "episodes.series_identity_id",
          "episodes.season_number",
        ])
        .where("episodes.identity_id", "=", identityId)
        .executeTakeFirst();
      if (!episode || episode.monitored !== 1 || episode.seriesMonitored !== 1)
        reject(
          applicationMessage("apiMessage.the_selected_episode_or_series_7059a4353d"),
          "target-unmonitored"
        );
      const seasons = await this.db
        .selectFrom("seasons")
        .select("monitored")
        .where("series_identity_id", "=", episode.series_identity_id)
        .where("season_number", "=", episode.season_number)
        .execute();
      if (seasons.length !== 1 || seasons[0]!.monitored !== 1)
        reject(
          applicationMessage("apiMessage.the_selected_episode_s_season_e4ba9d26a7"),
          "target-unmonitored"
        );
      assignedProfile = episode.representation_profile_id;
      parentResourceRef = `series:${episode.series_identity_id}`;
      episodeSeason = { seriesId: episode.series_identity_id, season: episode.season_number };
      title = episode.title ?? input.resourceRef;
      representation = await this.db
        .selectFrom("episode_representations")
        .select(["id", "slot_key", "root_folder_id", "monitored"])
        .where("id", "=", representationSlotId)
        .where("episode_identity_id", "=", identityId)
        .executeTakeFirst();
    }
    if (!representation || representation.monitored !== 1)
      reject(
        applicationMessage("apiMessage.the_representation_does_not_belong_524d01f9e6"),
        "slot-mismatch"
      );
    const profiles = new RepresentationProfileRepository(this.db);
    const profile = assignedProfile
      ? await profiles.get(assignedProfile)
      : await profiles.defaultFor(domain);
    let slot = profile?.slots.find((item) => item.key === representation.slot_key);
    if (!profile || profile.domain !== domain || !slot)
      reject(
        applicationMessage("apiMessage.the_selected_representation_has_no_357a714bb5"),
        "policy-drift"
      );
    const rootBinding = await resolveVideoSlot(
      this.db,
      { domain, id: kind === "movie" ? identityId : episodeSeason!.seriesId },
      profile,
      slot.key
    );
    slot = rootBinding.slot;
    if (
      representation.root_folder_id !== slot.rootFolderId ||
      !rootBinding.roots.placementRootFolderId
    )
      reject(
        applicationMessage("apiMessage.the_realized_representation_root_is_076aa9a5f4"),
        "policy-drift"
      );
    const root = await this.db
      .selectFrom("root_folders")
      .selectAll()
      .where("id", "=", rootBinding.roots.placementRootFolderId)
      .executeTakeFirst();
    if (!root || root.domain !== domain)
      reject(
        applicationMessage("apiMessage.the_representation_root_does_not_e64a1f0a5c"),
        "policy-drift"
      );
    const tombstone = await new TombstoneService(this.db).blockFor(input.resourceRef, slot.key);
    const parentTombstone = parentResourceRef
      ? await new TombstoneService(this.db).blockFor(parentResourceRef, slot.key)
      : null;
    if (tombstone || parentTombstone)
      reject(
        applicationMessage("apiMessage.a_deletion_tombstone_blocks_this_a961e191b4"),
        "tombstone"
      );
    const occupied =
      kind === "movie"
        ? await this.db
            .selectFrom("movie_representation_files")
            .select("file_asset_id")
            .where("representation_id", "=", representation.id)
            .executeTakeFirst()
        : await this.db
            .selectFrom("episode_representation_files")
            .select("file_asset_id")
            .where("representation_id", "=", representation.id)
            .executeTakeFirst();
    if (occupied)
      reject(applicationMessage("apiMessage.this_slot_already_has_a_7340672494"), "occupied");
    // an episode is also owned by an active season/multi-season pack or whole-series grab
    const covering = episodeSeason
      ? [
          input.resourceRef,
          `season:${episodeSeason.seriesId}:${episodeSeason.season}`,
          `series:${episodeSeason.seriesId}`,
        ]
      : [input.resourceRef];
    const competingRows = await this.db
      .selectFrom("grabs")
      .select(["id", "resource_ref"])
      .where((eb) =>
        episodeSeason
          ? eb.or([
              eb("resource_ref", "in", covering),
              eb("resource_ref", "like", `seasons:${episodeSeason.seriesId}:%`),
            ])
          : eb("resource_ref", "in", covering)
      )
      .where((eb) =>
        eb.or([
          eb("representation_slot_key", "=", slot.key),
          eb("representation_slot_id", "=", representation.id),
          eb("representation_slot_key", "is", null),
        ])
      )
      .where("status", "in", [...ACTIVE_GRAB_STATUSES])
      .execute();
    const competing = competingRows.find(
      (row) =>
        !row.resource_ref?.startsWith("seasons:") ||
        !episodeSeason ||
        packCoversAny(row.resource_ref, episodeSeason.seriesId, [episodeSeason.season])
    );
    if (competing)
      reject(
        applicationMessage("apiMessage.this_resource_slot_already_has_be053b12eb"),
        "competing-grab"
      );
    const facts: DownloadAdoptionFacts = {
      ...base,
      representation,
      profile,
      slot,
      root,
      title,
      pack: null,
      ...(rootBinding.roots.overrideRevision > 0 || rootBinding.roots.primaryOverrideRevision > 0
        ? { rootPolicy: rootBinding.roots }
        : {}),
    };
    return facts;
  }

  /** Season / multi-season pack: pins exactly the monitored episodes it covers, all empty. */
  private async inspectPack(
    input: DownloadAdoptionInput,
    ref: Extract<AdoptionResourceRef, { kind: "season" | "seasons" }>,
    base: Pick<DownloadAdoptionFacts, "observed" | "client" | "health">
  ): Promise<DownloadAdoptionFacts> {
    const slotKey = input.slotKey;
    if (!slotKey || input.representationSlotId)
      reject(
        applicationMessage("apiMessage.a_pack_adoption_names_its_4c9cde2830"),
        "slot-mismatch"
      );
    const series = await this.db
      .selectFrom("series")
      .select(["title", "monitored", "representation_profile_id"])
      .where("identity_id", "=", ref.seriesId)
      .executeTakeFirst();
    if (!series || series.monitored !== 1)
      reject(
        applicationMessage("apiMessage.the_selected_series_is_missing_ee74ae0fc6"),
        "target-unmonitored"
      );
    const seasonNumbers = Array.from({ length: ref.to - ref.from + 1 }, (_, i) => ref.from + i);
    const seasons = await this.db
      .selectFrom("seasons")
      .select(["season_number", "monitored"])
      .where("series_identity_id", "=", ref.seriesId)
      .where("season_number", ">=", ref.from)
      .where("season_number", "<=", ref.to)
      .execute();
    for (const number of seasonNumbers) {
      const rows = seasons.filter((season) => season.season_number === number);
      if (rows.length !== 1 || rows[0]!.monitored !== 1)
        reject(
          applicationMessage("apiMessage.a_season_covered_by_this_e453958854"),
          "target-unmonitored"
        );
    }
    const episodes = await this.db
      .selectFrom("episodes")
      .select(["identity_id", "monitored"])
      .where("series_identity_id", "=", ref.seriesId)
      .where("season_number", ">=", ref.from)
      .where("season_number", "<=", ref.to)
      .orderBy("identity_id")
      .execute();
    const monitored = episodes.filter((episode) => episode.monitored === 1);
    if (monitored.length === 0 || monitored.length > MAX_PACK_EPISODES)
      reject(
        applicationMessage("apiMessage.the_pack_s_monitored_episodes_0b5e62cddf"),
        "pack-unpinned"
      );
    const episodeRefs = monitored.map((episode) => `episode:${episode.identity_id}`).sort();
    const profiles = new RepresentationProfileRepository(this.db);
    const profile = series.representation_profile_id
      ? await profiles.get(series.representation_profile_id)
      : await profiles.defaultFor("series");
    let slot = profile?.slots.find((item) => item.key === slotKey);
    if (!profile || profile.domain !== "series" || !slot)
      reject(applicationMessage("apiMessage.the_pack_s_slot_has_7332045442"), "policy-drift");
    const rootBinding = await resolveVideoSlot(
      this.db,
      { domain: "series", id: ref.seriesId },
      profile,
      slot.key
    );
    slot = rootBinding.slot;
    const rootFolderId = rootBinding.roots.placementRootFolderId;
    if (!rootFolderId) reject("VIDEO_ROOT_UNAVAILABLE", "policy-drift");
    const root = await this.db
      .selectFrom("root_folders")
      .selectAll()
      .where("id", "=", rootFolderId)
      .executeTakeFirst();
    if (!root || root.domain !== "series")
      reject(applicationMessage("apiMessage.the_pack_s_slot_root_3c38966ecd"), "policy-drift");
    const reps = await this.db
      .selectFrom("episode_representations")
      .select(["id", "episode_identity_id", "root_folder_id", "monitored"])
      .where(
        "episode_identity_id",
        "in",
        monitored.map((episode) => episode.identity_id)
      )
      .where("slot_key", "=", slot.key)
      .orderBy("id")
      .execute();
    for (const rep of reps) {
      if (rep.monitored !== 1)
        reject(
          applicationMessage("apiMessage.an_episode_representation_covered_by_aea28f557e"),
          "target-unmonitored"
        );
      if (rep.root_folder_id !== slot.rootFolderId)
        reject(
          applicationMessage("apiMessage.an_episode_representation_root_differs_9612603865"),
          "policy-drift"
        );
    }
    const occupied = reps.length
      ? await this.db
          .selectFrom("episode_representation_files")
          .select("file_asset_id")
          .where(
            "representation_id",
            "in",
            reps.map((rep) => rep.id)
          )
          .executeTakeFirst()
      : undefined;
    if (occupied)
      reject(applicationMessage("apiMessage.an_episode_in_this_pack_e339b7e0db"), "occupied");
    const tombstones = new TombstoneService(this.db);
    for (const target of [input.resourceRef, `series:${ref.seriesId}`, ...episodeRefs]) {
      if (await tombstones.blockFor(target, slot.key))
        reject(
          applicationMessage("apiMessage.a_deletion_tombstone_blocks_this_89a6bb4afa"),
          "tombstone"
        );
    }
    const covering = [
      input.resourceRef,
      `series:${ref.seriesId}`,
      ...seasonNumbers.map((number) => `season:${ref.seriesId}:${number}`),
      ...episodeRefs,
    ];
    const competing = (
      await this.db
        .selectFrom("grabs")
        .select(["id", "resource_ref"])
        .where((eb) =>
          eb.or([
            eb("resource_ref", "in", covering),
            eb("resource_ref", "like", `seasons:${ref.seriesId}:%`),
          ])
        )
        .where((eb) =>
          eb.or([
            eb("representation_slot_key", "=", slot.key),
            eb("representation_slot_key", "is", null),
          ])
        )
        .where("status", "in", [...ACTIVE_GRAB_STATUSES])
        .execute()
    ).find(
      (row) =>
        !row.resource_ref?.startsWith("seasons:") ||
        packCoversAny(row.resource_ref, ref.seriesId, seasonNumbers)
    );
    if (competing)
      reject(
        applicationMessage("apiMessage.this_series_season_or_one_be3fc53675"),
        "competing-grab"
      );
    const label = ref.from === ref.to ? `Season ${ref.from}` : `Seasons ${ref.from}–${ref.to}`;
    return {
      ...base,
      representation: null,
      profile,
      slot,
      root,
      title: `${series.title} — ${label}`,
      ...(rootBinding.roots.overrideRevision > 0 || rootBinding.roots.primaryOverrideRevision > 0
        ? { rootPolicy: rootBinding.roots }
        : {}),
      pack: {
        resourceRef: input.resourceRef,
        seriesId: ref.seriesId,
        seasons: seasonNumbers,
        episodeRefs,
        digest: adoptionPackPinDigest(input.resourceRef, slot.key, episodeRefs),
      },
    };
  }

  async preview(requested: DownloadAdoptionInput) {
    const parsed = parseAdoptionResourceRef(requested.resourceRef);
    const input = parsed ? { ...requested, resourceRef: canonicalAdoptionRef(parsed) } : requested;
    const facts = await this.inspect(input);
    const reportId = randomUUID();
    const plan = {
      input,
      evidenceHash: adoptionEvidenceHash(facts),
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    };
    await this.db
      .insertInto("migration_reports")
      .values({
        id: reportId,
        source_app: "mediarr",
        source_version: "download-adoption-v1",
        source_location: `client:${input.clientId}`,
        mode: "adoption-preview",
        plan: JSON.stringify(plan),
        result: null,
        created_at: nowIso(),
        plan_hash: digest(plan),
      })
      .execute();
    return {
      reportId,
      expiresAt: plan.expiresAt,
      mapping: {
        ...input,
        releaseTitle: facts.observed.name,
        title: facts.title,
        slot: facts.slot.key,
        destinationRoot: facts.root.path,
        contentPath: facts.observed.content_path,
        episodeCount: facts.pack?.episodeRefs.length ?? null,
      },
      effect:
        "Registers local ownership only. No client changes or work enqueue. Normal polling may import after Observe ends.",
    };
  }

  async apply(reportId: string, correlationId: string) {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("migration_reports")
        .selectAll()
        .where("id", "=", reportId)
        .executeTakeFirst();
      if (!row || row.mode !== "adoption-preview")
        reject(applicationMessage("apiMessage.unknown_adoption_preview_244046a0b9"), "not-found");
      const prior = await trx
        .selectFrom("migration_reports")
        .select("result")
        .where("mode", "=", "adoption-apply")
        .where("source_location", "=", `preview:${reportId}`)
        .executeTakeFirst();
      if (prior) return JSON.parse(prior.result!) as { grabId: string; reportId: string };
      const plan = JSON.parse(row.plan) as {
        input: DownloadAdoptionInput;
        evidenceHash: string;
        expiresAt: string;
      };
      if (row.plan_hash !== digest(plan) || !(Date.parse(plan.expiresAt) > Date.now()))
        reject(
          applicationMessage("apiMessage.adoption_preview_changed_or_expired_916a70ab41"),
          "expired"
        );
      return registerDownloadAdoption(trx, plan.input, plan.evidenceHash, {
        idempotencyKey: `adoption:${reportId}`,
        correlationId,
        auditSourceLocation: `preview:${reportId}`,
      });
    });
  }

  /**
   * Undo an adoption that never started importing: the grab is abandoned and detached from the
   * client job, the observation returns to `unknown`, and the seed hold is marked released (it
   * still refuses cleanup). Never calls the download client and never touches files.
   */
  async release(grabId: string, correlationId: string): Promise<AdoptionReleaseResult> {
    return this.db.transaction().execute(async (trx) => {
      const prior = await trx
        .selectFrom("migration_reports")
        .select("result")
        .where("mode", "=", "adoption-release")
        .where("source_location", "=", `grab:${grabId}`)
        .executeTakeFirst();
      if (prior) return JSON.parse(prior.result!) as AdoptionReleaseResult;
      // serialize with a concurrent import/poll status change of the same grab
      await trx
        .updateTable("grabs")
        .set({ status: sql.ref("status") })
        .where("id", "=", grabId)
        .execute();
      const grab = await trx
        .selectFrom("grabs")
        .selectAll()
        .where("id", "=", grabId)
        .executeTakeFirst();
      if (!grab)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.unknown_adopted_download_54163d83b9"),
          404
        );
      if (grab.download_client_id) await lockDownloadClientOwnership(trx, grab.download_client_id);
      const contract = await trx
        .selectFrom("seed_contracts")
        .select(["id", "source"])
        .where("grab_id", "=", grabId)
        .executeTakeFirst();
      if (!contract || contract.source !== "migration-adoption")
        reject(
          applicationMessage("apiMessage.only_an_adopted_download_can_066bd12792"),
          "not-adopted"
        );
      if (grab.import_plan_id || grab.status === "imported" || grab.status === "abandoned")
        reject(
          applicationMessage("apiMessage.this_adopted_download_already_started_8418b3f4aa"),
          "import-started"
        );
      const plan = await trx
        .selectFrom("import_plans")
        .select("id")
        .where("correlation_id", "=", grab.correlation_id)
        .executeTakeFirst();
      if (plan)
        reject(
          applicationMessage("apiMessage.an_import_plan_exists_for_ebb631ebc5"),
          "import-started"
        );
      // a staged unpack (active or retained for review) means an import already touched the payload
      const unpack = await trx
        .selectFrom("unpack_operations")
        .select("id")
        .where("grab_id", "=", grabId)
        .executeTakeFirst();
      if (unpack)
        reject(
          applicationMessage("apiMessage.an_unpack_for_this_adopted_37f0e30f8d"),
          "import-started"
        );
      const pending = await trx
        .selectFrom("jobs")
        .select("id")
        .where("type", "=", "import.grab")
        .where("status", "in", ["queued", "running"])
        .where("payload", "like", `%${grabId}%`)
        .executeTakeFirst();
      if (pending)
        reject(
          applicationMessage("apiMessage.an_import_for_this_adopted_d7bb90c91a"),
          "import-pending"
        );
      const now = nowIso();
      const released = await trx
        .updateTable("grabs")
        .set({
          status: "abandoned",
          external_client_job_id: null,
          output_path: null,
          failure_reason: "adoption released by operator; the download client was not changed",
          completed_at: now,
        })
        .where("id", "=", grabId)
        .where("status", "=", grab.status)
        .where("import_plan_id", "is", null)
        .executeTakeFirst();
      if (Number(released.numUpdatedRows) !== 1)
        reject(
          applicationMessage("apiMessage.the_adopted_download_changed_concurrently_468aa068d1"),
          "concurrent"
        );
      await trx
        .updateTable("download_client_observed_jobs")
        .set({ ownership: "unknown", grab_id: null })
        .where("grab_id", "=", grabId)
        .execute();
      await trx
        .updateTable("seed_contracts")
        .set({ source: RELEASED_SEED_SOURCE })
        .where("id", "=", contract.id)
        .execute();
      await trx
        .updateTable("download_adoption_batch_items")
        .set({ state: "released", updated_at: now })
        .where("grab_id", "=", grabId)
        .where("state", "=", "adopted")
        .execute();
      const auditId = randomUUID();
      const result: AdoptionReleaseResult = { grabId, released: true, reportId: auditId };
      await trx
        .insertInto("migration_reports")
        .values({
          id: auditId,
          source_app: "mediarr",
          source_version: "download-adoption-v1",
          source_location: `grab:${grabId}`,
          mode: "adoption-release",
          plan: JSON.stringify({
            grabId,
            clientId: grab.download_client_id,
            externalId: grab.external_client_job_id,
            resourceRef: grab.resource_ref,
            priorStatus: grab.status,
            correlationId,
            externalMutations: false,
          }),
          result: JSON.stringify(result),
          created_at: now,
          plan_hash: null,
        })
        .execute();
      return result;
    });
  }
}

export interface AdoptionReleaseResult {
  grabId: string;
  released: true;
  reportId: string;
}

/**
 * The single shared apply body (explicit preview/apply and batch apply). Must run inside the
 * caller's transaction: it serializes on the client and target rows, re-inspects the exact
 * evidence, and registers the grab, the source hold, the observation claim, the pack pin (packs)
 * and the audit row atomically.
 */
export async function registerDownloadAdoption(
  ...args: Parameters<typeof registerDownloadAdoptionBody>
): ReturnType<typeof registerDownloadAdoptionBody> {
  const [database, input, expectedEvidenceHash, options] = args;
  return withRepresentationWrite(database, (trx) =>
    registerDownloadAdoptionBody(trx, input, expectedEvidenceHash, options)
  );
}

async function registerDownloadAdoptionBody(
  trx: Db,
  input: DownloadAdoptionInput,
  expectedEvidenceHash: string,
  options: {
    idempotencyKey: string;
    correlationId: string;
    auditSourceLocation: string;
    auditPlan?: Record<string, unknown>;
  }
): Promise<{ grabId: string; reportId: string }> {
  // Serialize ownership claims for the same client and representation before rereading facts.
  // These no-op writes acquire database locks without changing the reviewed configuration.
  await lockDownloadClientOwnership(trx, input.clientId);
  const ref = parseAdoptionResourceRef(input.resourceRef);
  if (ref?.kind === "movie")
    await trx
      .updateTable("movie_representations")
      .set({ monitored: sql.ref("monitored") })
      .where("id", "=", input.representationSlotId ?? "")
      .execute();
  else if (ref?.kind === "episode")
    await trx
      .updateTable("episode_representations")
      .set({ monitored: sql.ref("monitored") })
      .where("id", "=", input.representationSlotId ?? "")
      .execute();
  else if (ref)
    await trx
      .updateTable("series")
      .set({ monitored: sql.ref("monitored") })
      .where("identity_id", "=", ref.seriesId)
      .execute();
  const facts = await new DownloadAdoptionService(trx).inspect(input);
  if (adoptionEvidenceHash(facts) !== expectedEvidenceHash)
    reject(
      applicationMessage("apiMessage.observation_or_target_policy_changed_3275ee6241"),
      "evidence-changed"
    );
  const grabId = randomUUID();
  const now = nowIso();
  await trx
    .insertInto("grabs")
    .values({
      id: grabId,
      release_title: facts.observed.name,
      resource_ref: input.resourceRef,
      indexer_id: null,
      download_client_id: input.clientId,
      external_client_job_id: input.externalId,
      status: "sent",
      grabbed_at: now,
      completed_at: null,
      import_plan_id: null,
      correlation_id: options.correlationId,
      stall_strikes: 0,
      last_progress: facts.observed.progress,
      last_progress_at: now,
      failure_reason: null,
      output_path: facts.observed.content_path,
      representation_slot: facts.slot.clientTag ?? facts.slot.key,
      representation_slot_key: facts.slot.key,
      representation_slot_id: facts.representation?.id ?? null,
      idempotency_key: options.idempotencyKey,
      actor_user_id: currentActorId(),
    })
    .execute();
  // Presence preserves the donor source even when Mediarr normally imports by moving files.
  // Unknown donor seed obligations must remain a hold, not guessed ratios or expiry times.
  await trx
    .insertInto("seed_contracts")
    .values({
      id: randomUUID(),
      grab_id: grabId,
      min_ratio: null,
      min_seed_time_seconds: null,
      pack_min_seed_time_seconds: null,
      source: "migration-adoption",
      created_at: now,
      satisfied_at: null,
    })
    .execute();
  const claimed = await trx
    .updateTable("download_client_observed_jobs")
    .set({ ownership: "mediarr", grab_id: grabId })
    .where("id", "=", input.observationId)
    .where("grab_id", "is", null)
    .where("last_seen_at", "=", facts.observed.last_seen_at)
    .where("gone_at", "is", null)
    .executeTakeFirst();
  if (Number(claimed.numUpdatedRows) !== 1)
    reject(
      applicationMessage("apiMessage.observation_ownership_changed_concurrently_review_a6e4c80a9c"),
      "concurrent"
    );
  if (facts.pack) {
    const pin = adoptionPackPinPlan(
      grabId,
      input.resourceRef,
      facts.slot.key,
      facts.pack.episodeRefs
    );
    await trx
      .insertInto("migration_reports")
      .values({
        id: randomUUID(),
        source_app: "mediarr",
        source_version: "download-adoption-v1",
        source_location: `grab:${grabId}`,
        mode: ADOPTION_PACK_PIN_MODE,
        plan: JSON.stringify(pin.plan),
        result: null,
        created_at: now,
        plan_hash: pin.planHash,
      })
      .execute();
  }
  const auditId = randomUUID();
  const result = { grabId, reportId: auditId };
  await trx
    .insertInto("migration_reports")
    .values({
      id: auditId,
      source_app: "mediarr",
      source_version: "download-adoption-v1",
      source_location: options.auditSourceLocation,
      mode: "adoption-apply",
      plan: JSON.stringify({
        ...input,
        ...options.auditPlan,
        correlationId: options.correlationId,
        packEpisodeCount: facts.pack?.episodeRefs.length ?? null,
        packPinDigest: facts.pack?.digest ?? null,
        externalMutations: false,
      }),
      result: JSON.stringify(result),
      created_at: now,
      plan_hash: null,
    })
    .execute();
  return result;
}

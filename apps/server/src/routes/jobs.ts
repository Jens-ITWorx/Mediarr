import {
  AppError,
  ErrorCode,
  eventListResponseSchema,
  heldBackQuerySchema,
  heldBackResponseSchema,
  jobListResponseSchema,
  jobSchema,
  jobStatusSchema,
  type JobDto,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { ACTIVE_GRAB_STATUSES, type DownloadRow } from "@mediarr/contracts/list-responses";
import { posterUrlsForRefs } from "./artwork.js";
import { grabUpgradeQualities } from "../services/grabUpgrades.js";
import { grabReleaseSources } from "../services/grabReleaseSource.js";
import { evidenceJob, importOutcomeFromPlan, queueEstimate, type QueueEvidenceJob } from "../services/downloadRowEvidence.js";
import {
  getSearchInteractiveStreamQuerySchema,
  getSearchSoulseekQuerySchema,
  getJobsQuerySchema,
  getDownloadsQuerySchema,
  getDecisionsQuerySchema,
  postJobsByIdCancelResponseSchema,
  getEventsQuerySchema,
  postSearchAcquireCandidateBodySchema,
  getDecisionsByIdReplayQuerySchema,
  postSearchAcquireBodySchema,
  getSearchInteractiveStreamQuerySchema_9563,
  getJobsByIdParamsSchema,
  getDecisionsByIdReplayParamsSchema,
} from "@mediarr/contracts/requests/jobs";
import { sql, type Db, type JobsTable } from "@mediarr/database";
import type { ReleaseGroup, SearchEvent } from "@mediarr/indexers";
import type { DomainEvent, JobChange } from "@mediarr/jobs";
import { sanitizeForEgress } from "@mediarr/networking";
import type { CandidateEvaluation } from "@mediarr/release-engine";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorizeAction, requireAdmin, WAVE1_ROUTE_AUTHORIZATION } from "../plugins/auth.js";
import { resourceLabels } from "./blocklist.js";
import {
  freshPrivacyScope,
  hideAdultRef,
  hidePrivateCorrelation,
  isAdultJobType,
  isAdultRef,
  privacyScope,
  requireAdult,
} from "../services/adultScope.js";
import { audioProfileAuthority, audioSearchAuthority } from "../services/audioProfilePolicy.js";
import { decisionReplayability, replayDecision } from "../services/decisionReplay.js";
import {
  InteractiveSearchAbortedError,
  InteractiveSearchService,
} from "../services/interactive-search.js";
import { loadDefaultPolicy } from "../services/policy.js";
import { HELD_BACK_ITEMS_MAX, heldBackSince, listHeldBackActions, summarizeHeldBackActions } from "../services/heldBackActions.js";
import { activityDigest } from "../services/activityDigest.js";
import { duplicateGrabs } from "../services/duplicateGrabs.js";
import { downloadCategoryDrifts, plannedDownloadDestinations } from "../services/downloadReadiness.js";
import { assertVideoComparisonReview } from "../services/videoComparisonReview.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { CAPTAIN_MOVIE_REF, CAPTAIN_SLOT } from "../services/captainPilotStorage.js";
import { captainPilotDispatch } from "../services/captainPilotTransfer.js";
import type { VideoComparisonReview } from "@mediarr/contracts";
import type { Runtime } from "../services/runtime.js";
import { SESSION_COOKIE, validateSession } from "../services/sessions.js";
import { publicSoulseekSnapshot, readSoulseekExplorer } from "../services/soulseekExplorer.js";
import { startSseHeartbeat } from "./sseHeartbeat.js";

/** Adult privacy boundary: keep jobs whose type is not an `adult.*` job type. */
const hideAdultJobType = (column: string) =>
  sql<boolean>`substr(${sql.ref(column)}, 1, 6) <> 'adult.'`;

/** Fresh (uncached) private-correlation lookup for request paths. */
async function isPrivateCorrelation(db: Db, correlationId: string | null): Promise<boolean> {
  if (!correlationId) return false;
  const row = await db
    .selectFrom("privacy_correlations")
    .select("correlation_id")
    .where("correlation_id", "=", correlationId)
    .executeTakeFirst();
  return row !== undefined;
}

/** True when a row must stay invisible outside the adult scope (adult ref, type or correlation). */
async function adultHidden(
  db: Db,
  row: { resource_ref: string | null; correlation_id: string | null; type?: string }
): Promise<boolean> {
  return (
    isAdultRef(row.resource_ref) ||
    isAdultJobType(row.type) ||
    (await isPrivateCorrelation(db, row.correlation_id))
  );
}

function queryBoolean(defaultValue: boolean) {
  return z.preprocess((value) => {
    if (value === "true" || value === "1") return true;
    if (value === "false" || value === "0") return false;
    return value;
  }, z.boolean().default(defaultValue));
}

function toDto(row: JobsTable): JobDto {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    priority: row.priority,
    resourceRef: row.resource_ref,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    progressCurrent: row.progress_current,
    progressTotal: row.progress_total,
    progressUnit: row.progress_unit,
    phase: row.phase,
    error: row.error ? (JSON.parse(row.error) as JobDto["error"]) : null,
    parentJobId: row.parent_job_id,
    correlationId: row.correlation_id,
  };
}

function publicGroupPreview(group: ReleaseGroup): Record<string, unknown> {
  return {
    key: group.key,
    title: group.title,
    sizeBytes: group.sizeBytes,
    bestSeeders: group.bestSeeders,
    sourceCount: group.sources.length,
    indexers: [...new Set(group.sources.map((source) => source.indexerName))],
  };
}

/** Strip release URLs/identities before an in-flight planner event reaches the browser. */
function publicSearchEvent(event: SearchEvent): Record<string, unknown> {
  switch (event.type) {
    case "planned":
      return {
        type: event.type,
        plan: event.plan.map((item) => ({
          indexerId: item.indexerId,
          indexerName: item.indexerName,
          queryCount: item.queries.length,
          strategies: [...new Set(item.queries.map((query) => query.strategy))],
          skipped: item.skipped,
        })),
      };
    case "results":
      return {
        type: event.type,
        indexerId: event.indexerId,
        newGroups: event.newGroups.map(publicGroupPreview),
        updatedGroups: event.updatedGroups.map(publicGroupPreview),
      };
    case "indexer-failed":
      return {
        type: event.type,
        indexerId: event.indexerId,
        error: "indexer request failed",
        durationMs: event.durationMs,
      };
    case "indexer-done":
      return event;
    case "done":
      return {
        type: event.type,
        attemptId: event.attemptId,
        fromCache: event.fromCache,
        groupCount: event.groups.length,
      };
  }
}

function publicEvidence(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicEvidence);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        /(url|uri|link|magnet|guid|hash|torrent|nzb|download|secret|token|key)/i.test(key)
          ? "[withheld]"
          : publicEvidence(item),
      ])
    );
  }
  return value;
}

/** Explicit response whitelist: future internal candidate fields cannot silently cross the API. */
function publicCandidate(candidate: CandidateEvaluation): Record<string, unknown> {
  return {
    groupKey: candidate.groupKey,
    title: candidate.title,
    indexers: candidate.indexers,
    sizeBytes: candidate.sizeBytes,
    seeders: candidate.seeders,
    protocol: candidate.protocol,
    parsed: candidate.parsed,
    quality: candidate.quality,
    formatScore: candidate.formatScore,
    matchedFormats: candidate.matchedFormats,
    rejections: candidate.rejections,
    pending: candidate.pending,
    accepted: candidate.accepted,
    scoreTuple: candidate.scoreTuple,
    provenance: candidate.provenance,
    ...(candidate.evidence ? { evidence: publicEvidence(candidate.evidence) } : {}),
  };
}

/** Pre-provenance snapshots recorded a guessed protocol; display that evidence as unknown. */
function historicalCandidates(raw: string): unknown {
  const candidates = JSON.parse(raw) as unknown;
  if (!Array.isArray(candidates)) return candidates;
  return candidates.map((item) => {
    if (!item || typeof item !== "object") return item;
    const candidate = item as Record<string, unknown>;
    const sources = candidate.provenance;
    const protocols = Array.isArray(sources)
      ? sources.map((source) =>
          source && typeof source === "object" ? (source as Record<string, unknown>).protocol : null
        )
      : [];
    const protocol =
      protocols.length > 0 &&
      protocols.every((value) => value === protocols[0]) &&
      (protocols[0] === "torrent" || protocols[0] === "usenet")
        ? protocols[0]
        : "unknown";
    return { ...candidate, protocol };
  });
}

export interface JobRouteOptions {
  /** SSE keepalive and session re-validation interval (default 15 s). */
  sseKeepaliveMs?: number | undefined;
  /** D16: concurrent `/events/stream` connections per user (default 8). */
  sseMaxConnectionsPerUser?: number | undefined;
  /** D16: a congested client that has not drained within this window is dropped (default 10 s). */
  sseDrainTimeoutMs?: number | undefined;
}

/** D16: hard cap on bytes queued for one SSE client before it is dropped (it reconnects). */
export const SSE_MAX_BUFFERED_BYTES = 1024 * 1024;
/** D16: process-wide cap on live `/events/stream` connections. */
export const SSE_MAX_CONNECTIONS = 200;

export function registerJobRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  options: JobRouteOptions = {}
): void {
  const sseKeepaliveMs = options.sseKeepaliveMs ?? 15_000;
  const sseMaxPerUser = options.sseMaxConnectionsPerUser ?? 8;
  const sseDrainTimeoutMs = options.sseDrainTimeoutMs ?? 10_000;
  /** D16: live stream count per user id (and in total) — enforced before the stream opens. */
  const sseConnections = new Map<string, number>();
  let sseTotal = 0;
  // Every stream adds one listener to each emitter; the caps above bound them, so the default
  // 10-listener warning is replaced by an explicit, reviewed ceiling (plus internal listeners).
  runtime.engine.changes.setMaxListeners(SSE_MAX_CONNECTIONS + 50);
  runtime.events.live.setMaxListeners(SSE_MAX_CONNECTIONS + 50);
  const interactiveSearch = new InteractiveSearchService(db, runtime);
  app.get(
    "/jobs",
    {
      schema: {
        querystring: z.object({
          status: jobStatusSchema.optional(),
          type: getJobsQuerySchema,
          correlationId: getJobsQuerySchema,
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
        response: { 200: jobListResponseSchema },
        tags: ["jobs"],
      },
    },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.jobs.read);
      const q = req.query as {
        status?: JobsTable["status"];
        type?: string;
        correlationId?: string;
        limit: number;
      };
      let query = db.selectFrom("jobs").selectAll();
      if (!(await privacyScope(req, db)).adult)
        query = query
          .where(hideAdultRef("jobs.resource_ref"))
          .where(hideAdultJobType("jobs.type"))
          .where(hidePrivateCorrelation("jobs.correlation_id"));
      if (q.status) query = query.where("status", "=", q.status);
      if (q.type) query = query.where("type", "=", q.type);
      if (q.correlationId) query = query.where("correlation_id", "=", q.correlationId);
      const rows = await query.orderBy("queued_at", "desc").limit(q.limit).execute();
      return { jobs: rows.map(toDto) };
    }
  );

  app.get(
    "/jobs/:id",
    {
      schema: {
        params: getJobsByIdParamsSchema,
        response: { 200: jobSchema },
        tags: ["jobs"],
      },
    },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.jobs.read);
      const { id } = req.params as { id: string };
      const row = await runtime.engine.get(id);
      if (!row || (!(await privacyScope(req, db)).adult && (await adultHidden(db, row))))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.job_not_found_57822dd250", { apiValue0: `${id}` }),
          404
        );
      return toDto(row);
    }
  );

  app.post(
    "/jobs/:id/cancel",
    {
      schema: {
        params: getJobsByIdParamsSchema,
        response: { 200: postJobsByIdCancelResponseSchema },
        tags: ["jobs"],
      },
    },
    async (req) => {
      // Jobs have no durable owner/requester field. Until they do, a viewer cannot prove that a job
      // is theirs, so cancellation is JOB_CONTROL: admins and operators (TODO 322), never viewers.
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.jobs.cancel);
      const { id } = req.params as { id: string };
      const row = await runtime.engine.get(id);
      if (!row || (!(await privacyScope(req, db)).adult && (await adultHidden(db, row))))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.job_not_found_57822dd250", { apiValue0: `${id}` }),
          404
        );
      await runtime.engine.requestCancel(id);
      return { ok: true as const };
    }
  );

  app.get(
    "/events",
    {
      schema: {
        querystring: getEventsQuerySchema,
        response: { 200: eventListResponseSchema },
        tags: ["events"],
      },
    },
    async (req) => {
      const q = req.query as {
        correlationId?: string;
        resourceRef?: string;
        type?: string;
        limit: number;
      };
      const events = await runtime.events.list({
        ...q,
        hidePrivate: !(await privacyScope(req, db)).adult,
      });
      return { events };
    }
  );

  /**
   * SN111: how many actions were held back since a moment (default the last 24 hours), per job type
   * and effect class with the latest reason. Read-only; scoped exactly like GET /events.
   */
  app.get(
    "/events/held-back",
    {
      schema: {
        querystring: heldBackQuerySchema,
        response: { 200: heldBackResponseSchema },
        tags: ["events"],
      },
    },
    async (req) => {
      const { since } = req.query as { since?: string };
      return summarizeHeldBackActions(db, {
        since: heldBackSince(since),
        hidePrivate: !(await privacyScope(req, db)).adult,
      });
    }
  );

  // SN028: the live line under the sidebar — how many transfers are active and their summed speed as
  // the download clients last reported it. Read-only, scoped like GET /downloads. Speed is null when
  // no client reported one (never shown as 0 MB/s).
  app.get("/downloads/throughput", { schema: { tags: ["download-clients"] } }, async (req) => {
    let grabs = db.selectFrom("grabs").select(["grabs.id"]).where("grabs.status", "in", ACTIVE_GRAB_STATUSES);
    if (!(await privacyScope(req, db)).adult)
      grabs = grabs.where(hideAdultRef("grabs.resource_ref")).where(hidePrivateCorrelation("grabs.correlation_id"));
    const ids = (await grabs.limit(1000).execute()).map((row) => row.id);
    if (ids.length === 0) return { active: 0, downloading: 0, bytesPerSecond: null };
    const observed = await db
      .selectFrom("download_client_observed_jobs")
      .select(["state", "download_speed"])
      .where("grab_id", "in", ids)
      .where("gone_at", "is", null)
      .execute();
    const downloading = observed.filter((row) => row.state === "downloading");
    const speeds = downloading
      .flatMap((row) => (row.download_speed === null || row.download_speed === undefined ? [] : [Number(row.download_speed)]))
      .filter((value) => Number.isFinite(value) && value >= 0);
    return {
      active: ids.length,
      downloading: downloading.length,
      bytesPerSecond: speeds.length > 0 ? speeds.reduce((sum, value) => sum + value, 0) : null,
    };
  });

  // SN118: the individual held-back actions (newest first) with the title each concerned; read-only,
  // scoped exactly like GET /events/held-back.
  app.get(
    "/events/held-back/items",
    {
      schema: {
        querystring: z.object({
          since: z.string().max(64).optional(),
          limit: z.coerce.number().int().min(1).max(HELD_BACK_ITEMS_MAX).default(100),
        }),
        tags: ["events"],
      },
    },
    async (req) => {
      const { since, limit } = req.query as { since?: string; limit: number };
      return listHeldBackActions(db, {
        since: heldBackSince(since),
        hidePrivate: !(await privacyScope(req, db)).adult,
        limit,
        labels: (refs) => resourceLabels(db, refs),
      });
    }
  );

  // OP036: the same item and slot downloading more than once; read-only, scoped like /events.
  app.get("/downloads/duplicate-grabs", { schema: { tags: ["download-clients"] } }, async (req) =>
    duplicateGrabs(db, { hidePrivate: !(await privacyScope(req, db)).adult })
  );

  // SN007 / OP024: what the automation did since a moment, scoped exactly like GET /events.
  app.get(
    "/activity/digest",
    { schema: { querystring: heldBackQuerySchema, tags: ["events"] } },
    async (req) => {
      const { since } = req.query as { since?: string };
      return activityDigest(db, {
        since: heldBackSince(since),
        hidePrivate: !(await privacyScope(req, db)).adult,
      });
    }
  );

  /** Release Explorer Soulseek source: the latest persisted peer search for one album (no slskd call). */
  app.get(
    "/search/soulseek",
    {
      schema: {
        querystring: getSearchSoulseekQuerySchema,
        tags: ["search"],
      },
    },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
      const { resourceRef } = req.query as { resourceRef: string };
      if (isAdultRef(resourceRef)) await requireAdult(req, db);
      return readSoulseekExplorer(db, resourceRef);
    }
  );

  /** Resource-bound interactive search with safe SSE previews and a terminal Decision Inspector. */
  app.get(
    "/search/interactive/stream",
    {
      schema: {
        querystring: z.object({
          resourceRef: getSearchInteractiveStreamQuerySchema,
          fresh: queryBoolean(true),
          representationTag: getSearchInteractiveStreamQuerySchema_9563,
          representationSlotKey: getSearchInteractiveStreamQuerySchema_9563,
        }),
        hide: true,
      },
    },
    async (req, reply) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
      const q = req.query as {
        resourceRef: string;
        fresh: boolean;
        representationTag?: string;
        representationSlotKey?: string;
      };
      // An adult target answers 404 outside the scope (before the stream opens); every other
      // target withholds 6000-6999 releases from a user outside the scope.
      if (isAdultRef(q.resourceRef)) await requireAdult(req, db);
      const hideAdultReleases = !(await privacyScope(req, db)).adult;
      const isAudiobook = q.resourceRef.startsWith("audiobook-edition:");
      if (!isAudiobook) await runtime.prepareIndexers();
      const policy = q.resourceRef.startsWith("audiobook-edition:")
        ? null
        : await loadDefaultPolicy(db);
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      // D16: a closed tab aborts the indexer fan-out instead of finishing a search nobody reads.
      const abort = new AbortController();
      const onClientGone = (): void => {
        if (!reply.raw.writableEnded) abort.abort();
      };
      reply.raw.on("close", onClientGone);
      // MA021: a slow indexer fan-out can stay silent for a while; keep mobile proxies from closing it.
      const stopHeartbeat = startSseHeartbeat(reply.raw);
      const send = (name: string, payload: unknown): void => {
        if (abort.signal.aborted) return;
        reply.raw.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
      };
      try {
        await runtime.events.append("search.interactive_started", {
          correlationId: req.id,
          resourceRef: q.resourceRef,
          payload: { representation: q.representationTag ?? null },
        });
        const result = await interactiveSearch.search(q.resourceRef, policy, {
          fresh: q.fresh,
          correlationId: req.id,
          representationTag: q.representationTag ?? null,
          representationSlotKey: q.representationSlotKey ?? null,
          hideAdultReleases,
          retainForReview: req.sessionUser?.role === "admin" &&
            q.resourceRef === CAPTAIN_MOVIE_REF && q.representationTag === CAPTAIN_SLOT &&
            await runtime.migrationExecution.captainPilotAvailable(CAPTAIN_MOVIE_REF, CAPTAIN_SLOT),
          signal: abort.signal,
          ...(isAudiobook ? { authorizeAudiobook: audioSearchAuthority(req) } : {}),
          onEvent: (event) =>
            send(event.type === "done" ? "search-done" : event.type, publicSearchEvent(event)),
        });
        if (!result) {
          send("failed", { code: ErrorCode.NOT_FOUND, message: "search target no longer exists" });
        } else if ("excluded" in result) {
          send("blocked", {
            code: "ACQUISITION_BLOCKED",
            message: "Acquisition is blocked by an active operator control.",
            exclusion: result.excluded,
          });
        } else {
          send("evaluated", {
            attemptId: result.attemptId,
            snapshotId: result.decision.snapshotId,
            configFingerprint: result.decision.configFingerprint,
            fromCache: result.fromCache,
            ...(result.reviewId ? { reviewId: result.reviewId } : {}),
            candidates: result.decision.candidates.map(publicCandidate),
            winnerGroupKey: result.decision.winner?.groupKey ?? null,
            ...(result.scoreThreshold ? { scoreThreshold: result.scoreThreshold } : {}),
          });
        }
      } catch (error) {
        if (abort.signal.aborted || error instanceof InteractiveSearchAbortedError) {
          await runtime.events
            .append("search.interactive_cancelled", {
              correlationId: req.id,
              resourceRef: q.resourceRef,
              payload: { reason: "client disconnected" },
            })
            .catch(() => undefined);
          return;
        }
        await runtime.events.append("search.interactive_failed", {
          correlationId: req.id,
          resourceRef: q.resourceRef,
          payload: { reason: "interactive search failed" },
        });
        req.log.error(
          { errorName: error instanceof Error ? error.name : "unknown", correlationId: req.id },
          "interactive search failed"
        );
        send("failed", {
          code: error instanceof AppError ? error.code : ErrorCode.INTERNAL,
          message: error instanceof AppError ? error.message : "interactive search failed",
          correlationId: req.id,
        });
      } finally {
        stopHeartbeat();
        reply.raw.off("close", onClientGone);
        reply.raw.end();
      }
    }
  );

  app.get("/search/captain-pilot", {
    schema: { querystring: z.strictObject({ resourceRef: z.string().max(128), slot: z.string().max(128) }), hide: true },
  }, async req => {
    requireAdmin(req);
    const { resourceRef, slot } = req.query as { resourceRef: string; slot: string };
    return { available: await runtime.migrationExecution.captainPilotAvailable(resourceRef, slot) };
  });

  app.post("/migration/takeover/acquire-candidate", {
    schema: { body: z.strictObject({
      resourceRef: z.literal(CAPTAIN_MOVIE_REF), groupKey: z.string().min(1).max(512),
      attemptId: z.string().uuid(),
    }), hide: true },
  }, async req => {
    const actor = await currentAdminReadScope(req, db);
    const assertPilotActor = async () => {
      if ((await currentAdminReadScope(req, db)).key !== actor.key)
        throw new AppError(ErrorCode.FORBIDDEN, "The pilot administrator session changed.", 403);
    };
    const { groupKey, attemptId } = req.body as { groupKey: string; attemptId: string };
    return runtime.migrationExecution.runCaptainPilot(CAPTAIN_MOVIE_REF, CAPTAIN_SLOT, async () => {
      await runtime.prepareIndexers();
      const result = await interactiveSearch.acquireCandidate(
        CAPTAIN_MOVIE_REF, groupKey, attemptId, await loadDefaultPolicy(db), {
          correlationId: req.id, representationTag: CAPTAIN_SLOT, hideAdultReleases: true,
          assertPilotActor,
          scopedFilmPilot: captainPilotDispatch(async () => {
            await assertPilotActor();
            if (!(await runtime.migrationExecution.allowsDispatch(CAPTAIN_MOVIE_REF, CAPTAIN_SLOT))) return null;
            const grant = await runtime.effectBroker.authorize("ACQUISITION", "download.add");
            return grant.granted ? grant.capability : null;
          }),
        }
      );
      if (result.status !== "grabbed")
        throw new AppError(ErrorCode.CONFLICT, "The reviewed release could not be admitted to the single-film pilot.", 409, result);
      return result;
    });
  });

  /** Manual selection from one exact resource-bound search attempt. */
  app.post(
    "/search/acquire-candidate",
    {
      schema: {
        body: postSearchAcquireCandidateBodySchema,
        tags: ["search"],
      },
    },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.acquire);
      const body = req.body as {
        resourceRef: string;
        groupKey: string;
        attemptId: string;
        reviewId?: string;
        videoComparisonReview?: VideoComparisonReview;
        representationTag?: string;
        representationSlotKey?: string;
        override?: { reasons: string[] };
      };
      if (isAdultRef(body.resourceRef)) await requireAdult(req, db);
      const hideAdultReleases = !(await privacyScope(req, db)).adult;
      const isAudiobook = body.resourceRef.startsWith("audiobook-edition:");
      if (isAudiobook && !body.reviewId)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.audiobook_acquisition_requires_a_current_e652b5fce5"),
          409
        );
      if (isAudiobook) {
        if (body.representationTag || body.representationSlotKey)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.audiobook_acquisition_uses_only_the_090b024f4a"),
            400
          );
        const result = await interactiveSearch.acquireCandidate(
          body.resourceRef,
          body.groupKey,
          body.attemptId,
          null,
          {
            correlationId: req.id,
            ...(body.reviewId ? { reviewId: body.reviewId } : {}),
            authorizeAudiobook: audioProfileAuthority(req),
          }
        );
        if (result.status === "stale")
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.audiobook_search_results_changed_search_c3ec2a1bb2"),
            409,
            result
          );
        if (result.status === "blocked")
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.acquisition_is_blocked_e7871882e3", {
              apiValue0: `${result.reason}`,
            }),
            409,
            result
          );
        if (result.status === "not_found")
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.the_selected_audio_candidate_is_32ca4a049e"),
            404,
            result
          );
        if (result.status === "rejected")
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.the_selected_audio_candidate_is_cd2ecd769e"),
            409,
            result
          );
        if (result.status === "failed")
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.the_selected_audio_candidate_could_3d2fe96412"),
            409,
            result
          );
        return result;
      }
      if (body.videoComparisonReview) {
        const before = await currentVideoComparisonScope(req,db,true);
        await assertVideoComparisonReview(db,runtime,{resourceRef:body.resourceRef,attemptId:body.attemptId,snapshotId:body.videoComparisonReview.snapshotId,configFingerprint:body.videoComparisonReview.configFingerprint,...(body.representationTag?{representationTag:body.representationTag}:{}),...(body.representationSlotKey?{representationSlotKey:body.representationSlotKey}:{})},body.groupKey,body.videoComparisonReview,before);
        if ((await currentVideoComparisonScope(req,db,true)).key !== before.key) throw new AppError(ErrorCode.FORBIDDEN,"Video comparison scope changed during review",403);
      }
      await runtime.prepareIndexers();
      const policy = await loadDefaultPolicy(db);
      const result = await interactiveSearch.acquireCandidate(
        body.resourceRef,
        body.groupKey,
        body.attemptId,
        policy,
        {
          correlationId: req.id,
          representationTag: body.representationTag ?? null,
          representationSlotKey: body.representationSlotKey ?? null,
          hideAdultReleases,
          ...(body.override ? { override: body.override } : {}),
          ...(body.videoComparisonReview ? { videoComparisonReview: body.videoComparisonReview, currentVideoComparisonScope: () => currentVideoComparisonScope(req,db,true) } : {}),
        }
      );
      if (result.status === "stale") {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.search_results_changed_inspect_the_4c46ebb87c"),
          409,
          result
        );
      }
      if (result.status === "blocked") {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.acquisition_is_blocked_e7871882e3", {
            apiValue0: `${result.reason}`,
          }),
          409,
          result
        );
      }
      if (result.status === "not_found") {
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.the_selected_search_candidate_is_b74c480f20"),
          404,
          result
        );
      }
      if (result.status === "rejected") {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.the_selected_candidate_does_not_1ab9c7ccb0"),
          409,
          result
        );
      }
      if (result.status === "failed") {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.the_selected_candidate_could_not_6459f9b826"),
          409,
          result
        );
      }
      return result;
    }
  );

  /** Manual "search now" for a library item — the automatic interactive end of G04. */
  app.post(
    "/search/acquire",
    {
      schema: { body: postSearchAcquireBodySchema, tags: ["search"] },
    },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.acquire);
      const { resourceRef } = req.body as { resourceRef: string };
      if (isAdultRef(resourceRef)) await requireAdult(req, db);
      await runtime.prepareIndexers();
      const policy = await loadDefaultPolicy(db);
      // representation-aware: a multi-slot movie acquires each version; single-rep is unchanged
      const { perSlot } = await runtime.orchestrator.acquireItem(resourceRef, policy, {
        trigger: "interactive",
        correlationId: req.id,
      });
      return { grabbed: perSlot.some((s) => s.result.grabbed), perSlot };
    }
  );

  /** Active + recent grabs for the transfers surface. */
  app.get(
    "/downloads",
    {
      schema: {
        querystring: getDownloadsQuerySchema,
        tags: ["downloads"],
      },
    },
    async (req) => {
      const { limit, resourceRef, state, q, cursor } = req.query as z.infer<typeof getDownloadsQuerySchema>;
      const readScope = await currentVideoComparisonScope(req, db);
      let query = db.selectFrom("grabs");
      if (!readScope.adult)
        query = query
          .where(hideAdultRef("grabs.resource_ref"))
          .where(hidePrivateCorrelation("grabs.correlation_id"));
      if (resourceRef) query = query.where("resource_ref", "=", resourceRef);
      if (state !== "all") query = query.where("status", state === "active" ? "in" : "not in", ACTIVE_GRAB_STATUSES);
      if (q) {
        const pattern = `%${q.toLowerCase().replace(/[!%_]/g, value => `!${value}`)}%`;
        query = query.where(sql<boolean>`lower(release_title) like ${pattern} escape '!'`);
      }
      const scope = JSON.stringify([state, resourceRef ?? null, q]);
      const total = Number((await query.select(eb => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow()).n);
      if (cursor) {
        const schema = z.object({ v: z.literal(1), scope: z.literal(scope), at: z.string().min(1).max(128), id: z.string().min(1).max(512) }).strict();
        let position: z.infer<typeof schema>;
        try { position = schema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))); }
        catch { throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.downloadCursorInvalid"), 400); }
        query = query.where(eb => eb.or([
          eb("grabbed_at", "<", position.at),
          eb.and([eb("grabbed_at", "=", position.at), eb("id", "<", position.id)]),
        ]));
      }
      const selected = await query.selectAll().orderBy("grabbed_at", "desc").orderBy("id", "desc").limit(limit + 1).execute();
      const rows = selected.slice(0, limit);
      const last = rows.at(-1);
      // OP029: a row links to its title's page when the ref resolves to one.
      const names = await resourceLabels(db, [
        ...new Set(rows.flatMap((r) => (r.resource_ref ? [r.resource_ref] : []))),
      ]);
      // VI008: a transfer row shows its title's poster. Private (adult) titles never get one here.
      const posters = await posterUrlsForRefs(
        db,
        rows.map((r) => (r.resource_ref && !isAdultRef(r.resource_ref) ? r.resource_ref : null))
      ).catch(() => new Map<string, string>());
      // OP032 / OP033 / OP037: what the client last reported for each grab (sizes, state, ratio)
      // and the seed goal of the indexer it came from, so a row reads "3.2 of 8.4 GiB".
      const grabIds = rows.map((r) => r.id);
      const observedRows = grabIds.length
        ? await db
            .selectFrom("download_client_observed_jobs")
            .selectAll()
            .where("grab_id", "in", grabIds)
            .where("gone_at", "is", null)
            .execute()
        : [];
      const observedByGrab = new Map(observedRows.map((o) => [o.grab_id!, o]));
      // OP125: a queued job's place needs the rest of its client's current queue (any owner).
      const queuedClients = [...new Set(observedRows.filter((o) => o.state === "queued").map((o) => o.client_id))];
      const clientQueues = new Map<string, QueueEvidenceJob[]>();
      if (queuedClients.length)
        for (const job of await db
          .selectFrom("download_client_observed_jobs")
          .select(["id", "client_id", "state", "queue_position", "size_bytes", "downloaded_bytes", "download_speed"])
          .where("client_id", "in", queuedClients)
          .where("gone_at", "is", null)
          .where("state", "in", ["queued", "downloading"])
          .execute()) {
          const list = clientQueues.get(job.client_id) ?? [];
          list.push(evidenceJob(job));
          clientQueues.set(job.client_id, list);
        }
      // OP039 / OP063: where the import journal placed each grab's files.
      const planIds = [...new Set(rows.flatMap((r) => (r.import_plan_id ? [r.import_plan_id] : [])))];
      const plans = planIds.length
        ? await db.selectFrom("import_plans").select(["id", "status", "plan"]).where("id", "in", planIds).execute()
        : [];
      const planOps = planIds.length
        ? await db.selectFrom("file_operations").select(["plan_id", "kind", "target_path", "state"])
            .where("plan_id", "in", planIds).where("kind", "in", ["hardlink", "reflink", "place"]).execute()
        : [];
      const importOutcomes = new Map(plans.map((p) => [p.id, importOutcomeFromPlan(p.status, p.plan, planOps.filter((op) => op.plan_id === p.id))]));
      const indexerIds = [...new Set(rows.flatMap((r) => (r.indexer_id ? [r.indexer_id] : [])))];
      const seedGoals = new Map(
        (indexerIds.length
          ? await db.selectFrom("indexers").select(["id", "seed_ratio"]).where("id", "in", indexerIds).execute()
          : []
        ).map((i) => [i.id, i.seed_ratio])
      );
      // OP035: an active upgrade grab names the quality it replaces and the one it brings.
      const upgrades = await grabUpgradeQualities(db, rows);
      // OP045: the indexer and the release's age, to spot indexers with slow or dead releases.
      const sources = await grabReleaseSources(db, rows);
      const [destinations, categoryDrifts] = await Promise.all([
        plannedDownloadDestinations(db, rows, { roots: runtime.workbench.roots(), libraryRoots: runtime.libraryRoots }),
        downloadCategoryDrifts(db, rows, observedRows),
      ]);
      // VI019: an idle transfers card names when the next automatic search round runs.
      const nextSearchAt = state === "active"
        ? ((await db.selectFrom("job_schedules").select("next_run_at")
            .where("name", "=", "hunt-tick").where("enabled", "=", 1).executeTakeFirst())?.next_run_at ?? null)
        : undefined;
      if ((await currentVideoComparisonScope(req, db)).key !== readScope.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Current Downloads scope changed. Refresh before inspecting its evidence", 403);
      return {
        total,
        ...(nextSearchAt !== undefined ? { nextSearchAt } : {}),
        nextCursor: selected.length > limit && last ? Buffer.from(JSON.stringify({ v: 1, scope, at: last.grabbed_at, id: last.id })).toString("base64url") : null,
        downloads: rows.map((r): DownloadRow => ({
          id: r.id,
          title: r.release_title,
          resourceRef: r.resource_ref,
          resourceHref: r.resource_ref ? (names.get(r.resource_ref)?.href ?? null) : null,
          status: r.status,
          progress: r.last_progress,
          failureReason: r.failure_reason ? sanitizeForEgress(r.failure_reason).value : null,
          grabbedAt: r.grabbed_at,
          completedAt: r.completed_at,
          // §27 — the identifiers per-torrent controls need; without them the UI cannot address
          // the job in its client at all.
          downloadClientId: r.download_client_id,
          externalClientJobId: r.external_client_job_id,
          correlationId: r.correlation_id,
          posterUrl: (r.resource_ref && posters.get(r.resource_ref)) || null,
          transfer: (() => {
            const o = observedByGrab.get(r.id);
            return o
              ? {
                  state: o.state,
                  sizeBytes: o.size_bytes,
                  downloadedBytes: o.downloaded_bytes,
                  ratio: o.ratio,
                  seeding: Boolean(o.seeding),
                  lastSeenAt: o.last_seen_at,
                  errorMessage: o.error_message ? sanitizeForEgress(o.error_message).value : null,
                  trackerState: o.tracker_state ? sanitizeForEgress(o.tracker_state).value : null,
                }
              : null;
          })(),
          queue: (() => {
            const o = observedByGrab.get(r.id);
            return o ? queueEstimate(evidenceJob(o), clientQueues.get(o.client_id) ?? []) : null;
          })(),
          importOutcome: r.import_plan_id ? (importOutcomes.get(r.import_plan_id) ?? null) : null,
          seedRatioGoal: r.indexer_id ? (seedGoals.get(r.indexer_id) ?? null) : null,
          importPlanned: r.import_plan_id !== null,
          indexerName: sources.get(r.id)?.indexerName ?? null,
          releasePublishedAt: sources.get(r.id)?.publishedAt ?? null,
          plannedDestination: destinations.get(r.id) ?? null,
          categoryDrift: categoryDrifts.get(r.id) ?? null,
          ...(upgrades.has(r.id) ? { upgrade: upgrades.get(r.id)! } : {}),
        })),
      };
    }
  );

  /** Decision Inspector data: persisted snapshots reproduce WHY a grab happened (G04/G05). */
  app.get(
    "/decisions",
    {
      schema: {
        querystring: getDecisionsQuerySchema,
        tags: ["decisions"],
      },
    },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
      const q = req.query as { resourceRef?: string; limit: number };
      // Large policy/input columns stay in the database; only their replayability is derived.
      let query = db
        .selectFrom("decision_snapshots")
        .select([
          "id",
          "resource_ref",
          "profile_id",
          "config_fingerprint",
          "policy_version",
          "ranking",
          "winner_title",
          "candidates",
          "decided_at",
          decisionReplayability().as("replay"),
        ]);
      const hidden = !(await privacyScope(req, db)).adult;
      if (hidden)
        query = query
          .where(hideAdultRef("decision_snapshots.resource_ref"))
          .where(hidePrivateCorrelation("decision_snapshots.correlation_id"));
      if (q.resourceRef) query = query.where("resource_ref", "=", q.resourceRef);
      const rows = await query.orderBy("decided_at", "desc").limit(q.limit).execute();

      // Soulseek candidate snapshots — the SAME Decision Inspector, source-tagged with peer/queue/
      // speed/completeness so the UI renders them WITHOUT pretending they are torrent releases.
      let slQuery = db.selectFrom("soulseek_candidate_snapshots").selectAll();
      if (hidden)
        slQuery = slQuery.where(hideAdultRef("soulseek_candidate_snapshots.resource_ref"));
      if (q.resourceRef) slQuery = slQuery.where("resource_ref", "=", q.resourceRef);
      const slRows = await slQuery.orderBy("captured_at", "desc").limit(q.limit).execute();

      return {
        decisions: rows.map((r) => ({
          id: r.id,
          resourceRef: r.resource_ref,
          profileId: r.profile_id,
          configFingerprint: r.config_fingerprint,
          policyVersion: r.policy_version,
          ranking: r.ranking ? (JSON.parse(r.ranking) as unknown) : null,
          replay: r.replay,
          winnerTitle: r.winner_title,
          candidates: historicalCandidates(r.candidates),
          decidedAt: r.decided_at,
        })),
        soulseekCandidates: slRows.map(publicSoulseekSnapshot),
      };
    }
  );

  /** Read-only historical simulation of one stored decision under its current or another profile. */
  app.get(
    "/decisions/:id/replay",
    {
      schema: {
        params: getDecisionsByIdReplayParamsSchema,
        querystring: getDecisionsByIdReplayQuerySchema,
        tags: ["decisions"],
      },
    },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
      const { id } = req.params as { id: string };
      const { profileId } = req.query as { profileId?: string };
      if (!(await privacyScope(req, db)).adult) {
        const snapshot = await db
          .selectFrom("decision_snapshots")
          .select(["resource_ref", "correlation_id"])
          .where("id", "=", id)
          .executeTakeFirst();
        if (snapshot && (await adultHidden(db, snapshot)))
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.decision_snapshot_not_found_b2a2a55d4b"),
            404
          );
      }
      return replayDecision(db, id, profileId);
    }
  );

  /**
   * SSE stream of live job changes + domain events. The default live-update channel for the UI
   * (JOBS_EVENTS_OBSERVABILITY: SSE unless WebSockets proven necessary).
   */
  app.get("/events/stream", { schema: { hide: true } }, (req, reply) => {
    const connectUser = authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.jobs.read);
    // D16: bounded fan-out — a runaway tab (or a script) cannot open unlimited streams.
    if (
      (sseConnections.get(connectUser.id) ?? 0) >= sseMaxPerUser ||
      sseTotal >= SSE_MAX_CONNECTIONS
    ) {
      throw new AppError(
        ErrorCode.RATE_LIMITED,
        applicationMessage("apiMessage.too_many_live_event_streams_8be96e08a5"),
        429,
        {
          retryAfterSeconds: 5,
        }
      );
    }
    sseConnections.set(connectUser.id, (sseConnections.get(connectUser.id) ?? 0) + 1);
    sseTotal++;
    // D4: the session is re-validated on every keepalive. Keep the exact session token presented
    // at connect so a logout, expiry, disable or role change ends the stream within one interval.
    const signedToken = req.cookies[SESSION_COOKIE];
    const unsigned = signedToken ? req.unsignCookie(signedToken) : null;
    const sessionToken = unsigned?.valid && unsigned.value ? unsigned.value : null;
    // Adult privacy boundary: the scope starts closed, resolves at connect and is recomputed on
    // every keepalive, so a revoke or a disabled domain closes the channel within one interval.
    let scope = { adult: false };
    void privacyScope(req, db)
      .then((next) => {
        scope = next;
      })
      .catch(() => undefined);
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    reply.raw.write(`: connected\n\n`);

    // D16 backpressure: a client that stops reading must not grow an unbounded buffer. When
    // write() reports a full buffer the client gets `sseDrainTimeoutMs` to drain; past that, or past
    // SSE_MAX_BUFFERED_BYTES queued, the socket is destroyed (EventSource reconnects and refetches).
    let drainTimer: NodeJS.Timeout | null = null;
    const write = (chunk: string): void => {
      if (closed) return;
      const ok = reply.raw.write(chunk);
      if (reply.raw.writableLength > SSE_MAX_BUFFERED_BYTES) {
        dropSlowClient();
        return;
      }
      if (!ok && !drainTimer) {
        drainTimer = setTimeout(() => {
          drainTimer = null;
          dropSlowClient();
        }, sseDrainTimeoutMs);
        drainTimer.unref?.();
        reply.raw.once("drain", () => {
          if (drainTimer) clearTimeout(drainTimer);
          drainTimer = null;
        });
      }
    };
    const send = (eventName: string, data: unknown): void => {
      write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // Private checks may hit the database; one chain per connection keeps delivery in order.
    let delivery: Promise<void> = Promise.resolve();
    const deliver = (
      eventName: string,
      data: unknown,
      row: { resourceRef: string | null; correlationId: string | null; type: string },
      isAdultType: boolean
    ): void => {
      if (scope.adult) {
        delivery = delivery.then(() => send(eventName, data)).catch(() => undefined);
        return;
      }
      if (isAdultRef(row.resourceRef) || isAdultType) return;
      delivery = delivery
        .then(async () => {
          // Fail closed: an unanswerable private check drops the event.
          // Owning service transactions can seal an existing correlation without notifying the
          // process-local index. Its negative TTL must never authorize private live fanout.
          const hidden = await isPrivateCorrelation(db, row.correlationId).catch(() => true);
          if (!hidden) send(eventName, data);
        })
        .catch(() => undefined);
    };
    const onJobChange = (change: JobChange): void =>
      deliver("job", change, change, isAdultJobType(change.type));
    const onEvent = (event: DomainEvent): void =>
      deliver("activity", event, event, event.type.startsWith("adult."));

    let closed = false;
    const detach = (): void => {
      if (closed) return;
      closed = true;
      const open = (sseConnections.get(connectUser.id) ?? 1) - 1;
      if (open > 0) sseConnections.set(connectUser.id, open);
      else sseConnections.delete(connectUser.id);
      sseTotal = Math.max(0, sseTotal - 1);
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = null;
      clearInterval(keepalive);
      runtime.engine.changes.off("change", onJobChange);
      runtime.events.live.off("event", onEvent);
    };
    const endStream = (): void => {
      // Stop delivering immediately, then close the response (a reconnect then answers 401).
      scope = { adult: false };
      detach();
      reply.raw.end();
    };
    /**
     * D16: a client that stopped reading never drains, so `end()` would leave its socket and the
     * queued buffer alive while its slot is already freed. Destroy the socket: the buffer is
     * released at once and EventSource reconnects (and refetches) if the client is still there.
     */
    const dropSlowClient = (): void => {
      scope = { adult: false };
      detach();
      reply.raw.destroy();
      req.raw.socket?.destroy();
    };

    runtime.engine.changes.on("change", onJobChange);
    runtime.events.live.on("event", onEvent);
    const keepalive = setInterval(() => {
      void (async () => {
        // Fail closed: an unanswerable session check ends the stream.
        const session = sessionToken
          ? await validateSession(db, sessionToken).catch(() => null)
          : null;
        if (closed) return;
        if (
          !session ||
          session.user.id !== connectUser.id ||
          session.user.role !== connectUser.role
        ) {
          endStream();
          return;
        }
        // re-read the permission itself: the session captured at connect never sees a revoke
        scope = await freshPrivacyScope(req, db).catch(() => ({ adult: false }));
        if (!closed) write(`: keepalive\n\n`);
      })();
    }, sseKeepaliveMs);

    req.raw.on("close", detach);
    reply.raw.on("close", detach);
  });
}

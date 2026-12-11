import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db, type SeriesSearchRequestsTable } from "@mediarr/database";
import { z } from "zod";
import type { JobContext, JobEngine } from "@mediarr/jobs";
import { listSeriesSearchTargets } from "./huntTargets.js";
import { seriesWatchOrderPriorities } from "./watchOrder.js";

const ACTIVE = ["pending", "syncing", "ready", "searching"] as const;
const REQUEST_STATES = [...ACTIVE, "completed", "failed", "cancelled"] as const;
const JOB_STATES = ["queued", "running", "succeeded", "failed", "cancelled"];
const textBounds = {
  id: 36, series_identity_id: 36, tmdb_id: 64, sync_job_id: 36, job_id: 36,
  scan_cursor: 2048, error: 2048, correlation_id: 256, created_at: 64, updated_at: 64,
};
const byteLength = (db: Db, column: string) => isPostgresDb(db)
  ? sql<number>`octet_length(${sql.ref(column)})`
  : sql<number>`length(cast(${sql.ref(column)} as blob))`;

/** The driver never receives unbounded stored intent text. Nullable overflow is still invalid evidence. */
export function seriesSearchRequestColumns(db: Db) {
  const fields = Object.entries(textBounds);
  return [
    ...fields.map(([column, max]) => sql<string | null>`case when ${byteLength(db, column)} <= ${max}
      then ${sql.ref(column)} else null end`.as(column)),
    sql<string | null>`case when status in (${sql.join(REQUEST_STATES)}) then status else null end`.as("status"),
    sql<number | null>`case when targets_registered between 0 and 2147483647
      then targets_registered else null end`.as("targets_registered"),
    sql<number>`case when ${sql.join(fields.map(([column, max]) =>
      sql`(${sql.ref(column)} is null or ${byteLength(db, column)} <= ${max})`), sql` and `)}
      then 1 else 0 end`.as("evidence_valid"),
  ];
}
const requestSchema = z.object({
  id: z.string().uuid(), series_identity_id: z.string().uuid(), tmdb_id: z.string().min(1).max(64).nullable(),
  status: z.enum(REQUEST_STATES), sync_job_id: z.string().uuid().nullable(), job_id: z.string().uuid().nullable(),
  scan_cursor: z.string().max(2048).nullable(), targets_registered: z.number().int().min(0).max(2147483647),
  error: z.string().max(2048).nullable(), correlation_id: z.string().min(1).max(256),
  created_at: z.string().datetime(), updated_at: z.string().datetime(), evidence_valid: z.literal(1),
});
export function parseSeriesSearchRequest(row: unknown): SeriesSearchRequestsTable {
  const parsed = requestSchema.safeParse(row);
  if (!parsed.success) throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.stored_series_search_evidence_requires_06564c82d0"), 409);
  const { evidence_valid: _valid, ...request } = parsed.data;
  return request;
}

export async function readSeriesSearchFollowup(
  db: Db, id: string, seriesId: string, type: "series.sync-episodes" | "series.search"
) {
  return db.selectFrom("jobs").select([
    sql<string>`case when status in (${sql.join(JOB_STATES)}) then status else 'invalid' end`.as("status"),
    (type === "series.sync-episodes"
      ? sql<string | null>`case when ${byteLength(db, "result")} <= 4096 then result else null end`
      : sql<string | null>`null`).as("result"),
  ]).where("id", "=", id).where("type", "=", type)
    .where("resource_ref", "=", `series:${seriesId}`).executeTakeFirst();
}

export function hasSeriesSyncEvidence(
  job: { status: string; result: string | null } | null | undefined
): boolean {
  if (job?.status !== "succeeded" || !job.result || Buffer.byteLength(job.result) > 4096) return false;
  try {
    const result = JSON.parse(job.result) as Record<string, unknown> | null;
    return (
      result !== null &&
      typeof result === "object" &&
      !Array.isArray(result) &&
      !("suppressed" in result) &&
      !("skipped" in result) &&
      typeof result.seasons === "number" &&
      Number.isSafeInteger(result.seasons) &&
      result.seasons >= 0 &&
      typeof result.episodesAdded === "number" &&
      Number.isSafeInteger(result.episodesAdded) &&
      result.episodesAdded >= 0
    );
  } catch {
    return false;
  }
}

/** Persist admitted work or a failed follow-up receipt inside the canonical Add transaction. */
export async function registerSeriesSearchIntent(
  db: Db,
  input: {
    id: string;
    seriesIdentityId: string;
    tmdbId: string | null;
    correlationId: string;
    admissionError?: string;
  }
): Promise<SeriesSearchRequestsTable> {
  if (!db.isTransaction) throw new Error("Series search intent requires the Add transaction");
  const existing = await db
    .selectFrom("series_search_requests")
    .select(seriesSearchRequestColumns(db))
    .where("id", "=", input.id)
    .executeTakeFirst();
  if (existing) {
    const request = parseSeriesSearchRequest(existing);
    if (request.series_identity_id !== input.seriesIdentityId)
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.search_request_belongs_to_another_454f8be213"), 409);
    return request;
  }
  const now = nowIso();
  const inserted = await db
    .insertInto("series_search_requests")
    .values({
      id: input.id,
      series_identity_id: input.seriesIdentityId,
      tmdb_id: input.tmdbId,
      status: input.admissionError ? "failed" : input.tmdbId ? "pending" : "ready",
      sync_job_id: null,
      job_id: null,
      scan_cursor: null,
      targets_registered: 0,
      error: input.admissionError ?? null,
      correlation_id: input.correlationId,
      created_at: now,
      updated_at: now,
    })
    .onConflict((oc) => oc.doNothing())
    .returning(seriesSearchRequestColumns(db))
    .executeTakeFirst();
  if (inserted) return parseSeriesSearchRequest(inserted);
  const active = await db
    .selectFrom("series_search_requests")
    .select(seriesSearchRequestColumns(db))
    .where("series_identity_id", "=", input.seriesIdentityId)
    .where("status", "in", [...ACTIVE])
    .executeTakeFirst();
  if (!active)
    throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.refresh_the_current_series_search_c77060bd60"), 409);
  return parseSeriesSearchRequest(active);
}

export function createSeriesSearchService(deps: {
  db: Db;
  engine: JobEngine;
  authorize: (exec?: Db) => Promise<void>;
}) {
  const { db, engine } = deps;
  const transaction = <T>(ctx: JobContext, work: (trx: Db) => Promise<T>) => {
    if (!ctx.withActiveTransaction)
      throw new Error("Series search requires a fenced job transaction");
    return ctx.withActiveTransaction(async (trx) => {
      await deps.authorize(trx);
      const result = await work(trx);
      await deps.authorize(trx);
      return result;
    });
  };
  async function lock(trx: Db, id: string) {
    const row = await trx
      .updateTable("series_search_requests")
      .set({ updated_at: nowIso() })
      .where("id", "=", id)
      .returning(seriesSearchRequestColumns(trx))
      .executeTakeFirst();
    return row ? parseSeriesSearchRequest(row) : undefined;
  }
  async function schedule(trx: Db, request: SeriesSearchRequestsTable, parentJobId: string) {
    const job = await engine.enqueueInTransaction(
      trx,
      "series.search",
      { requestId: request.id },
      {
        idempotencyKey: `series.search:${request.id}:${request.scan_cursor ?? "start"}`,
        resourceRef: `series:${request.series_identity_id}`,
        correlationId: request.correlation_id,
        parentJobId,
        workload: "hunt",
      }
    );
    await trx
      .updateTable("series_search_requests")
      .set({
        status: "searching",
        job_id: job.id,
        error: null,
        updated_at: nowIso(),
      })
      .where("id", "=", request.id)
      .execute();
    return job.id;
  }
  return {
    authorize: deps.authorize,
    /** Existing scheduler/engine recovery: at most ten intents, each under the current parent fence. */
    async recover(ctx: JobContext) {
      await deps.authorize();
      const requests = await db
        .selectFrom("series_search_requests")
        .select("id")
        .where("status", "in", [...ACTIVE])
        .orderBy("updated_at")
        .orderBy("id")
        .limit(10)
        .execute();
      let scheduled = 0;
      for (const candidate of requests) {
        ctx.signal.throwIfAborted();
        await deps.authorize();
        await transaction(ctx, async (trx) => {
          let request = await lock(trx, candidate.id);
          if (!request || !ACTIVE.includes(request.status as (typeof ACTIVE)[number])) return;
          if (request.status === "pending") {
            const sync = await engine.enqueueInTransaction(
              trx,
              "series.sync-episodes",
              {
                seriesId: request.series_identity_id,
                tmdbId: request.tmdb_id,
              },
              {
                idempotencyKey: `series-search-sync:${request.id}`,
                resourceRef: `series:${request.series_identity_id}`,
                correlationId: request.correlation_id,
                parentJobId: ctx.jobId,
                workload: "enrichment",
                maxAttempts: 5,
              }
            );
            await trx
              .updateTable("series_search_requests")
              .set({
                status: "syncing",
                sync_job_id: sync.id,
              })
              .where("id", "=", request.id)
              .execute();
            scheduled++;
            return;
          }
          if (request.status === "syncing" || request.status === "searching") {
            const jobId = request.status === "syncing" ? request.sync_job_id : request.job_id;
            const job = jobId
              ? await readSeriesSearchFollowup(trx, jobId, request.series_identity_id,
                request.status === "syncing" ? "series.sync-episodes" : "series.search")
              : undefined;
            if (job?.status === "queued" || job?.status === "running") return;
            if (!job || job.status !== "succeeded") {
              await trx
                .updateTable("series_search_requests")
                .set({
                  status: "failed",
                  error: !job
                    ? "Follow-up job is unavailable; review and retry"
                    : `Follow-up job ${job.status}; review and retry`,
                })
                .where("id", "=", request.id)
                .execute();
              return;
            }
            if (request.status === "syncing" && !hasSeriesSyncEvidence(job)) {
              await trx
                .updateTable("series_search_requests")
                .set({
                  status: "failed",
                  error: "Episode sync completion evidence is unavailable; review and retry",
                })
                .where("id", "=", request.id)
                .execute();
              return;
            }
            request = { ...request, status: "ready" };
          }
          if (request.status === "ready") {
            await schedule(trx, request, ctx.jobId);
            scheduled++;
          }
        });
      }
      return { inspected: requests.length, scheduled };
    },

    /** One scan page and up to fifty governed children; ledger + cursor + continuation commit together. */
    async dispatch(ctx: JobContext) {
      await deps.authorize();
      const { requestId } = ctx.payload as { requestId: string };
      return transaction(ctx, async (trx) => {
        const request = await lock(trx, requestId);
        if (!request || request.status !== "searching" || request.job_id !== ctx.jobId)
          return { skipped: "Search request is no longer owned by this job" };
        const page = await listSeriesSearchTargets(
          trx,
          request.series_identity_id,
          request.scan_cursor,
          50
        );
        if (!page.complete && page.nextCursor === request.scan_cursor)
          throw new Error("Series target scan did not advance");
        let registered = 0;
        // FE011: the episodes right after the watch position are searched first
        const watchOrder = page.targets.length
          ? await seriesWatchOrderPriorities(trx, request.series_identity_id)
          : new Map<string, number>();
        for (const target of page.targets) {
          ctx.signal.throwIfAborted();
          await deps.authorize(trx);
          const existing = await trx
            .selectFrom("series_search_targets")
            .select("job_id")
            .where("request_id", "=", request.id)
            .where("cursor_key", "=", target.cursorKey)
            .executeTakeFirst();
          if (existing) continue;
          const child = await engine.enqueueInTransaction(
            trx,
            "acquire.search",
            {
              resourceRef: target.resourceRef,
              seriesSearchRequestId: request.id,
              ...(target.representationSlot
                ? { representationSlot: target.representationSlot }
                : {}),
            },
            {
              idempotencyKey: `series-search-target:${request.id}:${target.cursorKey}`,
              resourceRef: target.resourceRef,
              priority: watchOrder.get(target.resourceRef.replace(/^episode:/, "")) ?? 0,
              parentJobId: ctx.jobId,
              correlationId: request.correlation_id,
            }
          );
          await trx
            .insertInto("series_search_targets")
            .values({
              request_id: request.id,
              cursor_key: target.cursorKey,
              resource_ref: target.resourceRef,
              representation_slot: target.representationSlot ?? null,
              job_id: child.id,
              created_at: nowIso(),
            })
            .execute();
          registered++;
        }
        const next = {
          ...request,
          scan_cursor: page.nextCursor,
          targets_registered: request.targets_registered + registered,
        };
        await trx
          .updateTable("series_search_requests")
          .set({
            scan_cursor: next.scan_cursor,
            targets_registered: next.targets_registered,
            status: page.complete ? "completed" : "ready",
            updated_at: nowIso(),
          })
          .where("id", "=", request.id)
          .execute();
        const continuationJobId = page.complete ? null : await schedule(trx, next, ctx.jobId);
        return {
          registered,
          totalRegistered: next.targets_registered,
          continuationJobId,
          fanoutComplete: page.complete,
          scanCursor: page.nextCursor,
        };
      });
    },
  };
}

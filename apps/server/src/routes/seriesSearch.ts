import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postSeriesByIdSearchRequestsBodySchema,
  requestSchema_28b5b12598,
  postSeriesByIdSearchRequestsByRequestIdRetryBodySchema,
  postSeriesByIdSearchRequestsByRequestIdRetryParamsSchema,
} from "@mediarr/contracts/requests/seriesSearch";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import type { FastifyInstance } from "fastify";
import { EffectDeniedError } from "../effects/broker.js";
import { authorizeAction, isRoleAuthorized } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import {
  hasSeriesSyncEvidence,
  parseSeriesSearchRequest,
  readSeriesSearchFollowup,
  registerSeriesSearchIntent,
  seriesSearchRequestColumns,
} from "../services/seriesSearch.js";

export function registerSeriesSearchRoutes(app: FastifyInstance, db: Db, runtime?: Runtime) {
  const params = requestSchema_28b5b12598;
  async function authorize(actorUserId: string, exec = db, lock = false) {
    if (!runtime)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.search_runtime_is_unavailable_55a02aa909"),
        503
      );
    let query = exec
      .selectFrom("users")
      .select(["role", "disabled_at"])
      .where("id", "=", actorUserId);
    if (lock && isPostgresDb(exec)) query = query.forShare();
    const verify = async () => {
      const user = await query.executeTakeFirst();
      if (!user || !isRoleAuthorized(user.role, "ACQUIRE_MUTATE") || user.disabled_at)
        throw new AppError(
          ErrorCode.FORBIDDEN,
          applicationMessage("apiMessage.operator_or_administrator_access_is_9e07c42db1"),
          403
        );
    };
    await verify();
    try {
      await runtime.seriesSearch.authorize(exec === db ? undefined : exec);
    } catch (error) {
      if (error instanceof EffectDeniedError)
        throw new AppError(ErrorCode.EFFECT_DENIED, error.reason, 503);
      throw error;
    }
    await verify();
  }
  async function recover(id: string, seriesId: string, correlationId: string) {
    try {
      await runtime!.engine.enqueue("series.search-recover", null, {
        idempotencyKey: `series-search-recover:${id}`,
        resourceRef: `series:${seriesId}`,
        correlationId,
      });
      return "queued" as const;
    } catch {
      return "pending_recovery" as const;
    }
  }
  app.get("/series/:id/search-requests", { schema: { params, tags: ["library"] } }, async (req) => {
    const { id } = req.params as { id: string };
    const rows = await db
      .selectFrom("series_search_requests")
      .select(seriesSearchRequestColumns(db))
      .where("series_identity_id", "=", id)
      .orderBy(
        sql<number>`case when status in ('pending','syncing','ready','searching') then 0 else 1 end`
      )
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(10)
      .execute();
    const requests = [];
    for (const raw of rows) {
      const row = parseSeriesSearchRequest(raw);
      const jobStatus = sql<string>`case when jobs.status in ('queued','running','succeeded','failed','cancelled')
        then jobs.status else 'unavailable' end`;
      const groups = await db
        .selectFrom("series_search_targets")
        .leftJoin("jobs", "jobs.id", "series_search_targets.job_id")
        .select([jobStatus.as("status"), (eb) => eb.fn.countAll<number>().as("count")])
        .where("series_search_targets.request_id", "=", row.id)
        .groupBy(jobStatus)
        .execute();
      requests.push({
        id: row.id,
        state: row.status,
        syncJobId: row.sync_job_id,
        jobId: row.job_id,
        registered: row.targets_registered,
        error: row.error,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
        counts: Object.fromEntries(
          groups.map((group) => [group.status ?? "unavailable", Number(group.count)])
        ),
      });
    }
    return { requests };
  });
  app.post(
    "/series/:id/search-requests",
    {
      schema: {
        params,
        body: postSeriesByIdSearchRequestsBodySchema,
        tags: ["library"],
      },
    },
    async (req) => {
      const actor = authorizeAction(req, "ACQUIRE_MUTATE");
      await authorize(actor.id);
      const { id } = req.params as { id: string };
      const { requestId } = req.body as { requestId: string };
      const request = await withRepresentationWrite(db, async (trx) => {
        await authorize(actor.id, trx, true);
        if (
          !(await trx
            .selectFrom("series")
            .select("identity_id")
            .where("identity_id", "=", id)
            .executeTakeFirst())
        )
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.series_not_found_cce9123366"),
            404
          );
        const aliasBytes = isPostgresDb(trx)
          ? sql<number>`octet_length(value)`
          : sql<number>`length(cast(value as blob))`;
        const aliases = await trx
          .selectFrom("external_aliases")
          .select(
            sql<
              string | null
            >`case when ${aliasBytes} between 1 and 64 then value else null end`.as("value")
          )
          .where("identity_id", "=", id)
          .where("provider", "=", "tmdb")
          .where("namespace", "=", "series")
          .limit(2)
          .execute();
        if (aliases.length > 1 || (aliases.length === 1 && aliases[0]!.value === null))
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.review_the_series_provider_identity_4edb3f3bea"),
            409
          );
        const registered = await registerSeriesSearchIntent(trx, {
          id: requestId,
          seriesIdentityId: id,
          tmdbId: aliases[0]?.value ?? null,
          correlationId: req.id,
        });
        await authorize(actor.id, trx, true);
        return registered;
      });
      return {
        status: "scheduled",
        requestId: request.id,
        state: request.status,
        admissionStatus: await recover(request.id, id, req.id),
      };
    }
  );
  app.post(
    "/series/:id/search-requests/:requestId/retry",
    {
      schema: {
        params: params.extend({
          requestId: postSeriesByIdSearchRequestsByRequestIdRetryParamsSchema,
        }),
        body: postSeriesByIdSearchRequestsByRequestIdRetryBodySchema,
        tags: ["library"],
      },
    },
    async (req) => {
      const actor = authorizeAction(req, "ACQUIRE_MUTATE");
      await authorize(actor.id);
      const { id, requestId } = req.params as { id: string; requestId: string };
      const { expectedUpdatedAt } = req.body as { expectedUpdatedAt: string };
      await withRepresentationWrite(db, async (trx) => {
        await authorize(actor.id, trx, true);
        const raw = await trx
          .selectFrom("series_search_requests")
          .select(seriesSearchRequestColumns(trx))
          .where("id", "=", requestId)
          .where("series_identity_id", "=", id)
          .executeTakeFirst();
        if (!raw)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.search_request_not_found_2e257ed7f8"),
            404
          );
        const request = parseSeriesSearchRequest(raw);
        if (request.status !== "failed" || request.updated_at !== expectedUpdatedAt)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.refresh_the_current_search_status_0729ad19a7"),
            409
          );
        const active = await trx
          .selectFrom("series_search_requests")
          .select("id")
          .where("series_identity_id", "=", id)
          .where("status", "in", ["pending", "syncing", "ready", "searching"])
          .executeTakeFirst();
        if (active)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.a_series_search_is_already_d5689988a0"),
            409
          );
        const sync = request.sync_job_id
          ? await readSeriesSearchFollowup(trx, request.sync_job_id, id, "series.sync-episodes")
          : null;
        const state = request.tmdb_id && !hasSeriesSyncEvidence(sync) ? "pending" : "ready";
        const updated = await trx
          .updateTable("series_search_requests")
          .set({
            status: state,
            job_id: null,
            sync_job_id: state === "pending" ? null : request.sync_job_id,
            error: null,
            updated_at: nowIso(),
          })
          .where("id", "=", requestId)
          .where("status", "=", "failed")
          .where("updated_at", "=", expectedUpdatedAt)
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows) !== 1)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.search_request_changed_refresh_before_64a2d66370"),
            409
          );
        await authorize(actor.id, trx, true);
      });
      return {
        status: "scheduled",
        requestId,
        admissionStatus: await recover(requestId, id, req.id),
      };
    }
  );
}

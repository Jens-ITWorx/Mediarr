import {
  activityDetailResponseSchema,
  activityListQuerySchema,
  activityListResponseSchema,
  AppError,
  ErrorCode,
  pipelineStationsResponseSchema,
  type ActivityListQuery,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { getActivityByIdParamsSchema } from "@mediarr/contracts/requests/activity";
import type { Db } from "@mediarr/database";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { ActivityProjection } from "../services/activity-projection.js";
import { privacyScope } from "../services/adultScope.js";
import { readPipelineStations } from "../services/pipelineStations.js";
import type { Runtime } from "../services/runtime.js";

export function registerActivityRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const projection = new ActivityProjection(db, runtime);
  // SN098: usernames behind an activity are shown to administrators only
  const scopeOf = async (req: FastifyRequest) => ({
    ...(await privacyScope(req, db)),
    actors: req.sessionUser?.role === "admin",
  });
  const listRoute = (bucket: "ACTIVE" | "HISTORY" | "ATTENTION") => async (req: FastifyRequest) =>
    projection.list(bucket, req.query as ActivityListQuery, await scopeOf(req));

  app.get(
    "/activity/active",
    {
      schema: {
        querystring: activityListQuerySchema,
        response: { 200: activityListResponseSchema },
        tags: ["activity"],
      },
    },
    listRoute("ACTIVE")
  );

  app.get(
    "/activity/history",
    {
      schema: {
        querystring: activityListQuerySchema,
        response: { 200: activityListResponseSchema },
        tags: ["activity"],
      },
    },
    listRoute("HISTORY")
  );

  app.get(
    "/activity/attention",
    {
      schema: {
        querystring: activityListQuerySchema,
        response: { 200: activityListResponseSchema },
        tags: ["activity"],
      },
    },
    listRoute("ATTENTION")
  );

  /**
   * OP012 / OP014: how many items each tab holds under the current filters (bounded; `more` means
   * "more than count"), plus the blocklist total. Read-only and privacy-scoped like the lists.
   */
  app.get(
    "/activity/counts",
    { schema: { querystring: activityListQuerySchema, tags: ["activity"] } },
    async (req) => {
      const query = req.query as ActivityListQuery;
      const scope = await privacyScope(req, db);
      const [active, attention, history] = await Promise.all([
        projection.count("ACTIVE", query, scope),
        projection.count("ATTENTION", query, scope),
        projection.count("HISTORY", query, scope),
      ]);
      return { active, attention, history };
    }
  );

  /** The five stations of the chain, each with the count its own page lists. Read-only. */
  app.get(
    "/activity/stations",
    { schema: { response: { 200: pipelineStationsResponseSchema }, tags: ["activity"] } },
    async (req) => readPipelineStations(db, await privacyScope(req, db))
  );

  /** Acknowledge a finished failure so it leaves Attention (History keeps it). Admin only. */
  app.post(
    "/activity/:id/dismiss",
    { schema: { params: getActivityByIdParamsSchema, tags: ["activity"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const mutation = await runtime.mutationGuard.authorize("activity.dismiss", "mutate");
      if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 503);
      const result = await projection.dismiss(
        (req.params as { id: string }).id,
        await privacyScope(req, db),
        actor.id
      );
      if (result === "not_found")
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.activity_item_not_found_c165fa803f"),
          404
        );
      if (result === "not_dismissable")
        throw new AppError(
          ErrorCode.CONFLICT,
          "Only a finished failure in Attention can be dismissed; this item still needs an action.",
          409
        );
      return { ok: true as const };
    }
  );

  app.get(
    "/activity/:id",
    {
      schema: {
        params: getActivityByIdParamsSchema,
        response: { 200: activityDetailResponseSchema },
        tags: ["activity"],
      },
    },
    async (req) => {
      const detail = await projection.detail(
        (req.params as { id: string }).id,
        await scopeOf(req)
      );
      if (!detail)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.activity_item_not_found_c165fa803f"),
          404
        );
      return { activity: detail };
    }
  );
}

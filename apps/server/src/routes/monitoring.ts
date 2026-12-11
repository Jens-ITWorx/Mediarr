import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postMonitorSourcesBodySchema,
  postMonitorSourcesByIdPauseBodySchema,
  postMonitorItemsByItemIdDecisionParamsSchema,
  postMonitorSourcesBodySchema_cd94,
  getMonitorSourcesByIdItemsQuerySchema,
  postMonitorSourcesByIdBackfillBodySchema,
  postMonitorSourcesBodySchema_cd5a,
  postMonitorSourcesBodySchema_a45b,
  getMonitorSourcesQuerySchema,
  postMonitorSourcesByIdPauseParamsSchema,
  postMonitorSourcesBodySchema_b9c9,
  postMonitorItemsByItemIdDecisionBodySchema,
  postMonitorSourcesBodySchema_d8f6,
} from "@mediarr/contracts/requests/monitoring";
import type { Db, MonitoringMode } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { adultNotFound, hideAdultRef, isAdultRef, privacyScope } from "../services/adultScope.js";
import type { Runtime } from "../services/runtime.js";

/**
 * MonitorableSource API (M26): create/list/pause recurring sources, request backfill (separate
 * from future monitoring), and work the discovered-items review queue. Domain-agnostic — the
 * same surface serves podcasts, YouTube channels, artist feeds, comic schedules, lists.
 */
const MODES = [
  "discover_only",
  "review",
  "future_only",
  "auto_future",
  "future_filtered",
  "paused",
] as const;

export function registerMonitoringRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  // Adult sources (kind `adult-*`) exist only inside the adult privacy scope (ADULT_DOMAIN_PLAN).
  const assertSourceVisible = async (req: FastifyRequest, sourceId: string): Promise<void> => {
    const source = await db
      .selectFrom("monitorable_sources")
      .select(["kind", "identity_ref"])
      .where("id", "=", sourceId)
      .executeTakeFirst();
    if (
      source &&
      (isAdultRef(source.kind) || isAdultRef(source.identity_ref)) &&
      !(await privacyScope(req, db)).adult
    )
      throw adultNotFound();
  };

  app.get(
    "/monitor/sources",
    { schema: { querystring: getMonitorSourcesQuerySchema, tags: ["monitoring"] } },
    async (req) => {
      const { kind } = req.query as { kind?: string };
      let q = db.selectFrom("monitorable_sources").selectAll();
      if (!(await privacyScope(req, db)).adult)
        q = q
          .where(hideAdultRef("monitorable_sources.kind"))
          .where(hideAdultRef("monitorable_sources.identity_ref"));
      if (kind) q = q.where("kind", "=", kind);
      const rows = await q.orderBy("label").execute();
      return {
        sources: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          provider: r.provider,
          label: r.label,
          locator: r.locator,
          mode: r.mode,
          paused: r.paused === 1,
          filter: JSON.parse(r.filter) as unknown,
          lastCheckAt: r.last_check_at,
          lastSuccessAt: r.last_success_at,
          lastChangeAt: r.last_change_at,
          nextCheckAt: r.next_check_at,
          lastError: r.last_error,
        })),
      };
    }
  );

  app.post(
    "/monitor/sources",
    {
      schema: {
        body: z.object({
          kind: postMonitorSourcesBodySchema,
          provider: postMonitorSourcesBodySchema,
          locator: postMonitorSourcesBodySchema,
          label: postMonitorSourcesBodySchema_a45b,
          mode: z.enum(MODES),
          identityRef: postMonitorSourcesBodySchema_b9c9,
          filter: postMonitorSourcesBodySchema_d8f6,
          pollIntervalSeconds: postMonitorSourcesBodySchema_cd5a,
          startAtNow: postMonitorSourcesBodySchema_cd94,
        }),
        tags: ["monitoring"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        kind: string;
        provider: string;
        locator: string;
        label: string;
        mode: MonitoringMode;
        identityRef?: string | null;
        filter?: Record<string, unknown>;
        pollIntervalSeconds?: number;
        startAtNow?: boolean;
      };
      if (
        (isAdultRef(body.kind) || isAdultRef(body.identityRef)) &&
        !(await privacyScope(req, db)).adult
      )
        throw adultNotFound();
      const id = await runtime.monitor.createSource({
        kind: body.kind,
        provider: body.provider,
        locator: body.locator,
        label: body.label,
        mode: body.mode,
        identityRef: body.identityRef ?? null,
        ...(body.filter ? { filter: body.filter } : {}),
        ...(body.pollIntervalSeconds ? { pollIntervalSeconds: body.pollIntervalSeconds } : {}),
        ...(body.startAtNow ? { startAtNow: body.startAtNow } : {}),
      });
      reply.code(201);
      return { id };
    }
  );

  app.post(
    "/monitor/sources/:id/pause",
    {
      schema: {
        params: postMonitorSourcesByIdPauseParamsSchema,
        body: postMonitorSourcesByIdPauseBodySchema,
        tags: ["monitoring"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await assertSourceVisible(req, id);
      await runtime.monitor.setPaused(id, (req.body as { paused: boolean }).paused);
      return { ok: true as const };
    }
  );

  /** Request a backfill (history walk) — SEPARATE from future monitoring. */
  app.post(
    "/monitor/sources/:id/backfill",
    {
      schema: {
        params: postMonitorSourcesByIdPauseParamsSchema,
        body: postMonitorSourcesByIdBackfillBodySchema,
        tags: ["monitoring"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await assertSourceVisible(req, id);
      await runtime.monitor.requestBackfill(id, req.body as never);
      return { ok: true as const };
    }
  );

  /** Manually run one tick (operator action / testing). */
  app.post("/monitor/tick", { schema: { tags: ["monitoring"] } }, async (req) => {
    requireAdmin(req);
    const report = await runtime.monitor.tick();
    if (report.sourceId) {
      try {
        await assertSourceVisible(req, report.sourceId);
      } catch {
        return { ...report, sourceId: null, reason: "processed one due source" };
      }
    }
    return report;
  });

  // -- review queue ----------------------------------------------------------

  app.get(
    "/monitor/sources/:id/items",
    {
      schema: {
        params: postMonitorSourcesByIdPauseParamsSchema,
        querystring: getMonitorSourcesByIdItemsQuerySchema,
        tags: ["monitoring"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const { state, limit } = req.query as { state?: string; limit: number };
      await assertSourceVisible(req, id);
      let q = db.selectFrom("discovered_items").selectAll().where("source_id", "=", id);
      if (state) q = q.where("state", "=", state as "review");
      const rows = await q.orderBy("discovered_at", "desc").limit(limit).execute();
      return {
        items: rows.map((r) => ({
          id: r.id,
          externalId: r.external_id,
          title: r.title,
          publishedAt: r.published_at,
          state: r.state,
          reason: r.reason,
          metadata: JSON.parse(r.metadata) as unknown,
        })),
      };
    }
  );

  /** Accept or ignore a discovered item from the review queue. */
  app.post(
    "/monitor/items/:itemId/decision",
    {
      schema: {
        params: postMonitorItemsByItemIdDecisionParamsSchema,
        body: postMonitorItemsByItemIdDecisionBodySchema,
        tags: ["monitoring"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { itemId } = req.params as { itemId: string };
      const { decision } = req.body as { decision: "accept" | "ignore" };
      const item = await db
        .selectFrom("discovered_items")
        .selectAll()
        .where("id", "=", itemId)
        .executeTakeFirst();
      if (!item)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.item_not_found_0983338d0c"),
          404
        );
      await assertSourceVisible(req, item.source_id);
      if (decision === "ignore") {
        await db
          .updateTable("discovered_items")
          .set({ state: "ignored", updated_at: nowIso() })
          .where("id", "=", itemId)
          .execute();
        return { ok: true as const, state: "ignored" };
      }
      // R10.3: accepting a reviewed item RUNS the acquisition exactly once (not a mere relabel).
      const result = await runtime.monitor.acceptItem(itemId);
      return { ok: true as const, ...result };
    }
  );
}

import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_050e868f8c,
  requestSchema_05cd5a9eb8,
  requestSchema_28b5b12598,
  requestSchema_4a3b3e6598,
  requestSchema_522cdbcd94,
  requestSchema_752b1fdfca,
  requestSchema_84ad770a7e,
  requestSchema_8d68ff2ecb,
  getNotificationsDeliveriesQuerySchema,
  requestSchema_a45e49a45b,
  requestSchema_bc39bbe4a2,
  requestSchema_c1a60a6962,
  requestSchema_dae85d9631,
  putNotificationsRulesByIdParamsSchema,
  requestSchema_fa44db339b,
} from "@mediarr/contracts/requests/notificationRules";
import { nowIso, type Db } from "@mediarr/database";
import { sanitizeForEgress } from "@mediarr/networking";
import { composeDigest, EVENT_CLASSES, renderDigest } from "@mediarr/notifications";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import { hideAdultRef, hidePrivateIncident, privacyScope } from "../services/adultScope.js";
import { NOTIFICATION_VIEW_ACTION, visibleIncidents } from "../services/notificationVisibility.js";
import type { Runtime } from "../services/runtime.js";

const EVENT_CLASS_VALUES = Object.keys(EVENT_CLASSES) as [string, ...string[]];
const SEVERITIES = ["info", "warning", "critical"] as const;
// ST082: an optional weekday list (ISO, 1 = Monday) after "@"
const QUIET_HOURS = /^\d{2}:\d{2}-\d{2}:\d{2}(?:@[1-7](?:,[1-7]){0,6})?$/;

const ruleBody = z.object({
  targetId: requestSchema_05cd5a9eb8,
  name: requestSchema_a45e49a45b,
  enabled: requestSchema_bc39bbe4a2,
  priority: requestSchema_4a3b3e6598,
  eventClasses: z.array(z.enum(EVENT_CLASS_VALUES)).default([]),
  minSeverity: z.enum(SEVERITIES).default("info"),
  domains: requestSchema_c1a60a6962,
  quietHours: z.string().regex(QUIET_HOURS).nullable().optional(),
  quietHoursBypassCritical: requestSchema_bc39bbe4a2,
  groupWindowSeconds: requestSchema_752b1fdfca,
  digest: requestSchema_dae85d9631,
  /** FE067: new-episode news only for series watched in the last three months */
  watchedSeriesOnly: z.boolean().default(false),
});

const rulePatch = z.object({
  name: requestSchema_fa44db339b,
  enabled: requestSchema_522cdbcd94,
  priority: requestSchema_050e868f8c,
  eventClasses: z.array(z.enum(EVENT_CLASS_VALUES)).optional(),
  minSeverity: z.enum(SEVERITIES).optional(),
  domains: requestSchema_84ad770a7e,
  quietHours: z.string().regex(QUIET_HOURS).nullable().optional(),
  quietHoursBypassCritical: requestSchema_522cdbcd94,
  groupWindowSeconds: requestSchema_8d68ff2ecb,
  digest: requestSchema_522cdbcd94,
  watchedSeriesOnly: z.boolean().optional(),
});

/** SN089: mute a title for good (`days` null) or for 1–365 days. */
const muteBody = z.object({
  incidentId: z.string().uuid(),
  days: z.number().int().min(1).max(365).nullable(),
});

/** SN089: the end of a mute; null = until the operator lifts it. */
export function muteUntil(days: number | null, now: Date): string | null {
  return days === null ? null : new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

/** SN090: incidents considered by one digest preview (bounded). */
const DIGEST_PREVIEW_MAX_INCIDENTS = 200;

type DeliveryEvidence = {
  status: string;
  attempt: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError: string | null;
};

function linkedIncidentIds(payload: string): string[] {
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const ids: string[] = [];
    if (typeof parsed.incidentId === "string") ids.push(parsed.incidentId);
    if (Array.isArray(parsed.digestIncidentIds)) {
      ids.push(...parsed.digestIncidentIds.filter((id): id is string => typeof id === "string"));
    }
    return ids;
  } catch {
    return [];
  }
}

export function registerNotificationRuleRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  app.get("/notifications/event-classes", { schema: { tags: ["notifications"] } }, async (req) => {
    requireAdmin(req);
    return {
      classes: Object.values(EVENT_CLASSES).map((d) => ({ id: d.class, ...d })),
      severities: SEVERITIES,
      note: "Internal job transitions are normalized into these classes; anything without a mapping is deliberately dropped rather than forwarded.",
    };
  });

  app.get("/notifications/rules", { schema: { tags: ["notifications"] } }, async (req) => {
    requireAdmin(req);
    const rows = await db
      .selectFrom("notification_rules")
      .selectAll()
      .orderBy("priority")
      .orderBy("id")
      .execute();
    return {
      rules: rows.map((r) => ({
        id: r.id,
        targetId: r.target_id,
        name: r.name,
        enabled: Number(r.enabled) === 1,
        priority: Number(r.priority),
        eventClasses: JSON.parse(r.event_classes) as string[],
        minSeverity: r.min_severity,
        domains: JSON.parse(r.domains) as string[],
        quietHours: r.quiet_hours,
        quietHoursBypassCritical: Number(r.quiet_hours_bypass_critical) === 1,
        groupWindowSeconds: Number(r.group_window_seconds),
        digest: Number(r.digest) === 1,
        watchedSeriesOnly: Number(r.watched_series_only) === 1,
      })),
    };
  });

  app.post(
    "/notifications/rules",
    { schema: { body: ruleBody, tags: ["notifications"] } },
    async (req, reply) => {
      requireAdmin(req);
      const b = req.body as z.infer<typeof ruleBody>;
      const target = await db
        .selectFrom("notification_targets")
        .select(["id"])
        .where("id", "=", b.targetId)
        .executeTakeFirst();
      if (!target)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.target_not_found_9d20a4eded"),
          404
        );
      const id = randomUUID();
      await db
        .insertInto("notification_rules")
        .values({
          id,
          target_id: b.targetId,
          name: b.name,
          enabled: b.enabled ? 1 : 0,
          priority: b.priority,
          event_classes: JSON.stringify(b.eventClasses),
          min_severity: b.minSeverity,
          domains: JSON.stringify(b.domains),
          user_id: null,
          quiet_hours: b.quietHours ?? null,
          quiet_hours_bypass_critical: b.quietHoursBypassCritical ? 1 : 0,
          group_window_seconds: b.groupWindowSeconds,
          digest: b.digest ? 1 : 0,
          watched_series_only: b.watchedSeriesOnly ? 1 : 0,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      reply.code(201);
      return { id };
    }
  );

  app.put(
    "/notifications/rules/:id",
    {
      schema: {
        params: putNotificationsRulesByIdParamsSchema,
        body: rulePatch,
        tags: ["notifications"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const b = req.body as z.infer<typeof rulePatch>;
      const patch: Record<string, unknown> = { updated_at: nowIso() };
      if (b.name !== undefined) patch.name = b.name;
      if (b.enabled !== undefined) patch.enabled = b.enabled ? 1 : 0;
      if (b.priority !== undefined) patch.priority = b.priority;
      if (b.eventClasses !== undefined) patch.event_classes = JSON.stringify(b.eventClasses);
      if (b.minSeverity !== undefined) patch.min_severity = b.minSeverity;
      if (b.domains !== undefined) patch.domains = JSON.stringify(b.domains);
      if (b.quietHours !== undefined) patch.quiet_hours = b.quietHours;
      if (b.quietHoursBypassCritical !== undefined) {
        patch.quiet_hours_bypass_critical = b.quietHoursBypassCritical ? 1 : 0;
      }
      if (b.groupWindowSeconds !== undefined) patch.group_window_seconds = b.groupWindowSeconds;
      if (b.digest !== undefined) patch.digest = b.digest ? 1 : 0;
      if (b.watchedSeriesOnly !== undefined) patch.watched_series_only = b.watchedSeriesOnly ? 1 : 0;
      const result = await db
        .updateTable("notification_rules")
        .set(patch)
        .where("id", "=", id)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) === 0) {
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.rule_not_found_3835d897cf"),
          404
        );
      }
      return { id, updated: true };
    }
  );

  app.delete(
    "/notifications/rules/:id",
    { schema: { params: putNotificationsRulesByIdParamsSchema, tags: ["notifications"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await db.deleteFrom("notification_rules").where("id", "=", id).execute();
      return { id, deleted: true };
    }
  );

  /** Recent incidents plus durable Outbox retry/dead-letter evidence. */
  app.get("/notifications/incidents", { schema: { tags: ["notifications"] } }, async (req) => {
    authorizeAction(req, NOTIFICATION_VIEW_ACTION);
    // privacy-scoped (adult) incidents are listed only inside the adult privacy scope
    const scope = await privacyScope(req, db);
    const [rows, outboxRows] = await Promise.all([
      visibleIncidents(db.selectFrom("notification_incidents").selectAll(), scope)
        .orderBy("last_seen_at", "desc")
        .limit(100)
        .execute(),
      db
        .selectFrom("outbox")
        .select(["payload", "status", "attempt", "max_attempts", "next_attempt_at", "last_error"])
        .where("kind", "=", "notification")
        .orderBy("created_at", "desc")
        .limit(500)
        .execute(),
    ]);
    const deliveryByIncident = new Map<string, DeliveryEvidence>();
    for (const row of outboxRows) {
      const evidence: DeliveryEvidence = {
        status: row.status,
        attempt: Number(row.attempt),
        maxAttempts: Number(row.max_attempts),
        nextAttemptAt: row.next_attempt_at,
        lastError: sanitizeForEgress(row.last_error).value,
      };
      for (const id of linkedIncidentIds(row.payload)) {
        if (!deliveryByIncident.has(id)) deliveryByIncident.set(id, evidence);
      }
    }
    return {
      incidents: rows.map((r) => {
        const delivery = deliveryByIncident.get(r.id);
        const derivedStatus = r.delivered_at
          ? "delivered"
          : (delivery?.status ??
            (Number(r.digest_pending) === 1
              ? "digest_pending"
              : r.deferred_until
                ? "deferred"
                : "not_queued"));
        return {
          id: r.id,
          eventClass: r.event_class,
          severity: r.severity,
          title: r.title,
          domain: r.domain,
          resourceRef: r.resource_ref,
          occurrences: Number(r.occurrences),
          firstSeenAt: r.first_seen_at,
          lastSeenAt: r.last_seen_at,
          delivered: derivedStatus === "delivered",
          deliveryStatus: derivedStatus,
          deliveryAttempt: delivery?.attempt ?? 0,
          deliveryMaxAttempts: delivery?.maxAttempts ?? null,
          nextRetryAt:
            delivery && delivery.status === "pending" && delivery.attempt > 0
              ? delivery.nextAttemptAt
              : null,
          lastDeliveryError: delivery?.lastError ?? null,
          digestPending: Number(r.digest_pending) === 1,
          deferredUntil: r.deferred_until,
          correlationId: r.correlation_id,
        };
      }),
    };
  });

  /** Outbound delivery history (notifications, webhooks, media-server refreshes) with the DLQ. */
  app.get(
    "/notifications/deliveries",
    {
      schema: {
        querystring: getNotificationsDeliveriesQuerySchema,
        tags: ["notifications"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const query = req.query as {
        status?: "pending" | "delivering" | "delivered" | "dead";
        kind?: string;
        limit?: number;
      };
      return { deliveries: await runtime.outbox.list(query) };
    }
  );

  // Retry (dead only, same row) and resend (delivered or dead, as a new delivery). Both are
  // database mutations gated by the runtime mode; the delivery itself is re-authorized at dispatch.
  for (const action of ["retry", "resend"] as const) {
    app.post(
      `/notifications/deliveries/:id/${action}`,
      { schema: { params: requestSchema_28b5b12598, tags: ["notifications"] } },
      async (req) => {
        requireAdmin(req);
        const { id } = req.params as { id: string };
        return db.transaction().execute(async (trx) => {
          if (!(await runtime.authorizeDatabaseMutation(trx, `notifications.delivery.${action}`)))
            throw new AppError(
              ErrorCode.EFFECT_DENIED,
              applicationMessage("apiMessage.delivery_changes_are_disabled_in_bfb32219fa"),
              503
            );
          if (action === "retry") {
            const outcome = await runtime.outbox.retryDead(id, trx);
            if (outcome === "superseded")
              throw new AppError(
                ErrorCode.CONFLICT,
                applicationMessage("apiMessage.a_newer_delivery_of_the_0913e6dbe9"),
                409
              );
            if (outcome !== "retried")
              throw new AppError(
                ErrorCode.CONFLICT,
                applicationMessage("apiMessage.only_a_dead_lettered_delivery_53634d9a4e"),
                409
              );
            return { id, retried: true };
          }
          const newId = await runtime.outbox.resend(id, trx);
          if (!newId)
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.only_a_delivered_or_dead_b58691dc8e"),
              409
            );
          return { id: newId, resentFrom: id };
        });
      }
    );
  }

  /**
   * SN090: what this rule's digest would have looked like over the last 24 hours, composed with the
   * real digest builder from the real incidents the rule routed. Read-only and privacy-scoped.
   */
  app.get(
    "/notifications/rules/:id/digest-preview",
    { schema: { params: putNotificationsRulesByIdParamsSchema, tags: ["notifications"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const rule = await db
        .selectFrom("notification_rules")
        .select(["id", "target_id", "digest"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!rule)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.rule_not_found_3835d897cf"), 404);
      const scope = await privacyScope(req, db);
      const now = new Date();
      const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
      const rows = await visibleIncidents(db.selectFrom("notification_incidents").selectAll(), scope)
        .where("rule_id", "=", id)
        .where("last_seen_at", ">=", since)
        .orderBy("last_seen_at", "desc")
        .limit(DIGEST_PREVIEW_MAX_INCIDENTS)
        .execute();
      const digest = composeDigest(rule.target_id, rows, { now });
      return {
        ruleId: id,
        digestEnabled: Number(rule.digest) === 1,
        windowStart: since,
        windowEnd: now.toISOString(),
        truncated: rows.length >= DIGEST_PREVIEW_MAX_INCIDENTS,
        preview: digest
          ? {
              ...renderDigest(digest),
              totalIncidents: digest.totalIncidents,
              totalOccurrences: digest.totalOccurrences,
              lines: digest.lines,
              overflow: digest.overflow,
            }
          : null,
      };
    }
  );

  /** SN089: the titles muted from a notification (active ones only), privacy-scoped. */
  app.get("/notifications/mutes", { schema: { tags: ["notifications"] } }, async (req) => {
    requireAdmin(req);
    const scope = await privacyScope(req, db);
    let query = db
      .selectFrom("notification_title_mutes")
      .selectAll()
      .where((eb) => eb.or([eb("muted_until", "is", null), eb("muted_until", ">", nowIso())]));
    if (!scope.adult)
      query = query
        .where(hidePrivateIncident("notification_title_mutes.privacy_scope"))
        .where(hideAdultRef("notification_title_mutes.resource_ref"));
    const rows = await query.orderBy("created_at", "desc").limit(200).execute();
    return {
      mutes: rows.map((row) => ({
        id: row.id,
        resourceRef: row.resource_ref,
        title: row.title,
        mutedUntil: row.muted_until,
        createdAt: row.created_at,
      })),
    };
  });

  /** SN089: mute the title of one visible incident, for good or for a number of days. */
  app.post(
    "/notifications/mutes",
    { schema: { body: muteBody, tags: ["notifications"] } },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as z.infer<typeof muteBody>;
      const scope = await privacyScope(req, db);
      return db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "notifications.mute.create")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.settings_changes_are_disabled_in_3eefe19a34"),
            503
          );
        const incident = await visibleIncidents(
          trx.selectFrom("notification_incidents").selectAll().where("id", "=", body.incidentId),
          scope
        ).executeTakeFirst();
        if (!incident?.resource_ref)
          throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
        const mutedUntil = muteUntil(body.days, new Date());
        const existing = await trx
          .selectFrom("notification_title_mutes")
          .select("id")
          .where("resource_ref", "=", incident.resource_ref)
          .executeTakeFirst();
        const id = existing?.id ?? randomUUID();
        if (existing)
          await trx
            .updateTable("notification_title_mutes")
            .set({ muted_until: mutedUntil, title: incident.title, privacy_scope: incident.privacy_scope })
            .where("id", "=", id)
            .execute();
        else
          await trx
            .insertInto("notification_title_mutes")
            .values({
              id,
              resource_ref: incident.resource_ref,
              title: incident.title,
              muted_until: mutedUntil,
              privacy_scope: incident.privacy_scope,
              created_at: nowIso(),
            })
            .execute();
        reply.code(existing ? 200 : 201);
        return { id, resourceRef: incident.resource_ref, mutedUntil };
      });
    }
  );

  /** SN089: lift a title mute. */
  app.delete(
    "/notifications/mutes/:id",
    { schema: { params: requestSchema_28b5b12598, tags: ["notifications"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const scope = await privacyScope(req, db);
      return db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "notifications.mute.delete")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.settings_changes_are_disabled_in_3eefe19a34"),
            503
          );
        let lookup = trx.selectFrom("notification_title_mutes").select("id").where("id", "=", id);
        if (!scope.adult)
          lookup = lookup
            .where(hidePrivateIncident("notification_title_mutes.privacy_scope"))
            .where(hideAdultRef("notification_title_mutes.resource_ref"));
        if (!(await lookup.executeTakeFirst()))
          throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
        await trx.deleteFrom("notification_title_mutes").where("id", "=", id).execute();
        return { id, deleted: true };
      });
    }
  );

  app.post("/notifications/sweep", { schema: { tags: ["notifications"] } }, async (req, reply) => {
    requireAdmin(req);
    const jobId = await runtime.engine.enqueue("notifications.sweep", {});
    reply.code(202);
    return { queued: true, jobId };
  });
}

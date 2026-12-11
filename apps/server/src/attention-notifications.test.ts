import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { Outbox } from "@mediarr/jobs";
import { DigestBuilder, NotificationRouter } from "@mediarr/notifications";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let targetId: string;
let routedIncidentId: string;
let routedOutboxId: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-attention-notify-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    masterKey: "attention-notify-master-key-32-ch!",
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();

  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  const created = await app.inject({
    method: "POST",
    url: "/api/v1/notifications/targets",
    headers: { cookie },
    payload: {
      kind: "webhook",
      name: "Attention test target",
      settings: { url: "https://hooks.example.test/services/attention-test" },
      events: ["*"],
    },
  });
  expect(created.statusCode).toBe(201);
  targetId = created.json<{ id: string }>().id;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Attention notification delivery", () => {
  it("routes a non-notification Attention incident into ATTENTION_REQUIRED and creates the sweep schedule", async () => {
    const attentionId = await runtime.attention.raise({
      fingerprint: "attention-notify:disk-warning",
      kind: "storage-warning",
      explanation: { what: "w", why: "y", impact: "i", dataSafety: "d", attempted: "a", recommended: "r" },
      severity: "warning",
      title: "Storage root needs attention",
      detail: "The library root is nearly full.",
      source: "storage",
      actions: ["open-storage"],
    });

    const attention = await dbCtx.handle.db
      .selectFrom("attention_incidents")
      .select(["id", "occurrences"])
      .where("id", "=", attentionId)
      .executeTakeFirstOrThrow();
    expect(attention.occurrences).toBe(1);

    const event = await dbCtx.handle.db
      .selectFrom("events")
      .select(["type", "resource_ref"])
      .where("resource_ref", "=", `attention:${attentionId}`)
      .executeTakeFirstOrThrow();
    expect(event.type).toBe("attention.raised");

    const incident = await dbCtx.handle.db
      .selectFrom("notification_incidents")
      .selectAll()
      .where("event_class", "=", "ATTENTION_REQUIRED")
      .where("resource_ref", "=", `attention:${attentionId}`)
      .executeTakeFirstOrThrow();
    routedIncidentId = incident.id;
    expect(incident.target_id).toBe(targetId);
    expect(incident.delivered_at).toBeNull();
    expect(Number(incident.occurrences)).toBe(1);

    const outbox = await dbCtx.handle.db
      .selectFrom("outbox")
      .selectAll()
      .where("kind", "=", "notification")
      .where("dedupe_key", "=", `incident:${incident.id}`)
      .executeTakeFirstOrThrow();
    routedOutboxId = outbox.id;
    expect(outbox.status).toBe("pending");
    expect((JSON.parse(outbox.payload) as { incidentId?: string }).incidentId).toBe(incident.id);

    const schedule = await dbCtx.handle.db
      .selectFrom("job_schedules")
      .select(["job_type", "schedule", "enabled"])
      .where("name", "=", "notifications-sweep")
      .executeTakeFirstOrThrow();
    expect(schedule.job_type).toBe("notifications.sweep");
    expect(Number(schedule.enabled)).toBe(1);
    expect(JSON.parse(schedule.schedule)).toEqual({ kind: "interval", everyMs: 60_000 });
  });

  it("preserves Attention and notification grouping on repeated occurrences without duplicate pending delivery", async () => {
    const attentionId = await runtime.attention.raise({
      fingerprint: "attention-notify:disk-warning",
      kind: "storage-warning",
      explanation: { what: "w", why: "y", impact: "i", dataSafety: "d", attempted: "a", recommended: "r" },
      severity: "warning",
      title: "Storage root needs attention",
      detail: "The library root is still nearly full.",
      source: "storage",
      actions: ["open-storage"],
    });

    const attention = await dbCtx.handle.db
      .selectFrom("attention_incidents")
      .select(["occurrences"])
      .where("id", "=", attentionId)
      .executeTakeFirstOrThrow();
    expect(attention.occurrences).toBe(2);

    const incident = await dbCtx.handle.db
      .selectFrom("notification_incidents")
      .select(["id", "occurrences", "delivered_at"])
      .where("id", "=", routedIncidentId)
      .executeTakeFirstOrThrow();
    expect(Number(incident.occurrences)).toBe(2);
    expect(incident.delivered_at).toBeNull();

    const outboxRows = await dbCtx.handle.db
      .selectFrom("outbox")
      .select(["id"])
      .where("kind", "=", "notification")
      .where("dedupe_key", "=", `incident:${routedIncidentId}`)
      .where("status", "=", "pending")
      .execute();
    expect(outboxRows).toHaveLength(1);
  });

  it("does not recursively notify about notification-channel health incidents", async () => {
    const beforeEvents = await dbCtx.handle.db
      .selectFrom("events")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("type", "=", "attention.raised")
      .executeTakeFirstOrThrow();
    const beforeNotifications = await dbCtx.handle.db
      .selectFrom("notification_incidents")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .executeTakeFirstOrThrow();
    const beforeOutbox = await dbCtx.handle.db
      .selectFrom("outbox")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("kind", "=", "notification")
      .executeTakeFirstOrThrow();

    const attentionId = await runtime.attention.raise({
      fingerprint: "notification-target:test:unhealthy",
      kind: "notification-delivery",
      explanation: { what: "w", why: "y", impact: "i", dataSafety: "d", attempted: "a", recommended: "r" },
      severity: "warning",
      title: "Notification target unhealthy",
      detail: "Delivery is retrying.",
      source: "notifications",
    });
    expect(attentionId).toBeTruthy();

    const afterEvents = await dbCtx.handle.db
      .selectFrom("events")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("type", "=", "attention.raised")
      .executeTakeFirstOrThrow();
    const afterNotifications = await dbCtx.handle.db
      .selectFrom("notification_incidents")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .executeTakeFirstOrThrow();
    const afterOutbox = await dbCtx.handle.db
      .selectFrom("outbox")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("kind", "=", "notification")
      .executeTakeFirstOrThrow();

    expect(Number(afterEvents.count)).toBe(Number(beforeEvents.count));
    expect(Number(afterNotifications.count)).toBe(Number(beforeNotifications.count));
    expect(Number(afterOutbox.count)).toBe(Number(beforeOutbox.count));
  });

  it("keeps pending delivery undelivered and exposes sanitized retry evidence until Outbox succeeds", async () => {
    const nextRetryAt = new Date(Date.now() + 60_000).toISOString();
    await dbCtx.handle.db
      .updateTable("outbox")
      .set({
        status: "pending",
        attempt: 2,
        max_attempts: 5,
        next_attempt_at: nextRetryAt,
        last_error: "failed https://legacy:ATTENTION_SECRET@example.invalid/?token=ATTENTION_TOKEN",
      })
      .where("id", "=", routedOutboxId)
      .execute();

    const router = new NotificationRouter(dbCtx.handle.db);
    await router.markDelivered(routedIncidentId);
    const stillPending = await dbCtx.handle.db
      .selectFrom("notification_incidents")
      .select(["delivered_at"])
      .where("id", "=", routedIncidentId)
      .executeTakeFirstOrThrow();
    expect(stillPending.delivered_at).toBeNull();

    const apiPending = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/incidents",
      headers: { cookie },
    });
    expect(apiPending.statusCode).toBe(200);
    expect(apiPending.body).not.toContain("ATTENTION_SECRET");
    expect(apiPending.body).not.toContain("ATTENTION_TOKEN");
    const pending = apiPending
      .json<{
        incidents: {
          id: string;
          delivered: boolean;
          deliveryStatus: string;
          deliveryAttempt: number;
          deliveryMaxAttempts: number | null;
          nextRetryAt: string | null;
          lastDeliveryError: string | null;
        }[];
      }>()
      .incidents.find((i) => i.id === routedIncidentId)!;
    expect(pending).toMatchObject({
      delivered: false,
      deliveryStatus: "pending",
      deliveryAttempt: 2,
      deliveryMaxAttempts: 5,
      nextRetryAt,
    });
    expect(pending.lastDeliveryError).not.toContain("ATTENTION_SECRET");
    expect(pending.lastDeliveryError).not.toContain("ATTENTION_TOKEN");

    await dbCtx.handle.db
      .updateTable("outbox")
      .set({ status: "delivered", delivered_at: nowIso(), last_error: null })
      .where("id", "=", routedOutboxId)
      .execute();
    await router.markDelivered(routedIncidentId);
    const delivered = await dbCtx.handle.db
      .selectFrom("notification_incidents")
      .select(["delivered_at"])
      .where("id", "=", routedIncidentId)
      .executeTakeFirstOrThrow();
    expect(delivered.delivered_at).not.toBeNull();
  });

  it("links digest incidents to Outbox and acknowledges them only after durable delivery", async () => {
    const rule = await dbCtx.handle.db
      .selectFrom("notification_rules")
      .select(["id"])
      .where("target_id", "=", targetId)
      .orderBy("created_at")
      .executeTakeFirstOrThrow();
    const digestIncidentId = "digest-attention-regression";
    const at = nowIso();
    await dbCtx.handle.db
      .insertInto("notification_incidents")
      .values({
        id: digestIncidentId,
        fingerprint: "digest-attention-regression-fingerprint",
        rule_id: rule.id,
        target_id: targetId,
        event_class: "ATTENTION_REQUIRED",
        severity: "warning",
        domain: null,
        resource_ref: "attention:digest-test",
        title: "Digest attention",
        detail: "Held for digest",
        occurrences: 1,
        first_seen_at: at,
        last_seen_at: at,
        delivered_at: null,
        digest_pending: 1,
        deferred_until: null,
        correlation_id: null,
      })
      .execute();

    const outbox = new Outbox(dbCtx.handle.db);
    const digestOutboxId = await outbox.enqueue(
      "notification",
      {
        targetId,
        message: {
          event: "DIGEST",
          title: "Mediarr digest",
          body: "digest",
          occurredAt: at,
        },
      },
      { dedupeKey: "digest:attention-regression" }
    );

    const digests = new DigestBuilder(dbCtx.handle.db);
    await digests.markDelivered([digestIncidentId]);
    const pendingIncident = await dbCtx.handle.db
      .selectFrom("notification_incidents")
      .select(["delivered_at", "digest_pending"])
      .where("id", "=", digestIncidentId)
      .executeTakeFirstOrThrow();
    expect(pendingIncident.delivered_at).toBeNull();
    expect(Number(pendingIncident.digest_pending)).toBe(1);
    const linked = await dbCtx.handle.db
      .selectFrom("outbox")
      .select(["payload"])
      .where("id", "=", digestOutboxId)
      .executeTakeFirstOrThrow();
    expect((JSON.parse(linked.payload) as { digestIncidentIds?: string[] }).digestIncidentIds).toEqual([
      digestIncidentId,
    ]);

    await dbCtx.handle.db
      .updateTable("outbox")
      .set({ status: "delivered", delivered_at: nowIso() })
      .where("id", "=", digestOutboxId)
      .execute();
    expect(await digests.build(targetId)).toBeNull();
    const acknowledged = await dbCtx.handle.db
      .selectFrom("notification_incidents")
      .select(["delivered_at", "digest_pending"])
      .where("id", "=", digestIncidentId)
      .executeTakeFirstOrThrow();
    expect(acknowledged.delivered_at).not.toBeNull();
    expect(Number(acknowledged.digest_pending)).toBe(0);
  });
});

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

it("gates reminder configuration by current admin/mode/CAS and routes a scheduled release through the existing durable sweep", async () => {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db, directory = await mkdtemp(path.join(tmpdir(), "mediarr-release-reminder-"));
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: directory }), runtime = createRuntime(db, { dataDir: directory, appConfig: config, pollMs: 10 });
  runtime.governor.setExternalPressure(null); const app = await buildApp({ config, dbHandle: ctx.handle, runtime });
  try {
    await app.ready(); const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-reminder-password" } });
    const headers = { cookie: `mediarr_session=${setup.cookies.find(x => x.name === "mediarr_session")!.value}` }, url = "/api/v1/notifications/digital-release-reminders";
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    const current = await app.inject({ method: "GET", url, headers }); expect(current.statusCode, current.body).toBe(200); expect(current.json().enabled).toBe(false);
    const body = { enabled: true, region: "BE", expectedRevision: current.json().revision };
    expect((await app.inject({ method: "PUT", url, headers, payload: body })).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const saved = await app.inject({ method: "PUT", url, headers, payload: body }); expect(saved.statusCode, saved.body).toBe(200);
    expect((await app.inject({ method: "PUT", url, headers, payload: body })).statusCode).toBe(409);
    expect(await db.selectFrom("job_schedules").select("name").where("name", "=", "notifications-sweep").executeTakeFirst()).toBeDefined();
    const movie = await new MovieRepository(db).create({ title: "Scheduled release fixture", monitored: true, status: "released" }), at = nowIso(), target = randomUUID();
    await new IdentityRepository(db).setExternalAlias(movie, { provider: "tmdb", namespace: "movie", value: "42" });
    await db.insertInto("metadata_fields").values({ identity_id: movie, field: "availability", value: JSON.stringify([{ region: "BE", type: 4, date: at.slice(0, 10) }]), source_provider: "tmdb", source_id: "42", fetched_at: at, confidence: 1, locked: 0, locked_at: null, stale: 0 }).execute();
    await db.insertInto("notification_targets").values({ id: target, kind: "webhook", name: "Offline fixture", settings: '{"url":"https://fixture.invalid/notify"}', events: '["*"]', enabled: 1, created_at: at, updated_at: at, health: "unknown", last_success_at: null, last_failure_at: null, last_error: null, consecutive_failures: 0 }).execute();
    await db.insertInto("notification_rules").values({ id: randomUUID(), target_id: target, name: "Digital release", enabled: 1, priority: 1, event_classes: '["DIGITAL_RELEASE_REMINDER"]', min_severity: "info", domains: '["movie"]', user_id: null, quiet_hours: null, quiet_hours_bypass_critical: 0, group_window_seconds: 300, digest: 0, created_at: at, updated_at: at }).execute();
    const jobId = await runtime.engine.enqueue("notifications.sweep", {}, { idempotencyKey: "disposable-digital-reminder", workload: "new-release" });
    await runtime.engine.start(); await vi.waitFor(async () => expect((await runtime.engine.get(jobId))?.status).toBe("succeeded"), { timeout: 8000 }); await runtime.engine.stop();
    expect(await db.selectFrom("outbox").select("id").where("kind", "=", "notification").execute()).toHaveLength(1);
    const outbox = await db.selectFrom("outbox").select("payload").where("kind", "=", "notification").executeTakeFirstOrThrow();
    expect(JSON.parse(outbox.payload).message).toMatchObject({ event: "DIGITAL_RELEASE_REMINDER", resourceRef: `movie:${movie}` });
    await db.updateTable("users").set({ role: "user" }).where("id", "=", setup.json().user.id).execute();
    expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url, headers, payload: { ...body, expectedRevision: saved.json().revision } })).statusCode).toBe(403);
  } finally { await app.close(); await ctx.cleanup(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);

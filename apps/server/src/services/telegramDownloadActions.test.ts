import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import { MovieRepository } from "@mediarr/domain";
import { SafeHttpClient, type HttpRequester } from "@mediarr/networking";
import type { JobContext } from "@mediarr/jobs";
import { createRuntime, type Runtime } from "./runtime.js";
import { createUser } from "./users.js";
import { sealSettings, NOTIFICATION_SECRET_KEY_RE } from "./secret-fields.js";
import { TelegramDownloadActions } from "./telegramDownloadActions.js";
import { buildApp } from "../app.js";

let context: TestDbContext, runtime: Runtime, service: TelegramDownloadActions, directory: string;
let actorId: string, targetId: string, clientId: string, ruleId: string, webhook = "";
let networkCalls = 0;
const http: HttpRequester = { request: async (raw, options = {}) => {
  networkCalls++;
  const url = String(raw), body = options.body ? JSON.parse(String(options.body)) as Record<string, unknown> : {};
  const result = url.endsWith("getMe") ? { id: 12345, is_bot: true } : url.endsWith("getChat") ? { id: 777, type: "private" }
    : url.endsWith("getWebhookInfo") ? { url: webhook, pending_update_count: 0 } : true;
  if (url.endsWith("setWebhook")) webhook = String(body.url);
  const payload = { ok: true, result };
  return { url, statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(payload)),
    json: () => payload, text: () => JSON.stringify(payload) };
} };
beforeAll(async () => {
  context = await createSqliteTestDb(); const db = context.handle.db;
  directory = await mkdtemp(path.join(tmpdir(), "mediarr-telegram-actions-"));
  runtime = createRuntime(db, { dataDir: directory, masterKey: "52".repeat(32), pollMs: 10,
    appConfig: { allowPrivateHosts: [], publicUrl: "https://mediarr.example" } });
  await runtime.mode.setObserve(false);
  actorId = (await createUser(db, { username: "linked-admin", password: "telegram-test-fixture-password", role: "admin" })).id;
  service = new TelegramDownloadActions(db, runtime, http, () => "https://mediarr.example");
  const at = nowIso(); targetId = randomUUID(); clientId = randomUUID(); ruleId = randomUUID();
  await db.insertInto("notification_targets").values({ id: targetId, kind: "telegram", name: "Private admin", enabled: 1,
    settings: sealSettings({ botToken: `12345:${"a".repeat(30)}`, chatId: "777" }, runtime.secretBox, NOTIFICATION_SECRET_KEY_RE), events: '["*"]',
    health: "unknown", last_success_at: null, last_failure_at: null, last_error: null, consecutive_failures: 0, created_at: at, updated_at: at }).execute();
  await db.insertInto("notification_rules").values({ id: ruleId, target_id: targetId, name: "Failures", enabled: 1, priority: 1,
    event_classes: '["ACQUISITION_FAILED"]', min_severity: "warning", domains: '["movie"]', user_id: null, quiet_hours: null,
    quiet_hours_bypass_critical: 1, group_window_seconds: 300, digest: 0, created_at: at, updated_at: at }).execute();
  await db.insertInto("download_clients").values({ id: clientId, name: "Fixture", kind: "qbittorrent", enabled: 1, priority: 0,
    host: "fixture.example", port: 8080, use_ssl: 0, url_base: null, username: "fixture", password: null, api_key: null,
    category: "mediarr", settings: "{}", created_at: at, updated_at: at }).execute();
  const preview = await service.read(targetId, actorId);
  const queued = await service.configure(targetId, actorId, { enabled: true, telegramUserId: "777", expectedRevision: preview.revision }, async () => {});
  const job = await db.selectFrom("jobs").selectAll().where("id", "=", queued.jobId!).executeTakeFirstOrThrow();
  await db.updateTable("jobs").set({ status: "running" }).where("id", "=", job.id).execute();
  await service.configureWebhook(jobContext(job.id, JSON.parse(job.payload)));
  await db.updateTable("jobs").set({ status: "succeeded" }).where("id", "=", job.id).execute();
});
afterAll(async () => { await runtime?.engine.stop(); await context?.cleanup(); if (directory) await rm(directory, { recursive: true, force: true }); });

function jobContext(jobId: string, payload: unknown): JobContext {
  return { jobId, payload, correlationId: randomUUID(), signal: new AbortController().signal,
    assertActive: async (connection: Db = context.handle.db) => {
      const row = await connection.selectFrom("jobs").select("status").where("id", "=", jobId).executeTakeFirstOrThrow();
      if (row.status !== "running") throw new Error("stale fixture generation");
    }, setProgress: async () => {}, setPhase: async () => {}, enqueueChild: async () => { throw new Error("unexpected child"); } };
}
async function failure() {
  const db = context.handle.db, at = nowIso(), grabId = randomUUID(), correlation = randomUUID(), incidentId = randomUUID();
  const movieId = await new MovieRepository(db).create({ title: `Failed ${grabId}`, year: 2025 }), ref = `movie:${movieId}`;
  await db.insertInto("grabs").values({ id: grabId, resource_ref: ref, release_title: `Failed.Movie.${grabId}.1080p.WEB-DL`,
    indexer_id: null, download_client_id: clientId, external_client_job_id: "a".repeat(40), status: "failed", grabbed_at: at,
    completed_at: null, import_plan_id: null, correlation_id: correlation, stall_strikes: null, last_progress: 0,
    last_progress_at: at, failure_reason: "content_failure", output_path: null, representation_slot: "default", representation_slot_id: null,
    representation_slot_key: "default", idempotency_key: null }).execute();
  await db.insertInto("events").values({ id: randomUUID(), type: "download.failed", occurred_at: at, correlation_id: correlation,
    resource_ref: ref, job_id: null, payload: JSON.stringify({ grabId, transition: "failed", reason: "content_failure" }) }).execute();
  await db.insertInto("notification_incidents").values({ id: incidentId, fingerprint: randomUUID(), rule_id: ruleId, target_id: targetId,
    event_class: "ACQUISITION_FAILED", severity: "warning", domain: "movie", resource_ref: ref, title: "Download failed", detail: "content_failure",
    occurrences: 1, first_seen_at: at, last_seen_at: at, delivered_at: null, digest_pending: 0, deferred_until: null, correlation_id: correlation }).execute();
  const message = { event: "ACQUISITION_FAILED", title: "Download failed", body: "content_failure", resourceRef: ref, occurredAt: at };
  const buttons = await service.buttons(targetId, incidentId, message);
  expect(buttons.map((button) => button.text)).toEqual(["Opnieuw proberen", "Blokkeren"]);
  const link = await db.selectFrom("telegram_admin_links").selectAll().where("target_id", "=", targetId).executeTakeFirstOrThrow();
  return { db, grabId, incidentId, ref, message, buttons, secret: runtime.secretBox!.decrypt(link.webhook_secret) };
}
const update = (token: string, user = 777) => ({ update_id: 1, callback_query: { id: "callback_1", data: token,
  from: { id: user, is_bot: false }, message: { message_id: 1, chat: { id: 777, type: "private" } } } });

it("FE099 registers a private native webhook and issues only opaque bounded controls for exact recorded failures", async () => {
  expect((await service.read(targetId, actorId)).webhookState).toBe("registered");
  const f = await failure();
  expect(f.buttons.every((button) => Buffer.byteLength(button.callbackData) <= 64 && !button.callbackData.includes(f.grabId))).toBe(true);
  expect(await service.buttons(targetId, f.incidentId, f.message)).toEqual(f.buttons);
  await expect(service.callback(targetId, "wrong-secret", update(f.buttons[0]!.callbackData))).rejects.toThrow(/not found/);
  await expect(service.callback(targetId, "é".repeat(f.secret.length), update(f.buttons[0]!.callbackData))).rejects.toThrow(/not found/);
  expect(await service.callback(targetId, f.secret, update(f.buttons[0]!.callbackData, 778))).toMatchObject({ accepted: false });
});
it("FE099 consumes an Observe click as refused and never turns its redelivery into a later Normal retry", async () => {
  const f = await failure(), before = networkCalls;
  await runtime.mode.setObserve(true);
  expect(await service.callback(targetId, f.secret, update(f.buttons[0]!.callbackData))).toMatchObject({ accepted: false });
  await expect(service.answer(targetId, "callback_1", false)).rejects.toThrow();
  expect(networkCalls).toBe(before);
  await runtime.mode.setObserve(false);
  expect(await service.callback(targetId, f.secret, update(f.buttons[0]!.callbackData))).toMatchObject({ accepted: false });
  const row = await f.db.selectFrom("telegram_download_actions").selectAll().where("grab_id", "=", f.grabId).where("action", "=", "retry").executeTakeFirstOrThrow();
  expect(row).toMatchObject({ state: "refused", job_id: null, reason: "mode-blocked" });
});
it("FE099 blocks the exact release once inside the nonce transaction, preserving the failed grab", async () => {
  const f = await failure();
  expect(await service.callback(targetId, f.secret, update(f.buttons[1]!.callbackData))).toMatchObject({ accepted: true });
  expect(await service.callback(targetId, f.secret, update(f.buttons[1]!.callbackData))).toMatchObject({ accepted: false });
  expect(await f.db.selectFrom("release_blocklist").selectAll().where("grab_id", "=", f.grabId).execute()).toHaveLength(1);
  expect((await f.db.selectFrom("grabs").select("status").where("id", "=", f.grabId).executeTakeFirstOrThrow()).status).toBe("failed");
});
it("FE099 retries once through the native search job and refuses late role/source drift before dispatch", async () => {
  const f = await failure();
  expect(await service.callback(targetId, f.secret, update(f.buttons[0]!.callbackData))).toMatchObject({ accepted: true });
  expect(await service.callback(targetId, f.secret, update(f.buttons[0]!.callbackData))).toMatchObject({ accepted: false });
  const action = await f.db.selectFrom("telegram_download_actions").selectAll().where("grab_id", "=", f.grabId).where("action", "=", "retry").executeTakeFirstOrThrow();
  const job = await f.db.selectFrom("jobs").selectAll().where("id", "=", action.job_id!).executeTakeFirstOrThrow();
  expect(job).toMatchObject({ type: "acquire.search", actor_user_id: actorId, resource_ref: f.ref });
  expect(JSON.parse(job.payload)).toEqual({ resourceRef: f.ref, representationSlot: "default", telegramActionId: action.id });
  await f.db.updateTable("jobs").set({ status: "running" }).where("id", "=", job.id).execute();
  const ctx = jobContext(job.id, JSON.parse(job.payload));
  expect(await service.assertRetryCurrent(action.id, ctx)).toMatchObject({ resourceRef: f.ref, representationSlot: "default" });
  await f.db.updateTable("users").set({ role: "user" }).where("id", "=", actorId).execute();
  await expect(service.assertRetryCurrent(action.id, ctx)).rejects.toThrow(/administrator/);
  await f.db.updateTable("users").set({ role: "admin" }).where("id", "=", actorId).execute();
  await f.db.updateTable("download_clients").set({ category: "changed-category" }).where("id", "=", clientId).execute();
  await expect(service.assertRetryCurrent(action.id, ctx)).rejects.toThrow(/changed/);
  await f.db.updateTable("download_clients").set({ category: "mediarr" }).where("id", "=", clientId).execute();
  await f.db.updateTable("grabs").set({ failure_reason: "changed" }).where("id", "=", f.grabId).execute();
  await expect(service.assertRetryCurrent(action.id, ctx)).rejects.toThrow(/changed/);
  await f.db.updateTable("jobs").set({ status: "failed", finished_at: nowIso() }).where("id", "=", job.id).execute();
});

it("FE099 actual API verifies public callbacks, fresh sessions, Observe refusal and a queued native worker's current owner", async () => {
  const db = context.handle.db;
  const transport = vi.spyOn(SafeHttpClient.prototype, "request").mockImplementation(async (raw, options) => {
    if (!String(raw).startsWith("https://api.telegram.org/")) throw new Error("Unexpected external fixture request");
    return http.request(raw, options);
  });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: context.handle, runtime, webDistDir: path.join(directory, "no-dist") });
  try {
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login",
      payload: { username: "linked-admin", password: "telegram-test-fixture-password" } });
    expect(login.statusCode, login.body).toBe(200);
    const headers = { cookie: `mediarr_session=${login.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}` };
    const base = `/api/v1/notifications/targets/${targetId}/telegram-admin-actions`;
    expect((await app.inject({ url: base })).statusCode).toBe(401);
    const initial = await app.inject({ url: base, headers });
    expect(initial.statusCode, initial.body).toBe(200); expect(initial.headers["cache-control"]).toBe("no-store");
    const originalRead = runtime.telegramDownloadActions.read.bind(runtime.telegramDownloadActions);
    vi.spyOn(runtime.telegramDownloadActions, "read").mockImplementationOnce(async (...args) => {
      const result = await originalRead(...args);
      await db.updateTable("users").set({ role: "user" }).where("id", "=", actorId).execute(); return result;
    });
    const revoked = await app.inject({ url: base, headers });
    expect(revoked.statusCode, revoked.body).toBe(403); expect(revoked.body).not.toContain("telegramUserId");
    await db.updateTable("users").set({ role: "admin" }).where("id", "=", actorId).execute();
    const configured = await app.inject({ method: "PUT", url: base, headers, payload: { enabled: true,
      telegramUserId: "777", expectedRevision: initial.json().revision, confirmed: true } });
    expect(configured.statusCode, configured.body).toBe(202);
    await runtime.engine.start();
    await vi.waitFor(async () => {
      const job = await db.selectFrom("jobs").select(["status", "error"]).where("id", "=", configured.json().jobId as string).executeTakeFirstOrThrow();
      expect(job, JSON.stringify(job)).toMatchObject({ status: "succeeded" });
    }, { timeout: 10_000, interval: 20 });
    const f = await failure(), callbackUrl = `/api/v1/telegram/download-actions/${targetId}/callback`;
    expect((await app.inject({ method: "POST", url: callbackUrl, payload: update(f.buttons[0]!.callbackData) })).statusCode).toBe(404);
    const before = networkCalls;
    await runtime.mode.setObserve(true);
    const held = await app.inject({ method: "POST", url: callbackUrl,
      headers: { "x-telegram-bot-api-secret-token": f.secret }, payload: update(f.buttons[0]!.callbackData) });
    expect(held.statusCode, held.body).toBe(200); expect(networkCalls).toBe(before);
    await runtime.mode.setObserve(false);
    expect((await app.inject({ method: "POST", url: callbackUrl,
      headers: { "x-telegram-bot-api-secret-token": f.secret }, payload: update(f.buttons[0]!.callbackData) })).statusCode).toBe(200);
    expect((await db.selectFrom("telegram_download_actions").selectAll().where("grab_id", "=", f.grabId).where("action", "=", "retry").executeTakeFirstOrThrow()).job_id).toBeNull();
    const current = await failure();
    const enqueue = runtime.engine.enqueueInTransaction.bind(runtime.engine);
    vi.spyOn(runtime.engine, "enqueueInTransaction").mockImplementationOnce(async (trx, type, payload, options) => {
      const result = await enqueue(trx, type, payload, options);
      // Commit queued work and a revoked role together, so the real worker necessarily sees revocation.
      await trx.updateTable("jobs").set({ max_attempts: 1 }).where("id", "=", result.id).execute();
      await trx.updateTable("users").set({ role: "user" }).where("id", "=", actorId).execute(); return result;
    });
    const accepted = await app.inject({ method: "POST", url: callbackUrl,
      headers: { "x-telegram-bot-api-secret-token": current.secret }, payload: update(current.buttons[0]!.callbackData) });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const action = await db.selectFrom("telegram_download_actions").selectAll().where("grab_id", "=", current.grabId).where("action", "=", "retry").executeTakeFirstOrThrow();
    expect(action.job_id).not.toBeNull();
    await vi.waitFor(async () => {
      const job = await db.selectFrom("jobs").select(["status", "error"]).where("id", "=", action.job_id!).executeTakeFirstOrThrow();
      expect(job, JSON.stringify(job)).toMatchObject({ status: "failed" }); expect(job.error).toContain("administrator");
    }, { timeout: 10_000, interval: 20 });
    expect((await db.selectFrom("grabs").select("id").where("resource_ref", "=", current.ref).execute())).toHaveLength(1);
    await db.updateTable("users").set({ role: "admin" }).where("id", "=", actorId).execute();
  } finally { await app.close(); await runtime.engine.stop(); transport.mockRestore(); vi.restoreAllMocks(); }
});

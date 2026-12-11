import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { buildApp } from "../app.js";
import { createRuntime } from "./runtime.js";
import { createHomeAssistantMqtt, homeAssistantSensorSnapshot } from "./homeAssistantMqtt.js";
import { registerPrivateCorrelation } from "./adultScope.js";
const native = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock("@mediarr/integrations", async original => ({ ...await original<object>(), publishHomeAssistantMqtt: native.publish }));

it("keeps broker settings explicit and sealed from readback, holds Observe and uses the existing fenced job with unknown sensor evidence", async () => {
  const context = await createSqliteTestDb(), db = context.handle.db;
  const directory = await mkdtemp(path.join(tmpdir(), "mediarr-mqtt-policy-"));
  const runtime = createRuntime(db, { dataDir: directory, pollMs: 20, masterKey: "disposable-mqtt-encryption-key-at-least-32-characters" });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: context.handle, runtime, webDistDir: path.join(directory, "none") });
  native.publish.mockReset();
  native.publish.mockImplementation(async (_broker, _device, _snapshot, options: { authorize: () => Promise<unknown> }) => { await options.authorize(); return { acknowledgedMessages: 8 }; });
  try {
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "Test-password-123!" } });
    const headers = { cookie: `mediarr_session=${setup.cookies.find(cookie => cookie.name === "mediarr_session")!.value}` }, url = "/api/v1/integrations/home-assistant-mqtt";
    const initial = await app.inject({ url, headers }); expect(initial.statusCode, initial.body).toBe(200); expect(initial.json().enabled).toBe(false);
    expect(await homeAssistantSensorSnapshot(db)).toMatchObject({ activeDownloads: 0, freeSpaceBytes: null, attention: 0, newTitlesToday: 0 });
    const body = { expectedRevision: initial.json().revision, enabled: true, host: "broker.example", port: 8883, tls: true, username: "fixture", password: "mqtt-fixture-private" };
    await runtime.mode.setObserve(true);
    expect((await app.inject({ method: "PUT", url, headers, payload: body })).statusCode).toBe(503); expect(native.publish).not.toHaveBeenCalled();
    await runtime.mode.setObserve(false);
    const saved = await app.inject({ method: "PUT", url, headers, payload: body }); expect(saved.statusCode, saved.body).toBe(200);
    const revision = saved.json().revision as string;
    const stored = await db.selectFrom("app_settings").select("value").where("key", "=", "homeAssistant.mqtt").executeTakeFirstOrThrow();
    expect(stored.value).not.toContain("mqtt-fixture-private"); expect(stored.value).toContain("enc:v1:");
    const read = await app.inject({ url, headers }); expect(read.body).not.toContain("mqtt-fixture-private"); expect(read.json()).toMatchObject({ enabled: true, passwordConfigured: true, deviceId: expect.stringMatching(/^mediarr_[a-f0-9]{32}$/) });
    const { password: _password, ...changed } = body;
    expect((await app.inject({ method: "PUT", url, headers, payload: { ...changed, expectedRevision: revision, host: "another.example" } })).statusCode).toBe(400);
    await runtime.mode.setObserve(true);
    expect((await app.inject({ method: "POST", url: `${url}/publish`, headers, payload: { expectedRevision: revision } })).statusCode).toBe(503);
    expect(native.publish).not.toHaveBeenCalled();
    await runtime.mode.setObserve(false);
    const queued = await app.inject({ method: "POST", url: `${url}/publish`, headers, payload: { expectedRevision: revision } }); expect(queued.statusCode, queued.body).toBe(200);
    await runtime.engine.start();
    let job = await runtime.engine.get(queued.json().jobId as string);
    const deadline = Date.now() + 15_000;
    while (job && !["succeeded", "failed", "cancelled"].includes(job.status) && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 20)); job = await runtime.engine.get(queued.json().jobId as string); }
    expect(job?.status, JSON.stringify(job)).toBe("succeeded"); expect(native.publish).toHaveBeenCalledTimes(1);
    expect(native.publish.mock.calls[0]?.[2]).toMatchObject({ activeDownloads: 0, freeSpaceBytes: null });
    const recorded = await app.inject({ url, headers }); expect(recorded.json().lastPublication).toMatchObject({ configRevision: revision, state: "acknowledged" });
    expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  } finally { await app.close(); await runtime.stop(); await context.cleanup(); await rm(directory, { recursive: true, force: true }); }
});

it("refuses credential persistence without the active encryption key", async () => {
  const context = await createSqliteTestDb(), db = context.handle.db;
  try {
    const service = createHomeAssistantMqtt(db, { allowPrivateHosts: [], authorize: async () => { throw new Error("Unexpected native dispatch"); } });
    const current = await service.api.settings();
    await expect(service.api.save({ expectedRevision: current.revision, enabled: true, host: "broker.example", port: 8883, tls: true, username: "fixture", password: "never-plaintext" }, randomUUID(), async () => {})).rejects.toMatchObject({ statusCode: 503 });
    expect(await db.selectFrom("app_settings").selectAll().where("key", "=", "homeAssistant.mqtt").executeTakeFirst()).toBeUndefined();
  } finally { await context.cleanup(); }
});

it("excludes a private-correlation native transfer even when its canonical resource ref looks public", async () => {
  const context = await createSqliteTestDb(), db = context.handle.db;
  try {
    const at = nowIso(), clientId = randomUUID(), grabId = randomUUID(), correlation = randomUUID();
    await db.insertInto("download_clients").values({ id: clientId, name: "Fixture", kind: "qbittorrent", enabled: 1, priority: 0, host: "fixture.example", port: 8080, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: at, updated_at: at }).execute();
    await db.insertInto("download_client_health").values({ client_id: clientId, state: "healthy", version: null, last_test_at: at, last_ok_at: at, last_error: null, job_count: 1, updated_at: at, account_expires_at: null }).execute();
    await db.insertInto("grabs").values({ id: grabId, resource_ref: `movie:${randomUUID()}`, release_title: "Fixture", indexer_id: null, download_client_id: clientId, external_client_job_id: "native-1", status: "downloading", grabbed_at: at, completed_at: null, import_plan_id: null, correlation_id: correlation, stall_strikes: null, last_progress: 0, last_progress_at: at, failure_reason: null, output_path: null, representation_slot: "default", representation_slot_id: null, representation_slot_key: "default", idempotency_key: null }).execute();
    await db.insertInto("download_client_observed_jobs").values({ id: randomUUID(), client_id: clientId, external_id: "native-1", name: "Fixture", state: "downloading", progress: 0, size_bytes: 1, downloaded_bytes: 0, uploaded_bytes: 0, ratio: 0, seeding: 0, category: null, tags: null, save_path: null, content_path: null, error_message: null, ownership: "mediarr", grab_id: grabId, first_seen_at: at, last_seen_at: at, gone_at: null }).execute();
    expect((await homeAssistantSensorSnapshot(db)).activeDownloads).toBe(1);
    await registerPrivateCorrelation(db, correlation);
    expect((await homeAssistantSensorSnapshot(db)).activeDownloads).toBe(0);
  } finally { await context.cleanup(); }
});

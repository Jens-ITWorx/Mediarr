import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { QBittorrentAdapter } from "@mediarr/download-clients";
import type { SafeHttpClient } from "@mediarr/networking";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

it("reviews in Observe and changes native mode only through a fresh actor/config/mode-bound one-attempt worker", async () => {
  const context = await createSqliteTestDb(), db = context.handle.db, directory = await mkdtemp(path.join(tmpdir(), "mediarr-speed-mode-"));
  let enabled = false, writes = 0, duringRead: (() => Promise<void>) | null = null, duringSet: (() => Promise<void>) | null = null;
  const adapter = new QBittorrentAdapter({ request: async (url: string, options: { method: string; body?: string }) => {
    const login = url.endsWith("/login"), mode = url.endsWith("/speedLimitsMode"), setting = url.endsWith("/setSpeedLimitsMode");
    if (mode && duringRead) { const action = duringRead; duringRead = null; await action(); }
    if (setting) { writes++; enabled = new URLSearchParams(options.body).get("mode") === "1"; if (duringSet) { const action = duringSet; duringSet = null; await action(); } }
    const text = login ? "Ok." : mode ? enabled ? "1" : "0" : JSON.stringify({ alt_dl_limit: 102400, alt_up_limit: 0 });
    return { statusCode: 200, headers: login ? { "set-cookie": "SID=fixture" } : {}, url, body: Buffer.from(text), text: () => text, json: () => JSON.parse(text) };
  } } as unknown as SafeHttpClient);
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: directory });
  const runtime = createRuntime(db, { dataDir: directory, appConfig: config, pollMs: 10, testDownloadAdapter: {
    kind: "fixture-speed", capabilities: adapter.capabilities, testConnection: adapter.testConnection.bind(adapter),
    add: adapter.add.bind(adapter), getJobs: adapter.getJobs.bind(adapter),
    getAlternativeSpeedLimits: adapter.getAlternativeSpeedLimits.bind(adapter), setAlternativeSpeedLimits: adapter.setAlternativeSpeedLimits.bind(adapter),
  } });
  runtime.governor.setExternalPressure(null);
  const app = await buildApp({ config, dbHandle: context.handle, runtime });
  try {
    await app.ready(); const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-speed-mode-password" } });
    const headers = { cookie: `mediarr_session=${setup.cookies.find(row => row.name === "mediarr_session")!.value}` }, id = randomUUID(), at = nowIso();
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    await db.insertInto("download_clients").values({ id, name: "Fixture", kind: "fixture-speed", enabled: 1, priority: 0, host: "fixture.invalid", port: 8080, use_ssl: 0, url_base: null,
      username: "fixture", password: null, api_key: null, category: null, settings: "{}", created_at: at, updated_at: at }).execute();
    const url = `/api/v1/download-clients/${id}/speed-mode`, preview = async () => {
      const result = await app.inject({ method: "POST", url: `${url}/preview`, headers, payload: {} });
      expect(result.statusCode, result.body).toBe(200); return result.json();
    };
    expect((await app.inject({ method: "POST", url: `${url}/preview`, payload: {} })).statusCode).toBe(401);
    const observed = await preview(); expect(observed).toMatchObject({ supported: true, enabled: false, uploadBytesPerSecond: 0 });
    expect(writes).toBe(0);
    expect((await app.inject({ method: "POST", url, headers, payload: { previewToken: observed.previewToken, enabled: true } })).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const start = async (target: boolean) => {
      const current = await preview(); const queued = await app.inject({ method: "POST", url, headers, payload: { previewToken: current.previewToken, enabled: target } });
      expect(queued.statusCode, queued.body).toBe(202); return { id: queued.json().jobId as string, token: current.previewToken as string };
    };
    const success = await start(true); await runtime.engine.start();
    await vi.waitFor(async () => expect((await runtime.engine.get(success.id))?.status).toBe("succeeded"), { timeout: 5000 });
    await runtime.engine.stop(); expect(enabled).toBe(true); expect(writes).toBe(1);
    expect((await app.inject({ method: "POST", url, headers, payload: { previewToken: success.token, enabled: false } })).statusCode).toBe(409);
    const held = await start(false); duringRead = async () => { await runtime.mode.setObserve(true); };
    await runtime.engine.start(); await vi.waitFor(async () => expect((await runtime.engine.get(held.id))?.status).toBe("failed"), { timeout: 5000 });
    await runtime.engine.stop(); expect(writes).toBe(1); expect(enabled).toBe(true);
    await runtime.mode.setObserve(false);
    const revoked = await start(false); await db.updateTable("users").set({ role: "user" }).where("id", "=", setup.json().user.id).execute();
    await runtime.engine.start(); await vi.waitFor(async () => expect((await runtime.engine.get(revoked.id))?.status).toBe("failed"), { timeout: 5000 });
    await runtime.engine.stop(); expect(writes).toBe(1);
    await db.updateTable("users").set({ role: "admin" }).where("id", "=", setup.json().user.id).execute();
    const stale = await start(false); await db.updateTable("download_clients").set({ host: "changed.invalid" }).where("id", "=", id).execute();
    await runtime.engine.start(); await vi.waitFor(async () => expect((await runtime.engine.get(stale.id))?.status).toBe("failed"), { timeout: 5000 });
    await runtime.engine.stop(); expect(writes).toBe(1);
    await db.updateTable("download_clients").set({ host: "fixture.invalid" }).where("id", "=", id).execute();
    const changedAfterSend = await start(false); duringSet = async () => { await db.updateTable("users").set({ role: "user" }).where("id", "=", setup.json().user.id).execute(); };
    await runtime.engine.start(); await vi.waitFor(async () => expect((await runtime.engine.get(changedAfterSend.id))?.status).toBe("failed"), { timeout: 5000 });
    await runtime.engine.stop(); expect(writes).toBe(2); expect(enabled).toBe(false);
    await db.updateTable("users").set({ role: "admin" }).where("id", "=", setup.json().user.id).execute();
    duringRead = async () => { await db.updateTable("users").set({ disabled_at: nowIso() }).where("id", "=", setup.json().user.id).execute(); };
    const denied = await app.inject({ method: "POST", url: `${url}/preview`, headers, payload: {} }); expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json().previewToken).toBeUndefined(); expect(writes).toBe(2);
  } finally { await app.close(); await context.cleanup(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);

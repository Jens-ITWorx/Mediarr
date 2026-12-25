import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { capabilityTable, type ClientJob, type DownloadClientAdapter } from "@mediarr/download-clients";
import { assertCapability } from "@mediarr/effects";
import { buildApp } from "./app.js";
import { issueToken } from "./services/tokens.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** FE101: a scoped token pauses or resumes all downloads through a webhook, and nothing else. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-action-hook-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("FE101 action webhooks", () => {
  it("needs the action scope, runs the reviewed pause and is rate limited per token", async () => {
    const admin = await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow();
    const action = (await issueToken(dbCtx.handle.db, { userId: admin.id, name: "home-assistant", scopes: ["action:downloads-pause"] })).raw;
    const feed = (await issueToken(dbCtx.handle.db, { userId: admin.id, name: "calendar", scopes: ["calendar-feed"] })).raw;
    const hook = (token: string | null, path = "pause") =>
      app.inject({ method: "POST", url: `/webhooks/downloads/${path}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
    expect((await hook(null)).statusCode).toBe(401);
    expect((await hook(feed)).statusCode).toBe(401);
    const paused = await hook(action);
    expect(paused.statusCode, paused.body).toBe(200);
    expect(paused.json()).toMatchObject({ action: "pause", results: [] });
    expect((await hook(action, "resume")).statusCode).toBe(429);
    // a session cookie alone is not an action token
    expect((await app.inject({ method: "POST", url: "/webhooks/downloads/pause", headers: { cookie } })).statusCode).toBe(401);
  });

  it("pauses an active download, re-checking the token instead of a session", async () => {
    const db = dbCtx.handle.db;
    const admin = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
    const action = (await issueToken(db, { userId: admin.id, name: "ha-active", scopes: ["action:downloads-pause"] })).raw;
    const now = new Date().toISOString(), clientId = randomUUID(), grabId = randomUUID(), externalId = "a".repeat(40);
    const calls: string[] = [];
    const job: ClientJob = { externalId, name: "Payload", state: "downloading", progress: 0.2, sizeBytes: 100, uploadedBytes: 0, ratio: 0,
      seedingTimeSeconds: 0, etaSeconds: 10, category: null, tags: [grabId], savePath: "/synthetic", contentPath: "/synthetic/a", seeding: false, errorMessage: null };
    const adapter: DownloadClientAdapter = {
      kind: "action-hook-fixture", capabilities: capabilityTable("torrent", { supportsPause: true }),
      testConnection: async () => ({ ok: true }), add: async () => { throw new Error("No add permitted"); },
      getJobs: async () => [structuredClone(job)],
      pause: async (cap, _config, id) => { assertCapability(cap, "EXTERNAL_MUTATION", "download.pause"); calls.push(`pause:${id}`); job.state = "paused"; },
      resume: async () => { throw new Error("not expected"); },
      remove: async () => { throw new Error("not expected"); },
    };
    runtime.clientRegistry.register(adapter);
    await db.insertInto("download_clients").values({ id: clientId, name: "Hook client", kind: "action-hook-fixture", enabled: 1, priority: 0,
      host: "fixture.invalid", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: now, updated_at: now }).execute();
    await db.insertInto("grabs").values({ id: grabId, release_title: "Active release", resource_ref: `movie:${randomUUID()}`, indexer_id: null, download_client_id: clientId,
      external_client_job_id: externalId, status: "downloading", grabbed_at: now, completed_at: null, import_plan_id: null, correlation_id: randomUUID(),
      stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null,
      representation_slot_id: null, representation_slot_key: null, idempotency_key: null }).execute();
    try {
      const res = await app.inject({ method: "POST", url: "/webhooks/downloads/pause", headers: { authorization: `Bearer ${action}` } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().results).toEqual([{ grabId, outcome: "confirmed" }]);
      expect(calls).toEqual([`pause:${externalId}`]);
    } finally {
      await db.updateTable("grabs").set({ status: "failed" }).where("id", "=", grabId).execute();
    }
  });

  it("is refused under Observe like every other guarded webhook", async () => {
    const admin = await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow();
    const action = (await issueToken(dbCtx.handle.db, { userId: admin.id, name: "observe-check", scopes: ["action:downloads-pause"] })).raw;
    const now = new Date().toISOString();
    await dbCtx.handle.db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: now })
      .onConflict((oc) => oc.column("key").doUpdateSet({
        value: (eb) => eb.ref("excluded.value"),
        updated_at: (eb) => eb.ref("excluded.updated_at"),
      }))
      .execute();
    try {
      const res = await app.inject({ method: "POST", url: "/webhooks/downloads/pause", headers: { authorization: `Bearer ${action}` } });
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json().code).toBe("EFFECT_DENIED");
    } finally {
      await dbCtx.handle.db.updateTable("app_settings").set({ value: "0", updated_at: now }).where("key", "=", "runtime.denyAllSideEffects").execute();
    }
  });
});

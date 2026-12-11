import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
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

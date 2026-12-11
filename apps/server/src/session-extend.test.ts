import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { SESSION_MAX_LIFETIME_MS } from "./services/sessions.js";

/** MA100: "Stay signed in" moves the caller's own session forward, never past its absolute bound. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-session-extend-"));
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

describe("MA100 session extension", () => {
  it("refuses without a session", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/session/extend" });
    expect(res.statusCode).toBe(401);
  });

  it("moves a nearly expired session forward and stops at the absolute bound", async () => {
    const db = dbCtx.handle.db;
    const soon = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await db.updateTable("sessions").set({ expires_at: soon }).execute();
    const extended = await app.inject({ method: "POST", url: "/api/v1/auth/session/extend", headers: { cookie } });
    expect(extended.statusCode, extended.body).toBe(200);
    const body = extended.json() as { expiresAt: string; extendable: boolean };
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    expect(body.extendable).toBe(true);
    expect(extended.cookies.some((c) => c.name === "mediarr_session" && c.value)).toBe(true);

    // a session created long ago reaches its bound: the expiry stops there and says so
    const created = new Date(Date.now() - SESSION_MAX_LIFETIME_MS + 2 * 60 * 60 * 1000).toISOString();
    await db.updateTable("sessions").set({ created_at: created, expires_at: soon }).execute();
    const capped = await app.inject({ method: "POST", url: "/api/v1/auth/session/extend", headers: { cookie } });
    expect(capped.statusCode, capped.body).toBe(200);
    const cappedBody = capped.json() as { expiresAt: string; extendable: boolean };
    expect(Date.parse(cappedBody.expiresAt)).toBe(Date.parse(created) + SESSION_MAX_LIFETIME_MS);
    expect(cappedBody.extendable).toBe(false);
  });
});

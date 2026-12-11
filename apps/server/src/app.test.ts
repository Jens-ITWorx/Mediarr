import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-server-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25 });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function cookieFrom(res: { cookies: { name: string; value: string }[] }): string {
  const c = res.cookies.find((c) => c.name === "mediarr_session");
  if (!c) throw new Error("no session cookie set");
  return `mediarr_session=${c.value}`;
}

describe("system", () => {
  it("health is reachable without auth and reports db + data-dir", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/system/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // deep health (P0A): schema and job-engine liveness are part of "healthy", plus web assets when
    // the SPA is served. Names/status only — no version or configuration detail without auth.
    expect(body.checks.map((c: { name: string }) => c.name)).toEqual([
      "database",
      "data-dir",
      "migrations",
      "jobs",
    ]);
    // this harness never starts the runtime, so the ONLY non-healthy check must be the job engine
    // reporting exactly that — a truthful "degraded", not a green tick over a stopped scheduler.
    expect(body.status).toBe("degraded");
    const notHealthy = body.checks.filter((c: { status: string }) => c.status !== "healthy");
    expect(notHealthy).toEqual([
      { name: "jobs", status: "degraded", message: "job engine not started", durationMs: 0 },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/revision|[0-9a-f]{40}/);
  });

  it("version requires auth", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/system/version" });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("UNAUTHENTICATED");
    expect(res.json().correlationId).toBeTruthy();
  });
});

describe("auth lifecycle", () => {
  it("walks setup → session → logout → login", async () => {
    // setup available exactly once
    let res = await app.inject({ method: "GET", url: "/api/v1/auth/setup-status" });
    expect(res.json()).toEqual({ setupComplete: false });

    res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "Admin", password: "correct-horse-battery" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.username).toBe("admin"); // lowercased
    expect(res.json().user.role).toBe("admin");
    const cookie = cookieFrom(res);

    // second setup refused
    res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "evil", password: "attacker-password" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("SETUP_ALREADY_COMPLETE");

    // session works
    res = await app.inject({ method: "GET", url: "/api/v1/auth/session", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.username).toBe("admin");

    // authenticated endpoint works
    res = await app.inject({ method: "GET", url: "/api/v1/system/version", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().apiVersion).toBe("v1");
    // deployment provenance (P0A): a resolvable revision, schema currency and process identity
    const version = res.json();
    expect(version.revision).toMatch(/^([0-9a-f]{40}|unknown)$/);
    expect(["env", "build-file", "git", "unknown"]).toContain(version.revisionSource);
    expect(version.runtime.schemaCurrent).toBe(true);
    expect(version.runtime.dbDriver).toBe("sqlite");
    expect(typeof version.uptimeSeconds).toBe("number");
    expect(Date.parse(version.startedAt)).not.toBeNaN();

    // logout revokes server-side
    res = await app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    // privately cached artwork is dropped on sign-out
    expect(res.headers["clear-site-data"]).toBe('"cache"');
    res = await app.inject({ method: "GET", url: "/api/v1/auth/session", headers: { cookie } });
    expect(res.statusCode).toBe(401);

    // login again
    res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("rejects bad credentials without a username oracle and rate-limits", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "admin", password: "wrong-password-1" },
    });
    const unknown = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "ghost", password: "wrong-password-1" },
    });
    expect(bad.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(bad.json().code).toBe(unknown.json().code);

    for (let i = 0; i < 5; i++) {
      await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "victim", password: `spray-${i}` },
      });
    }
    const locked = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "victim", password: "spray-final" },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json().code).toBe("RATE_LIMITED");
  });

  it("rejects forged session cookies", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/auth/session",
      headers: { cookie: "mediarr_session=forged-token.invalid-signature" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects cross-origin unsafe requests (CSRF)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: { origin: "https://evil.example" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("CSRF_REJECTED");
  });

  it("rejects an opaque (null) Origin on an unsafe method instead of waving it through", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: { origin: "null" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("CSRF_REJECTED");
  });

  it("validates request bodies through contracts", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "x", password: "" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_FAILED");
  });
});

describe("openapi", () => {
  it("serves a 3.1 document to authenticated users only", async () => {
    let res = await app.inject({ method: "GET", url: "/api/v1/openapi.json" });
    expect(res.statusCode).toBe(401);

    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    res = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: { cookie: cookieFrom(login) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().openapi).toBe("3.1.0");
    expect(Object.keys(res.json().paths)).toContain("/api/v1/auth/login");
  });
});

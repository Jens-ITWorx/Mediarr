import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { migrations, sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { JobEngine } from "@mediarr/jobs";
import type { Runtime } from "../services/runtime.js";
import { registerSystemRoutes, type SystemRouteOptions } from "./system.js";

/**
 * Deep deployment health (P0A): every failure mode an operator has actually been bitten by —
 * a schema behind the code, a wedged job engine, a missing web bundle — must surface as a named
 * non-healthy check. "HTTP 200" alone is never the verdict.
 */
let dbCtx: TestDbContext;
let tmp: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-system-"));
  dbCtx = await createSqliteTestDb();
});
afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

interface FakeEngine {
  isRunning: boolean;
  lastTickAt: Date | null;
  pollMs: number;
}

function fakeRuntime(engine: FakeEngine): Runtime {
  return { engine, secretsKeyStatus: () => ({ state: "ok" }) } as unknown as Runtime;
}

async function build(
  runtime: Runtime | undefined,
  options: SystemRouteOptions = {}
): Promise<FastifyInstance> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  await app.register(
    async (v1) => {
      registerSystemRoutes(v1, dbCtx.handle.db, config, runtime, options);
    },
    { prefix: "/api/v1" }
  );
  await app.ready();
  return app;
}

interface HealthBody {
  status: string;
  checks: { name: string; status: string; message?: string }[];
}

async function health(app: FastifyInstance): Promise<HealthBody> {
  const res = await app.inject({ method: "GET", url: "/api/v1/system/health" });
  expect(res.statusCode).toBe(200);
  return res.json() as HealthBody;
}
const check = (body: HealthBody, name: string) => body.checks.find((c) => c.name === name);
const ticking = (): Runtime =>
  fakeRuntime({ isRunning: true, lastTickAt: new Date(), pollMs: 500 });

describe("system health — deep checks", () => {
  it("is healthy with a ticking engine, current schema and present web bundle", async () => {
    mkdirSync(path.join(tmp, "dist"));
    writeFileSync(path.join(tmp, "dist", "index.html"), '<div id="root"></div>');
    const app = await build(ticking(), { webDistDir: path.join(tmp, "dist") });
    const body = await health(app);
    expect(body.status).toBe("healthy");
    expect(body.checks.map((c) => `${c.name}:${c.status}`)).toEqual([
      "database:healthy",
      "data-dir:healthy",
      "secrets-key:healthy",
      "migrations:healthy",
      "jobs:healthy",
      "web-assets:healthy",
    ]);
    await app.close();
  });

  it("reports a pending migration as unhealthy", async () => {
    const newest = Object.keys(migrations).sort().at(-1) as string;
    await sql`delete from kysely_migration where name = ${newest}`.execute(dbCtx.handle.db);
    const app = await build(ticking());
    const body = await health(app);
    expect(body.status).toBe("unhealthy");
    expect(check(body, "migrations")).toMatchObject({
      status: "unhealthy",
      message: "1 migration(s) not applied",
    });
    // and the authenticated version surface says the schema is behind the code
    const v = await app.inject({ method: "GET", url: "/api/v1/system/version" });
    expect(v.json().runtime.schemaCurrent).toBe(false);
    await app.close();
  });

  it("flags a migration from a newer build as degraded (rolled back past a schema change)", async () => {
    const ts = new Date().toISOString();
    await sql`insert into kysely_migration (name, timestamp) values ('9999_future', ${ts})`.execute(
      dbCtx.handle.db
    );
    const app = await build(ticking());
    const body = await health(app);
    expect(body.status).toBe("degraded");
    expect(check(body, "migrations")).toMatchObject({
      status: "degraded",
      message: "1 migration(s) from a newer build",
    });
    await app.close();
  });

  it("flags a stalled job engine as unhealthy and a stopped one as degraded", async () => {
    const stalled = await build(
      fakeRuntime({ isRunning: true, lastTickAt: new Date(Date.now() - 120_000), pollMs: 500 })
    );
    expect(check(await health(stalled), "jobs")).toMatchObject({
      status: "unhealthy",
      message: "job engine stalled",
    });
    await stalled.close();

    const stopped = await build(fakeRuntime({ isRunning: false, lastTickAt: null, pollMs: 500 }));
    expect(check(await health(stopped), "jobs")).toMatchObject({
      status: "degraded",
      message: "job engine not started",
    });
    await stopped.close();

    // a freshly started engine that has not ticked yet is NOT a failure until the grace window passes
    const fresh = await build(fakeRuntime({ isRunning: true, lastTickAt: null, pollMs: 500 }));
    expect(check(await health(fresh), "jobs")).toMatchObject({ status: "healthy" });
    await fresh.close();

    const neverTicked = await build(
      fakeRuntime({ isRunning: true, lastTickAt: null, pollMs: 500 }),
      {
        startedAt: new Date(Date.now() - 600_000),
      }
    );
    expect(check(await health(neverTicked), "jobs")).toMatchObject({
      status: "unhealthy",
      message: "job engine never ticked",
    });
    await neverTicked.close();
  });

  it("flags a missing web bundle when the SPA is served by this process", async () => {
    const app = await build(ticking(), { webDistDir: path.join(tmp, "absent-dist") });
    const body = await health(app);
    expect(body.status).toBe("unhealthy");
    expect(check(body, "web-assets")).toMatchObject({
      status: "unhealthy",
      message: "web bundle missing",
    });
    await app.close();
  });
});

describe("system version — deployment identity", () => {
  it("reports the injected build identity, uptime and schema currency", async () => {
    const sha = "4378cc3b9f0000000000000000000000000000ab";
    const startedAt = new Date(Date.now() - 90_000);
    const app = await build(undefined, {
      buildInfo: {
        version: "0.9.0-rc.2",
        revision: sha,
        buildTime: "2026-09-02T19:57:00.000Z",
        source: "build-file",
      },
      startedAt,
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/system/version" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      version: "0.9.0-rc.2",
      apiVersion: "v1",
      revision: sha,
      revisionSource: "build-file",
      buildTime: "2026-09-02T19:57:00.000Z",
      startedAt: startedAt.toISOString(),
      runtime: {
        dbDriver: "sqlite",
        schemaCurrent: true,
        schemaVersion: Object.keys(migrations).sort().at(-1),
      },
    });
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(90);
    expect(body.runtime.node).toBe(process.version);
    await app.close();
  });
});

describe("job engine liveness evidence", () => {
  it("records the last completed poll while running and reports stopped after stop()", async () => {
    const engine = new JobEngine(dbCtx.handle.db, { pollMs: 20 });
    expect(engine.isRunning).toBe(false);
    expect(engine.lastTickAt).toBeNull();
    await engine.start();
    expect(engine.isRunning).toBe(true);
    // the first iteration completes inside start(); subsequent ticks keep it fresh
    const first = engine.lastTickAt;
    expect(first).not.toBeNull();
    const deadline = Date.now() + 2_000;
    while (engine.lastTickAt === first && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    expect(engine.lastTickAt).not.toBe(first);
    const app = await build({ engine, secretsKeyStatus: () => null } as unknown as Runtime);
    expect(check(await health(app), "jobs")).toMatchObject({ status: "healthy" });
    await engine.stop();
    expect(engine.isRunning).toBe(false);
    expect(check(await health(app), "jobs")).toMatchObject({
      status: "degraded",
      message: "job engine not started",
    });
    await app.close();
  });
});

describe("backup freshness on the version surface (ST105)", () => {
  const version = async () => {
    const app = await build(ticking());
    const res = await app.inject({ method: "GET", url: "/api/v1/system/version" });
    await app.close();
    expect(res.statusCode).toBe(200);
    return res.json().backup as { newestAt: string | null; stale: boolean; drillFailed: boolean };
  };
  const writeBackup = (name: string, createdAt: string) => {
    mkdirSync(path.join(tmp, "backups"), { recursive: true });
    writeFileSync(
      path.join(tmp, "backups", `${name}.manifest.json`),
      JSON.stringify({ appVersion: "x", schemaVersion: "y", createdAt, dbFile: `${name}.db`, sizeBytes: 1, sha256: "0" })
    );
  };

  it("calls a missing backup stale", async () => {
    expect(await version()).toEqual({ newestAt: null, stale: true, drillFailed: false });
  });

  it("calls a fresh backup fine and a two-day-old one stale", async () => {
    const fresh = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    writeBackup("fresh", fresh);
    expect(await version()).toEqual({ newestAt: fresh, stale: false, drillFailed: false });
    rmSync(path.join(tmp, "backups", "fresh.manifest.json"));
    const old = new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString();
    writeBackup("old", old);
    expect((await version()).stale).toBe(true);
  });

  it("reports a failed last restore drill", async () => {
    writeBackup("fresh", new Date().toISOString());
    writeFileSync(
      path.join(tmp, "backups", "restorability.json"),
      JSON.stringify({ lastAttempt: { backupName: "fresh", ok: false, at: new Date().toISOString(), counts: {} }, proofs: {} })
    );
    expect((await version()).drillFailed).toBe(true);
  });
});

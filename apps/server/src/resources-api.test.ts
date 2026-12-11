import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** M31: resource policy API + impact estimate (known/estimated/unknown). */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const api = (method: string, url: string, body?: unknown) => app.inject({ method: method as "GET", url: `/api/v1${url}`, headers: { cookie }, ...(body ? { payload: body as object } : {}) });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-res-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 1000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("resource governance API", () => {
  it("reads defaults, updates + persists the policy, and reflects it in the governor", async () => {
    expect((await api("GET", "/resources/policy")).json().policy.global.maxConcurrent).toBe(5);
    const put = await api("PUT", "/resources/policy", { policy: { global: { maxConcurrent: 8, reservedInteractive: 2 }, keyLimits: { "client:qbit": 3 } } });
    expect(put.statusCode).toBe(200);
    const p = put.json().policy;
    expect(p.global.maxConcurrent).toBe(8);
    expect(p.keyLimits["client:qbit"]).toBe(3);
    // persisted
    expect(runtime.governor.policy().global.reservedInteractive).toBe(2);
  });

  it("impact estimate separates known / estimated / unknown (no fake completion time)", async () => {
    const res = await api("POST", "/resources/impact", { operation: "YouTube channel archive", resourceClass: "net", workload: "archival", itemsDiscovered: 2418, alreadyPresent: 1102, representationsPerItem: 2, avgItemBytes: 500_000_000 });
    const b = res.json();
    expect(b.plannedAcquisitions).toEqual({ value: 1316, confidence: "known" });
    expect(b.storageEstimateBytes.confidence).toBe("estimated");
    expect(b.completionTime.confidence).toBe("unknown");
  });
});

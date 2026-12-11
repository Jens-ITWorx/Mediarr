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
let context: TestDbContext;
let runtime: Runtime;
let directory: string;
let cookie: string;
const put = (policy: unknown, expectedPolicy?: unknown) =>
  app.inject({
    method: "PUT",
    url: "/api/v1/resources/policy",
    headers: { cookie },
    payload: { policy, ...(expectedPolicy ? { expectedPolicy } : {}) },
  });
beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-resource-validation-"));
  context = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: directory,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(context.handle.db, {
    pollMs: 1000,
    dataDir: directory,
    appConfig: { allowPrivateHosts: [] },
  });
  app = await buildApp({
    config,
    dbHandle: context.handle,
    runtime,
    webDistDir: path.join(directory, "no-dist"),
  });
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
  await context.cleanup();
  rmSync(directory, { recursive: true, force: true });
});

describe("resource policy persistence boundary", () => {
  it("rejects anonymous updates", async () => {
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/resources/policy",
          payload: { policy: {} },
        })
      ).statusCode
    ).toBe(401);
  });
  it.each([
    { global: { maxConcurrent: 0 } },
    { global: { maxConcurrent: 257 } },
    { global: { reservedInteractive: 256 } },
    { aging: { promoteAfterSeconds: -1 } },
    { workloads: { enrichment: { concurrency: 1.5 } } },
    { workloads: { unknown: { priority: 1 } } },
    { pools: { cpu: -1 } },
    { keyLimits: { "client:a": "two" } },
    { windows: { heavy: { start: "27:00", end: "03:00", workloads: ["integrity"] } } },
    { windows: { heavy: { start: "03:00", end: "03:00", workloads: ["integrity"] } } },
    {
      windows: {
        heavy: { start: "22:00", end: "03:00", workloads: ["integrity"], timeZone: "Mars/Base" },
      },
    },
    { unexpected: true },
  ])("rejects invalid policy before persistence: %j", async (policy) => {
    const before = JSON.stringify(runtime.governor.policy());
    const row = await context.handle.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "resource.policy")
      .executeTakeFirst();
    expect((await put(policy)).statusCode).toBe(400);
    expect(JSON.stringify(runtime.governor.policy())).toBe(before);
    expect(
      await context.handle.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "resource.policy")
        .executeTakeFirst()
    ).toEqual(row);
  });
  it("deep-merges partial edits without resetting unrelated effective policy and rejects stale editors", async () => {
    const first = await put({
      keyLimits: { "client:qbit": 2 },
      pools: { disk: 1 },
      workloads: { enrichment: { concurrency: 1, priority: 45 } },
    });
    expect(first.statusCode).toBe(200);
    const previous = first.json().policy;
    const second = await put({ global: { maxConcurrent: 6 } }, previous);
    expect(second.statusCode).toBe(200);
    expect(second.json().policy.keyLimits).toEqual({ "client:qbit": 2 });
    expect(second.json().policy.workloads.enrichment).toEqual({ concurrency: 1, priority: 45 });
    expect(second.json().policy.pools.disk).toBe(1);
    expect((await put({ global: { maxConcurrent: 7 } }, previous)).statusCode).toBe(409);
    runtime.governor.setPolicy({});
    await runtime.reloadResourcePolicy();
    expect(runtime.governor.policy().global.maxConcurrent).toBe(6);
  });
  it("creates a missing settings row and enforces the saved key limit in admission", async () => {
    await context.handle.db
      .deleteFrom("app_settings")
      .where("key", "=", "resource.policy")
      .execute();
    expect((await put({ keyLimits: { "client:blocked": 0 } })).statusCode).toBe(200);
    const decision = await runtime.governor.admit({
      type: "downloads.poll",
      workload: null,
      payload: JSON.stringify({ clientId: "blocked" }),
      queued_at: new Date().toISOString(),
    });
    expect(decision.admit).toBe(false);
    expect(decision.reason).toContain("client:blocked limit reached");
  });
  it("removes caps and overnight windows explicitly, preserving removal after reload and later edits", async () => {
    const configured = await put({
      workloads: { archival: { concurrency: 0 } },
      pools: { disk: 0 },
      keyLimits: { "provider:fixture": 0 },
      windows: { heavy: { start: "22:00", end: "06:00", workloads: ["archival"] } },
    });
    expect(configured.statusCode).toBe(200);
    const removed = await put(
      {
        workloads: { archival: { concurrency: null } },
        pools: { disk: null },
        keyLimits: { "provider:fixture": null, "client:blocked": null },
        windows: {},
      },
      configured.json().policy
    );
    expect(removed.statusCode).toBe(200);
    expect(removed.json().policy.workloads.archival).toEqual({ priority: 30 });
    expect(removed.json().policy.pools).toEqual({});
    expect(removed.json().policy.windows).toEqual({});
    expect(removed.json().policy.keyLimits["provider:fixture"]).toBeUndefined();
    runtime.governor.setPolicy({});
    await runtime.reloadResourcePolicy();
    expect(runtime.governor.policy().workloads.archival.concurrency).toBeUndefined();
    expect(
      (await put({ aging: { promoteAfterSeconds: 120 } }, removed.json().policy)).statusCode
    ).toBe(200);
    expect(runtime.governor.policy().workloads.archival.concurrency).toBeUndefined();
    const admission = await runtime.governor.admit(
      {
        type: "creator.acquire",
        workload: null,
        payload: JSON.stringify({ provider: "fixture" }),
        queued_at: new Date().toISOString(),
      },
      new Date("2026-09-09T12:00:00")
    );
    expect(admission.admit).toBe(true);
  });
  it("can replace all 200 resource keys without allowing more than 200 effective keys", async () => {
    const removeExisting = Object.fromEntries(Object.keys(runtime.governor.policy().keyLimits).map((key) => [key, null]));
    const oldKeys = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`client:old-${i}`, 1]));
    expect((await put({ keyLimits: { ...removeExisting, ...oldKeys } })).statusCode).toBe(200);
    const replacement = { ...Object.fromEntries(Object.keys(oldKeys).map((key) => [key, null])), ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`client:new-${i}`, 2])) };
    const saved = await put({ keyLimits: replacement });
    expect(saved.statusCode).toBe(200);
    expect(Object.keys(saved.json().policy.keyLimits)).toHaveLength(200);
    expect((await put({ keyLimits: { "client:one-too-many": 1 } })).statusCode).toBe(400);
  });
});

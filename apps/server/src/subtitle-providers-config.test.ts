import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Master TODO 181 — operators can enable, prioritise and key the described subtitle providers. */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-subprov-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const put = (key: string, payload: Record<string, unknown>) =>
  app.inject({
    method: "PUT",
    url: `/api/v1/subtitles/providers/${key}`,
    headers: { cookie },
    payload,
  });
const list = async () => {
  const response = await app.inject({ url: "/api/v1/subtitles/providers", headers: { cookie } });
  return (
    response.json() as {
      providers: { key: string; enabled: boolean; priority: number; credentialPresent: boolean }[];
    }
  ).providers;
};

it("enables a keyless provider and refuses a keyed one without its key", async () => {
  expect((await put("podnapisi", { enabled: true, priority: 5 })).statusCode).toBe(200);
  expect((await list()).find((p) => p.key === "podnapisi")).toMatchObject({
    enabled: true,
    priority: 5,
    credentialPresent: false,
  });

  const refused = await put("opensubtitles", { enabled: true, priority: 0 });
  expect(refused.statusCode).toBe(400);
  expect(refused.json().message).toMatch(/needs an API key/);

  const keyed = await put("opensubtitles", { enabled: true, priority: 0, apiKey: "test-key-1" });
  expect(keyed.statusCode, keyed.body).toBe(200);
  // the key is never echoed back
  expect(keyed.body).not.toContain("test-key-1");
  expect(JSON.stringify(await list())).not.toContain("test-key-1");
  expect((await list()).find((p) => p.key === "opensubtitles")).toMatchObject({
    enabled: true,
    credentialPresent: true,
  });

  // re-saving without a key keeps it; an empty key clears it and the provider cannot stay enabled
  expect((await put("opensubtitles", { enabled: true, priority: 1 })).statusCode).toBe(200);
  expect((await put("opensubtitles", { enabled: true, priority: 1, apiKey: "" })).statusCode).toBe(
    400
  );
  expect((await put("opensubtitles", { enabled: false, priority: 1, apiKey: "" })).statusCode).toBe(
    200
  );
  expect((await list()).find((p) => p.key === "opensubtitles")).toMatchObject({
    enabled: false,
    credentialPresent: false,
  });
});

it("rejects unknown providers and is closed while observe mode is on", async () => {
  expect((await put("nope", { enabled: true, priority: 1 })).statusCode).toBe(404);
  await runtime.mode.setObserve(true);
  const denied = await put("gestdown", { enabled: true, priority: 1 });
  expect([403, 503]).toContain(denied.statusCode);
  await runtime.mode.setObserve(false);
  expect((await list()).find((p) => p.key === "gestdown")?.enabled).toBe(false);
});

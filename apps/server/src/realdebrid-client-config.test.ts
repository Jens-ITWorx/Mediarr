import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Master TODO 99 — a Real-Debrid client is configured without host/port, with a local fetch folder. */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-rdclient-"));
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

const create = (payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/api/v1/download-clients", headers: { cookie }, payload });

it("accepts a Real-Debrid client with an absolute download folder and no host", async () => {
  const list = await app.inject({ url: "/api/v1/download-clients", headers: { cookie } });
  const kinds = (list.json() as { supportedKinds: { kind: string }[] }).supportedKinds.map(
    (k) => k.kind
  );
  expect(kinds).toContain("realdebrid");
  const bad = await create({
    name: "RD",
    kind: "realdebrid",
    enabled: true,
    priority: 1,
    apiKey: "rd-test-token",
    settings: { downloadDir: "relative" },
  });
  expect(bad.statusCode).toBe(400);
  const ok = await create({
    name: "RD",
    kind: "realdebrid",
    enabled: true,
    priority: 1,
    host: null,
    port: null,
    apiKey: "rd-test-token",
    settings: { downloadDir: path.join(tmp, "debrid") },
  });
  expect(ok.statusCode, ok.body).toBeLessThan(300);
  expect(ok.body).not.toContain("rd-test-token");
});

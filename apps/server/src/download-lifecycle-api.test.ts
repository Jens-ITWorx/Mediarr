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
let tempDir: string;
let cookie: string;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "mediarr-download-lifecycle-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tempDir,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tempDir });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tempDir, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;

  for (const [id, resourceRef, status] of [
    ["selected-only-intent", "movie:one", "dispatch_unknown"],
    ["client-confirmed", "movie:two", "sent"],
  ] as const) {
    await dbCtx.handle.db
      .insertInto("grabs")
      .values({
        id,
        release_title: `Release ${id}`,
        resource_ref: resourceRef,
        indexer_id: null,
        download_client_id: null,
        external_client_job_id: null,
        status,
        grabbed_at: "2026-09-26T12:00:00.000Z",
        completed_at: null,
        import_plan_id: null,
        correlation_id: id,
        failure_reason:
          status === "dispatch_unknown"
            ? "dispatch_unknown: https://provider.example/download?apikey=SECRET_SENTINEL"
            : null,
      })
      .execute();
  }
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("GET /downloads per-resource lifecycle evidence", () => {
  it("filters before limiting and preserves the actual client state", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/downloads?resourceRef=movie%3Atwo&limit=1",
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().downloads).toEqual([
      expect.objectContaining({ id: "client-confirmed", resourceRef: "movie:two", status: "sent" }),
    ]);
  });

  it("does not turn an unknown dispatch into a confirmed client grab", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/downloads?resourceRef=movie%3Aone",
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().downloads).toEqual([
      expect.objectContaining({ id: "selected-only-intent", status: "dispatch_unknown" }),
    ]);
    expect(response.body).not.toContain("SECRET_SENTINEL");
  });

  it("rejects an empty resource filter", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/downloads?resourceRef=%20",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(400);
  });
});

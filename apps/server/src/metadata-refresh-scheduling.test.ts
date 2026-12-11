import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let context: TestDbContext;
let runtime: Runtime;
let app: FastifyInstance;
let dataDir: string;
let cookie: string;
let movieId: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mediarr-refresh-scheduling-"));
  context = await createSqliteTestDb();
  runtime = createRuntime(context.handle.db, { pollMs: 100, dataDir });
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: dataDir,
    MEDIARR_LOG_LEVEL: "error",
  });
  app = await buildApp({
    config,
    dbHandle: context.handle,
    runtime,
    webDistDir: path.join(dataDir, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  movieId = await new MovieRepository(context.handle.db).create({
    title: "Needs metadata",
    year: 2020,
  });
});

afterAll(async () => {
  await app.close();
  await context.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("metadata refresh scheduling receipts", () => {
  const refresh = async () =>
    app.inject({ method: "POST", url: "/api/v1/library/refresh-metadata", headers: { cookie } });

  it("reports a rejected registration as failed without claiming a queued job", async () => {
    const rejected = vi
      .spyOn(runtime.engine, "enqueueWithOutcome")
      .mockRejectedValueOnce(new Error("fixture registration failure"));
    try {
      const response = await refresh();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ queued: 0, reused: 0, failed: 1 });
      expect(
        await context.handle.db
          .selectFrom("jobs")
          .select("id")
          .where("type", "=", "library.enrich")
          .execute()
      ).toEqual([]);
    } finally {
      rejected.mockRestore();
    }
  });

  it("counts one new durable job and then a reuse separately", async () => {
    const first = await refresh();
    expect(first.json()).toMatchObject({ queued: 1, reused: 0, failed: 0 });
    const second = await refresh();
    expect(second.json()).toMatchObject({ queued: 0, reused: 1, failed: 0 });
    const jobs = await context.handle.db
      .selectFrom("jobs")
      .select(["id", "resource_ref"])
      .where("type", "=", "library.enrich")
      .execute();
    expect(jobs).toMatchObject([{ resource_ref: `movie:${movieId}` }]);
  });
});

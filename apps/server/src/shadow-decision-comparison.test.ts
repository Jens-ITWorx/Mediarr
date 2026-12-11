import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { ensureDefaultRepresentations } from "./services/representations.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let donor: Server;
let donorUrl: string;
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let compatKey: string;

beforeAll(async () => {
  donor = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.headers["x-api-key"] !== "donor-secret") {
      res.statusCode = 401;
      return res.end();
    }
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/v3/system/status") return res.end(JSON.stringify({ version: "6.0.0" }));
    if (url.pathname === "/api/v3/movie") {
      return res.end(JSON.stringify([{ id: 7, tmdbId: 603, title: "The Matrix" }]));
    }
    if (url.pathname === "/api/v3/history") {
      return res.end(
        JSON.stringify({
          records: [
            {
              id: 9001,
              movieId: 7,
              sourceTitle: "The.Matrix.1999.1080p.BluRay-GROUP",
              quality: { quality: { name: "Bluray-1080p" } },
              date: "2026-09-15T10:00:00Z",
              eventType: "grabbed",
              data: {
                indexer: "Donor Indexer",
                releaseGroup: "GROUP",
                downloadUrl: "https://secret.invalid/download?id=42",
              },
            },
          ],
        })
      );
    }
    res.statusCode = 404;
    return res.end();
  });
  await new Promise<void>((resolve) => donor.listen(0, "127.0.0.1", resolve));
  const donorAddress = donor.address();
  donorUrl = `http://127.0.0.1:${typeof donorAddress === "object" && donorAddress ? donorAddress.port : 0}`;

  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-shadow-compare-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await ensureDefaultPolicies(dbCtx.handle.db);
  await ensureDefaultRepresentations(dbCtx.handle.db, runtime.libraryRoots);

  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  const token = await app.inject({
    method: "POST",
    url: "/api/v1/tokens",
    headers: { cookie },
    payload: { name: "shadow-fixture", scopes: ["compat:radarr"] },
  });
  compatKey = token.json().token as string;

  const addMovie = await app.inject({
    method: "POST",
    url: "/compat/radarr/api/v3/movie",
    headers: { "x-api-key": compatKey },
    payload: { title: "The Matrix", year: 1999, tmdbId: 603 },
  });
  expect(addMovie.statusCode, addMovie.body).toBe(201);

  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value: "1", updated_at: nowIso() })
    )
    .execute();
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  await new Promise<void>((resolve) => donor.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
});

describe("Shadow donor decision comparison", () => {
  it("runs under Observe, persists secret-free evidence, and never acquires", async () => {
    const grabsBefore = Number(
      (
        await dbCtx.handle.db
          .selectFrom("grabs")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .executeTakeFirstOrThrow()
      ).n
    );
    const jobsBefore = Number(
      (
        await dbCtx.handle.db
          .selectFrom("jobs")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .executeTakeFirstOrThrow()
      ).n
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/migration/shadow/compare",
      headers: { cookie },
      payload: { app: "radarr", url: donorUrl, apiKey: "donor-secret", limit: 1 },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    expect(body.report.compared).toBe(1);
    expect(body.report.items[0].resourceRef).toMatch(/^movie:/);
    expect(body.report.items[0].donorReleaseTitle).toBe("The.Matrix.1999.1080p.BluRay-GROUP");
    // This isolated fixture has no configured indexers, so the honest result is no current candidate.
    expect(body.report.items[0].status).toBe("mediarr_no_candidate");

    const stored = await dbCtx.handle.db
      .selectFrom("migration_reports")
      .select(["mode", "plan"])
      .where("id", "=", body.reportId)
      .executeTakeFirstOrThrow();
    expect(stored.mode).toBe("shadow-decision-comparison");
    expect(stored.plan).not.toContain("donor-secret");
    expect(stored.plan).not.toContain("secret.invalid");
    expect(stored.plan).not.toContain("downloadUrl");

    const grabsAfter = Number(
      (
        await dbCtx.handle.db
          .selectFrom("grabs")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .executeTakeFirstOrThrow()
      ).n
    );
    const jobsAfter = Number(
      (
        await dbCtx.handle.db
          .selectFrom("jobs")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .executeTakeFirstOrThrow()
      ).n
    );
    expect(grabsAfter).toBe(grabsBefore);
    expect(jobsAfter).toBe(jobsBefore);
  });

  it("refuses comparison outside Observe/Shadow instead of silently acting as a cutover path", async () => {
    await dbCtx.handle.db
      .updateTable("app_settings")
      .set({ value: "0", updated_at: nowIso() })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/migration/shadow/compare",
        headers: { cookie },
        payload: { app: "radarr", url: donorUrl, apiKey: "donor-secret", limit: 1 },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().message).toContain("Observe or Shadow");
    } finally {
      await dbCtx.handle.db
        .updateTable("app_settings")
        .set({ value: "1", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
    }
  });
});

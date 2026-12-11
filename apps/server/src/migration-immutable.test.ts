import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import SqliteDatabase from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * R7 — immutable migration preview/apply. Apply rebuilds the plan from the source and executes it
 * ONLY when it still matches the previewed plan hash. If the donor drifted between preview and apply,
 * apply is refused; apply can never silently execute a plan the operator did not review.
 */
const donorSchemaPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../fixtures/aonarr-test-schema.sql"
);

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let donorPath: string;
let cookie: string;

function newDonor(rows: number): void {
  rmSync(donorPath, { force: true }); // start from a fresh donor db each time
  const donor = new SqliteDatabase(donorPath);
  donor.exec(readFileSync(donorSchemaPath, "utf8"));
  for (let i = 1; i <= rows; i++) {
    donor
      .prepare(
        `INSERT INTO media_items (id, type, title, sort_title, year, external_ids, monitored, has_file, quality, status) VALUES (?, 'movie', ?, ?, 2000, ?, 1, 1, 'Bluray-1080p', 'released')`
      )
      .run(i, `Movie ${i}`, `movie ${i}`, `{"tmdb":"${1000 + i}"}`);
  }
  donor.close();
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-r7-"));
  donorPath = path.join(tmp, "aonarr.db");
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
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("immutable donor apply", () => {
  it("preview records a plan hash and a matching apply succeeds", async () => {
    newDonor(1);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/migration/aonarr/preview",
      headers: { cookie },
      payload: { sqlitePath: donorPath },
    });
    expect(preview.statusCode).toBe(200);
    const reportId = (preview.json() as { reportId: string }).reportId;
    const stored = await dbCtx.handle.db
      .selectFrom("migration_reports")
      .select(["plan_hash", "mode"])
      .where("id", "=", reportId)
      .executeTakeFirstOrThrow();
    expect(stored.mode).toBe("preview");
    expect(stored.plan_hash).toBeTruthy();

    const apply = await app.inject({
      method: "POST",
      url: "/api/v1/migration/aonarr/apply",
      headers: { cookie },
      payload: { reportId },
    });
    expect(apply.statusCode).toBe(200);
    expect((apply.json() as { previewReportId: string }).previewReportId).toBe(reportId);
    expect((apply.json() as { result: { created: number } }).result.created).toBeGreaterThan(0);
  });

  it("refuses to apply when the donor drifted since preview (409)", async () => {
    newDonor(1);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/migration/aonarr/preview",
      headers: { cookie },
      payload: { sqlitePath: donorPath },
    });
    const reportId = (preview.json() as { reportId: string }).reportId;

    // the donor changes between preview and apply — apply must NOT execute the drifted plan
    newDonor(3);
    const apply = await app.inject({
      method: "POST",
      url: "/api/v1/migration/aonarr/apply",
      headers: { cookie },
      payload: { reportId },
    });
    expect(apply.statusCode).toBe(409);
    expect(apply.body).toContain("re-preview");
  });

  it("rejects an unknown report id (404) and a non-preview report (400)", async () => {
    const unknown = await app.inject({
      method: "POST",
      url: "/api/v1/migration/aonarr/apply",
      headers: { cookie },
      payload: { reportId: "does-not-exist" },
    });
    expect(unknown.statusCode).toBe(404);

    // an apply report cannot itself be used as the immutable preview reference
    newDonor(1);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/migration/aonarr/preview",
      headers: { cookie },
      payload: { sqlitePath: donorPath },
    });
    const previewId = (preview.json() as { reportId: string }).reportId;
    const applyRes = await app.inject({
      method: "POST",
      url: "/api/v1/migration/aonarr/apply",
      headers: { cookie },
      payload: { reportId: previewId },
    });
    const applyId = (applyRes.json() as { reportId: string }).reportId;
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/migration/aonarr/apply",
      headers: { cookie },
      payload: { reportId: applyId },
    });
    expect(bad.statusCode).toBe(400);
  });
});

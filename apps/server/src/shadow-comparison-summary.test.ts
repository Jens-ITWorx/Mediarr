import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  parseComparisonResult,
  summarizeShadowComparisons,
} from "./services/shadowComparisonSummary.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

const DAY = 86_400_000;

async function insertReport(
  sourceApp: string,
  createdAt: Date,
  result: string | null,
  mode = "shadow-decision-comparison"
): Promise<void> {
  await dbCtx.handle.db
    .insertInto("migration_reports")
    .values({
      id: randomUUID(),
      source_app: sourceApp,
      source_version: "6.0.0",
      source_location: "http://donor.invalid",
      mode: mode as never,
      plan: JSON.stringify({ items: [{ itemTitle: "Private title" }] }),
      result,
      created_at: createdAt.toISOString(),
      plan_hash: null,
    })
    .execute();
}

const result = (compared: number, same: number, different: number) =>
  JSON.stringify({ compared, counts: { same_release: same, different_release: different } });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-shadow-summary-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("parseComparisonResult", () => {
  it("reads stored counts and refuses malformed or impossible ones", () => {
    expect(parseComparisonResult(result(5, 3, 1))).toEqual({ compared: 5, same: 3, different: 1 });
    expect(parseComparisonResult(null)).toBeNull();
    expect(parseComparisonResult("not json")).toBeNull();
    expect(parseComparisonResult(JSON.stringify({ compared: 2 }))).toBeNull();
    expect(parseComparisonResult(result(1, 2, 0))).toBeNull();
    expect(parseComparisonResult(result(3, -1, 0))).toBeNull();
    expect(parseComparisonResult(JSON.stringify({ compared: "3", counts: { same_release: 1, different_release: 0 } }))).toBeNull();
  });
});

describe("GET /migration/shadow/summary", () => {
  it("requires a signed-in admin", async () => {
    const response = await app.inject({ method: "GET", url: "/api/v1/migration/shadow/summary" });
    expect(response.statusCode).toBe(401);
  });

  it("says never compared as null, not as zero differences", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/migration/shadow/summary",
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    expect(body.windowDays).toBe(7);
    expect(body.truncated).toBe(false);
    expect(body.domains.map((entry: { domain: string; app: string }) => [entry.domain, entry.app])).toEqual([
      ["movie", "radarr"],
      ["series", "sonarr"],
    ]);
    for (const entry of body.domains) {
      expect(entry.lastComparedAt).toBeNull();
      expect(entry.reports).toBe(0);
    }
  });

  it("sums this week's reports per domain and keeps the newest timestamp of any age", async () => {
    const now = new Date("2026-11-09T12:00:00.000Z");
    await insertReport("radarr", new Date(now.getTime() - 1 * DAY), result(4, 3, 1));
    await insertReport("radarr", new Date(now.getTime() - 2 * DAY), result(5, 2, 2));
    // outside the window: no counts, but the series age still comes from it
    await insertReport("radarr", new Date(now.getTime() - 9 * DAY), result(9, 0, 9));
    await insertReport("sonarr", new Date(now.getTime() - 20 * DAY), result(3, 3, 0));
    // a malformed report is counted as unreadable, never as agreement
    await insertReport("radarr", new Date(now.getTime() - 3 * DAY), "{broken");
    // other report kinds and other donors are ignored
    await insertReport("radarr", new Date(now.getTime() - 1 * DAY), result(7, 7, 0), "apply");
    await insertReport("lidarr", new Date(now.getTime() - 1 * DAY), result(7, 7, 0));

    const summary = await summarizeShadowComparisons(dbCtx.handle.db, now);
    expect(summary.since).toBe("2026-11-02T12:00:00.000Z");
    const movie = summary.domains.find((entry) => entry.domain === "movie")!;
    expect(movie).toMatchObject({
      reports: 2,
      compared: 9,
      same: 5,
      different: 3,
      other: 1,
      unreadable: 1,
      lastComparedAt: new Date(now.getTime() - 1 * DAY).toISOString(),
    });
    const series = summary.domains.find((entry) => entry.domain === "series")!;
    expect(series).toMatchObject({
      reports: 0,
      compared: 0,
      same: 0,
      different: 0,
      lastComparedAt: new Date(now.getTime() - 20 * DAY).toISOString(),
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/migration/shadow/summary",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    // the aggregate never exposes report plans (titles stay inside the report)
    expect(response.body).not.toContain("Private title");
  });
});

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { reportItems, shadowDecisionsForTitle, titleDecision } from "./services/shadowTitleDecisions.js";

let dbCtx: TestDbContext;
const MOVIE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

async function insertReport(app: string, createdAt: string, items: unknown[] | string): Promise<void> {
  await dbCtx.handle.db
    .insertInto("migration_reports")
    .values({
      id: randomUUID(),
      source_app: app,
      source_version: "5.0.0",
      source_location: "http://donor.invalid",
      mode: "shadow-decision-comparison" as never,
      plan: typeof items === "string" ? items : JSON.stringify({ items }),
      result: null,
      created_at: createdAt,
      plan_hash: null,
    })
    .execute();
}

beforeAll(async () => {
  dbCtx = await createSqliteTestDb();
  await insertReport("radarr", "2026-11-01T10:00:00.000Z", [
    {
      resourceRef: `movie:${MOVIE}`,
      status: "different_release",
      reason: "Mediarr preferred a higher format score.",
      occurredAt: "2026-10-31T22:00:00.000Z",
      itemTitle: "Dune",
      donorReleaseTitle: "Dune.2021.1080p.WEB-DL",
      mediarr: { winnerTitle: "Dune.2021.2160p.WEB-DL", winnerQuality: "WEBDL-2160p" },
    },
    { resourceRef: `movie:${OTHER}`, status: "same_release", mediarr: null },
  ]);
  await insertReport("radarr", "2026-11-02T10:00:00.000Z", "{not json");
  await insertReport("sonarr", "2026-11-02T10:00:00.000Z", [{ resourceRef: `movie:${MOVIE}`, status: "same_release" }]);
});

afterAll(async () => {
  await dbCtx.cleanup();
});

describe("SN116 shadow decisions for one title", () => {
  it("reads only this movie's saved comparisons, newest report first", async () => {
    const result = await shadowDecisionsForTitle(dbCtx.handle.db, `movie:${MOVIE}`);
    expect(result.truncated).toBe(false);
    expect(result.reportsRead).toBe(2);
    expect(result.decisions).toEqual([
      {
        comparedAt: "2026-11-01T10:00:00.000Z",
        occurredAt: "2026-10-31T22:00:00.000Z",
        itemTitle: "Dune",
        status: "different_release",
        reason: "Mediarr preferred a higher format score.",
        mediarrRelease: "Dune.2021.2160p.WEB-DL",
        mediarrQuality: "WEBDL-2160p",
        donorRelease: "Dune.2021.1080p.WEB-DL",
      },
    ]);
  });

  it("a title never compared answers with an empty list, not a guess", async () => {
    const result = await shadowDecisionsForTitle(dbCtx.handle.db, `movie:33333333-3333-4333-8333-333333333333`);
    expect(result.decisions).toEqual([]);
  });

  it("malformed plans and items without a status yield nothing", () => {
    expect(reportItems("{")).toEqual([]);
    expect(reportItems(JSON.stringify({ items: "x" }))).toEqual([]);
    expect(titleDecision({ resourceRef: "movie:x" }, "2026-11-01T00:00:00.000Z")).toBeNull();
  });
});

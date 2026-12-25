import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ComicRepository } from "@mediarr/comics";
import type { Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  COMIC_UNDATED_ANNOUNCEMENT_GRACE_DAYS,
  collectHuntTargets,
  comicIssueReleasedForHunt,
} from "./services/huntDomainScanners.js";
import { ensureDefaultPolicies } from "./services/policy.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("comicIssueReleasedForHunt", () => {
  const issue = (over: Partial<Parameters<typeof comicIssueReleasedForHunt>[0]> = {}) => ({
    storeDate: null,
    coverDate: null,
    createdAt: iso(NOW - DAY),
    seriesFirstSeenAt: iso(NOW - 90 * DAY),
    ...over,
  });

  it("never searches before a known store date and always after it", () => {
    expect(comicIssueReleasedForHunt(issue({ storeDate: "2026-12-31" }), NOW)).toBe(false);
    expect(comicIssueReleasedForHunt(issue({ storeDate: "2026-12-24" }), NOW)).toBe(true);
    // a dated issue is never held by the announcement window
    expect(comicIssueReleasedForHunt(issue({ storeDate: "2026-12-01", createdAt: iso(NOW) }), NOW)).toBe(true);
  });

  it("treats a past cover date as released when the store date is unknown", () => {
    expect(comicIssueReleasedForHunt(issue({ coverDate: "2026-11-01" }), NOW)).toBe(true);
  });

  it("holds an undated issue announced within the grace window, then searches it", () => {
    expect(comicIssueReleasedForHunt(issue({ createdAt: iso(NOW - 2 * DAY) }), NOW)).toBe(false);
    expect(
      comicIssueReleasedForHunt(
        issue({ createdAt: iso(NOW - (COMIC_UNDATED_ANNOUNCEMENT_GRACE_DAYS + 1) * DAY) }),
        NOW
      )
    ).toBe(true);
  });

  it("searches the undated back catalogue found with the series right away", () => {
    expect(
      comicIssueReleasedForHunt(
        issue({ createdAt: iso(NOW - DAY), seriesFirstSeenAt: iso(NOW - DAY - 60_000) }),
        NOW
      )
    ).toBe(true);
  });
});

describe("comic Hunt targets skip unreleased issues", () => {
  let ctx: TestDbContext;
  let db: Db;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    db = ctx.handle.db;
    await ensureDefaultPolicies(db);
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("lists released and back-catalogue issues but not future or freshly announced ones", async () => {
    const comics = new ComicRepository(db);
    const series = await comics.createSeries({ title: "Release Date Fixture", monitored: true });
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const future = new Date(now + 14 * DAY).toISOString().slice(0, 10);
    const past = new Date(now - 14 * DAY).toISOString().slice(0, 10);
    const add = async (identifier: string, storeDate: string | null, createdAt: number) => {
      const id = await comics.upsertIssue(series, { issueIdentifier: identifier, storeDate, monitored: true });
      await db.updateTable("comic_issues").set({ created_at: iso(createdAt) }).where("identity_id", "=", id).execute();
      return id;
    };
    const backCatalogue = await add("1", null, now - 120 * DAY);
    const released = await add("2", past, now - 120 * DAY);
    const releasedToday = await add("3", today, now - 40 * DAY);
    const upcoming = await add("4", future, now - 40 * DAY);
    const announced = await add("5", null, now - 3 * DAY);
    const graceOver = await add("6", null, now - (COMIC_UNDATED_ANNOUNCEMENT_GRACE_DAYS + 2) * DAY);

    const page = await collectHuntTargets(db, { type: "missing", domain: "comics" }, null, 50);
    const refs = page.targets.map((target) => target.resourceRef).sort();
    expect(refs).toEqual(
      [backCatalogue, released, releasedToday, graceOver].map((id) => `comic-issue:${id}`).sort()
    );
    expect(refs).not.toContain(`comic-issue:${upcoming}`);
    expect(refs).not.toContain(`comic-issue:${announced}`);
  });
});

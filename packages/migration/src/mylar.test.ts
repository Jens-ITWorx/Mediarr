import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { applyPlan } from "./apply.js";
import { issueMonitored, planFromMylar, readMylarSnapshot, seriesStatus } from "./mylar.js";

/**
 * P1D slice 1 — Mylar3 → Mediarr comics. Fixture shapes mirror the live Mylar 3 API observed on
 * 2026-09-02 (`getIndex` rows and `getComic` issues/annuals with `status`). The migration imports
 * identities (ComicVine aliases), monitoring derived from Mylar's issue status, and the donor's own
 * status tally as evidence; it never invents files (Mylar's API has no file locations).
 */

const INDEX = [
  {
    id: "6306",
    name: "100 Bullets",
    imageURL: "https://img/6306.jpg",
    status: "Active",
    publisher: "DC Comics",
    publishYear: "August 1999 - June 2009",
    year: "1999",
    latestIssue: "100",
    totalIssues: 100,
    detailsURL: "https://comicvine.gamespot.com/100-bullets/4050-6306/",
    alternateSearch: null,
  },
  {
    id: "7777",
    name: "Ended Book",
    imageURL: null,
    status: "Ended",
    publisher: "Image",
    publishYear: "2010",
    year: "2010",
    latestIssue: "3",
    totalIssues: 3,
  },
  { id: "9999", name: "Broken Book", status: "Active", publisher: null, year: null },
];
const COMICS: Record<string, unknown> = {
  "6306": {
    comic: [INDEX[0]],
    issues: [
      {
        id: "155493",
        name: '"100 Bullets" Finale',
        number: "100",
        releaseDate: "2009-04-15",
        issueDate: "2009-06-30",
        status: "Downloaded",
        comicName: "100 Bullets",
      },
      {
        id: "155400",
        name: "Issue 99",
        number: "99",
        releaseDate: "2009-03-15",
        issueDate: "2009-05-30",
        status: "Wanted",
        comicName: "100 Bullets",
      },
      {
        id: "155300",
        name: "Issue 98",
        number: "98",
        releaseDate: null,
        issueDate: "2009-04-30",
        status: "Skipped",
        comicName: "100 Bullets",
      },
      {
        id: "155200",
        name: "Issue 97.5",
        number: "97.5",
        releaseDate: null,
        issueDate: null,
        status: "Snatched",
        comicName: "100 Bullets",
      },
    ],
    annuals: [
      {
        id: "200001",
        name: "Annual One",
        number: "1",
        releaseDate: null,
        issueDate: "2001-01-01",
        status: "Downloaded",
        comicName: "100 Bullets",
      },
    ],
  },
  "7777": {
    comic: [INDEX[1]],
    issues: [
      { id: "1", number: "1", status: "Ignored" },
      { id: "2", number: "2", status: "Downloaded" },
      { id: "3", number: "3", status: "Archived" },
    ],
    annuals: [],
  },
};

let server: Server;
let baseUrl: string;
let calls: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    calls.push(
      `${url.searchParams.get("cmd")}${url.searchParams.get("id") ? `:${url.searchParams.get("id")}` : ""}`
    );
    res.setHeader("content-type", "application/json");
    if (url.pathname !== "/api" || url.searchParams.get("apikey") !== "mylar-key") {
      return res.end(
        JSON.stringify({ success: false, error: { code: 401, message: "Incorrect API key" } })
      );
    }
    const cmd = url.searchParams.get("cmd");
    if (cmd === "getVersion")
      return res.end(JSON.stringify({ success: true, data: { version: "v0.8.2" } }));
    if (cmd === "getIndex") return res.end(JSON.stringify({ success: true, data: INDEX }));
    if (cmd === "getComic") {
      const id = url.searchParams.get("id")!;
      if (id === "9999")
        return res.end(JSON.stringify({ success: false, error: { code: 500, message: "boom" } }));
      return res.end(JSON.stringify({ success: true, data: COMICS[id] }));
    }
    return res.end(JSON.stringify({ success: false, error: { message: "unknown cmd" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], timeoutMs: 5_000 });
let dbCtx: TestDbContext;
beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
  calls = [];
});

describe("readMylarSnapshot", () => {
  it("reads the index and one getComic per series, tolerating a failing series", async () => {
    const snap = await readMylarSnapshot(http, { url: baseUrl, apiKey: "mylar-key" });
    expect(snap.source).toEqual({ app: "mylar", version: "v0.8.2", location: baseUrl });
    expect(snap.series.map((s) => [s.comicVineId, s.name, s.issues.length])).toEqual([
      ["6306", "100 Bullets", 5],
      ["7777", "Ended Book", 3],
      ["9999", "Broken Book", 0],
    ]);
    const bullets = snap.series[0]!;
    expect(bullets).toMatchObject({
      publisher: "DC Comics",
      year: 1999,
      status: "Active",
      totalIssues: 100,
      coverUrl: "https://img/6306.jpg",
    });
    expect(bullets.issues.find((i) => i.annual)).toMatchObject({
      number: "1",
      status: "Downloaded",
    });
    expect(calls.filter((c) => c.startsWith("getComic"))).toHaveLength(3);
  });

  it("surfaces an authentication failure instead of an empty library", async () => {
    await expect(readMylarSnapshot(http, { url: baseUrl, apiKey: "wrong" })).rejects.toThrow(
      /Incorrect API key/
    );
  });
});

describe("planFromMylar + applyPlan", () => {
  it("maps status to monitoring, keeps donor counts as evidence, and applies idempotently", async () => {
    expect(issueMonitored("Downloaded")).toBe(true);
    expect(issueMonitored("Wanted")).toBe(true);
    expect(issueMonitored("Snatched")).toBe(true);
    expect(issueMonitored("Skipped")).toBe(false);
    expect(issueMonitored("Ignored")).toBe(false);
    expect(seriesStatus("Active")).toBe("ongoing");
    expect(seriesStatus("Ended")).toBe("ended");

    const snap = await readMylarSnapshot(http, { url: baseUrl, apiKey: "mylar-key" });
    const plan = await planFromMylar(dbCtx.handle.db, snap);
    expect(plan.items.map((i) => [i.kind, i.name, i.action])).toEqual([
      ["comic-series", "100 Bullets", "create"],
      ["comic-series", "Ended Book", "create"],
      ["comic-series", "Broken Book", "create"],
    ]);
    expect(plan.items[0]!.detail).toContain("2 downloaded");
    expect(plan.items[0]!.detail).toContain("1 wanted");
    expect(plan.unsupported).toEqual([
      { area: "comic-series", name: "Broken Book", reason: expect.stringContaining("no issues") },
    ]);
    expect(JSON.stringify(plan)).not.toContain("mylar-key");

    const result = await applyPlan(dbCtx.handle.db, plan);
    expect(result).toMatchObject({ created: 3, skipped: 0, failed: [] });
    expect(result.counts["comic-series"]).toEqual({ planned: 3, applied: 3 });

    const db = dbCtx.handle.db;
    const series = await db
      .selectFrom("comic_series")
      .select(["identity_id", "title", "publisher", "start_year", "status", "total_issues"])
      .orderBy("title")
      .execute();
    expect(
      series.map((s) => [s.title, s.publisher, s.start_year, s.status, s.total_issues])
    ).toEqual([
      ["100 Bullets", "DC Comics", 1999, "ongoing", 100],
      ["Broken Book", null, null, "ongoing", null],
      ["Ended Book", "Image", 2010, "ended", 3],
    ]);
    const bullets = series.find((s) => s.title === "100 Bullets")!;
    const issues = await db
      .selectFrom("comic_issues")
      .select(["issue_identifier", "monitored", "edition_type", "cover_date"])
      .where("series_identity_id", "=", bullets.identity_id)
      .orderBy("issue_sort_key")
      .execute();
    expect(issues).toEqual([
      { issue_identifier: "97.5", monitored: 1, edition_type: "single", cover_date: null },
      { issue_identifier: "98", monitored: 0, edition_type: "single", cover_date: "2009-04-30" },
      { issue_identifier: "99", monitored: 1, edition_type: "single", cover_date: "2009-05-30" },
      { issue_identifier: "100", monitored: 1, edition_type: "single", cover_date: "2009-06-30" },
      {
        issue_identifier: "Annual 1",
        monitored: 1,
        edition_type: "annual",
        cover_date: "2001-01-01",
      },
    ]);
    const aliases = await db
      .selectFrom("external_aliases")
      .select(["namespace", "value"])
      .where("provider", "=", "comicvine")
      .execute();
    expect(
      aliases
        .filter((a) => a.namespace === "comic-series")
        .map((a) => a.value)
        .sort()
    ).toEqual(["6306", "7777", "9999"]);
    expect(aliases.filter((a) => a.namespace === "comic-issue")).toHaveLength(8);
    expect(await db.selectFrom("comic_issues").select("identity_id").execute()).toHaveLength(8);

    // second run: every series is skip-exists, nothing duplicated
    const again = await planFromMylar(dbCtx.handle.db, snap);
    expect(again.items.every((i) => i.action === "skip-exists")).toBe(true);
    const result2 = await applyPlan(dbCtx.handle.db, again);
    expect(result2).toMatchObject({ created: 0, skipped: 3 });
    expect(await db.selectFrom("comic_series").select("identity_id").execute()).toHaveLength(3);
    expect(await db.selectFrom("comic_issues").select("identity_id").execute()).toHaveLength(8);
  });
});

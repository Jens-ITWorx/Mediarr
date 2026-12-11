import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ComicRepository } from "@mediarr/comics";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { listWanted } from "./services/wanted.js";
import { ensureDefaultPolicies } from "./services/policy.js";

let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());

async function setup() {
  ctx = await createSqliteTestDb();
  await ensureDefaultPolicies(ctx.handle.db);
  return ctx.handle.db;
}

describe("FS117: Wanted sorted by longest missing", () => {
  it("orders across domains by the derived missing-since date and pages without loss or duplicates", async () => {
    const db = await setup();
    const movies = new MovieRepository(db);
    const added: Record<string, string> = {};
    for (const [title, at] of [
      ["Old film", "2019-03-01T10:00:00.000Z"],
      ["New film", "2024-06-01T10:00:00.000Z"],
      ["Mid film", "2021-01-15T10:00:00.000Z"],
    ] as const) {
      const id = await movies.create({ title });
      await db.updateTable("movies").set({ status: "released", added_at: at }).where("identity_id", "=", id).execute();
      added[title] = id;
    }
    // an episode registered long ago but aired recently counts from its air date (the later one)
    const seriesRepo = new SeriesRepository(db);
    const series = await seriesRepo.create({ title: "Show" });
    const episode = await seriesRepo.addEpisode(series, { seasonNumber: 1, episodeNumber: 1, title: "Pilot" });
    await db.updateTable("episodes").set({ air_date: "2022-05-05" }).where("identity_id", "=", episode).execute();
    await db.updateTable("media_identities").set({ created_at: "2018-01-01T00:00:00.000Z" }).where("id", "=", episode).execute();
    // a comic issue without a store date counts from its registration
    const comics = new ComicRepository(db);
    const comicSeries = await comics.createSeries({ title: "Comic" });
    const issue = await comics.upsertIssue(comicSeries, { issueIdentifier: "1" });
    await db.updateTable("comic_issues").set({ created_at: "2020-02-02T00:00:00.000Z", store_date: null }).where("identity_id", "=", issue).execute();

    const expected = [added["Old film"], issue, added["Mid film"], episode, added["New film"]];
    const first = await listWanted(db, { state: "missing", sort: "missingSince" });
    expect(first.sort).toBe("missingSince");
    expect(first.items.map((item) => item.id)).toEqual(expected);
    expect(first.items.map((item) => item.missingSince)).toEqual([
      "2019-03-01",
      "2020-02-02",
      "2021-01-15",
      "2022-05-05",
      "2024-06-01",
    ]);

    // keyset paging with the packed (date, domain, id) cursor: same order, nothing lost or repeated
    const found: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listWanted(db, { state: "missing", sort: "missingSince", limit: 2, ...(cursor ? { cursor } : {}) });
      found.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
      if (cursor) expect(cursor).toMatch(/^\d{4}-\d{2}-\d{2}\|[a-z]+:/);
      pages++;
    } while (cursor && pages < 10);
    expect(found).toEqual(expected);

    // a domain filter keeps the date order inside that domain
    const moviesOnly = await listWanted(db, { state: "missing", sort: "missingSince", domain: "movie" });
    expect(moviesOnly.items.map((item) => item.id)).toEqual([added["Old film"], added["Mid film"], added["New film"]]);
  });

  it("leaves the default category order and the cutoff state unchanged", async () => {
    const db = await setup();
    const movies = new MovieRepository(db);
    const id = await movies.create({ title: "Plain" });
    await db.updateTable("movies").set({ status: "released" }).where("identity_id", "=", id).execute();
    const plain = await listWanted(db, { state: "missing" });
    expect(plain.sort).toBe("domain");
    expect(plain.items[0]).not.toHaveProperty("missingSince");
    const cutoff = await listWanted(db, { state: "cutoff", sort: "missingSince" });
    expect(cutoff.sort).toBe("domain");
  });
});

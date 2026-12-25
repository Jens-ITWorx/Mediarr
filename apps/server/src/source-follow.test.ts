import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import type { MigrationPlan } from "@mediarr/migration";
import { followSourceChanges, listMissingSourceItems, reviewMissingSourceItem } from "./services/sourceFollow.js";

/** Owner rule 2026-12-16: untouched items follow the donor, Mediarr edits win, removals wait for review. */
let ctx: TestDbContext;
const source = { app: "radarr", location: "http://radarr:7878" };

beforeEach(async () => { ctx = await createSqliteTestDb(); });
afterEach(async () => { await ctx.cleanup(); });

const plan = (items: MigrationPlan["items"], unsupported: MigrationPlan["unsupported"] = []) =>
  ({ source: { app: "radarr", version: null, location: source.location }, items, unsupported, conflicts: [] }) as unknown as MigrationPlan;
const movie = (tmdbId: string, monitored: boolean) =>
  ({ kind: "movie", name: `Movie ${tmdbId}`, action: "skip-exists", provenance: "", payload: { tmdbId, monitored } }) as MigrationPlan["items"][number];

async function addMovie(tmdbId: string, monitored = true) {
  const id = await new MovieRepository(ctx.handle.db).create({ title: `Movie ${tmdbId}`, monitored });
  await new IdentityRepository(ctx.handle.db).setExternalAlias(id, { provider: "tmdb", namespace: "movie", value: tmdbId });
  return id;
}
const monitored = async (id: string) =>
  (await ctx.handle.db.selectFrom("movies").select("monitored").where("identity_id", "=", id).executeTakeFirstOrThrow()).monitored;

describe("following a kept source", () => {
  it("follows the donor for untouched items and lets a Mediarr edit win", async () => {
    const db = ctx.handle.db;
    const a = await addMovie("1"), b = await addMovie("2");
    expect(await followSourceChanges(db, source, plan([movie("1", true), movie("2", true)])))
      .toMatchObject({ followed: 0, ownedNow: 0 });

    // b is edited in Mediarr; then the donor unmonitors a.
    await db.updateTable("movies").set({ monitored: 0 }).where("identity_id", "=", b).execute();
    const second = await followSourceChanges(db, source, plan([movie("1", false), movie("2", true)]));
    expect(second).toMatchObject({ followed: 1, ownedNow: 1 });
    expect(await monitored(a)).toBe(0);
    expect(await monitored(b)).toBe(0);

    // b is Mediarr's now: the donor monitoring it again changes nothing.
    await followSourceChanges(db, source, plan([movie("1", false), movie("2", true)]));
    expect(await monitored(b)).toBe(0);
    // a still follows the donor.
    expect(await followSourceChanges(db, source, plan([movie("1", true), movie("2", true)]))).toMatchObject({ followed: 1 });
    expect(await monitored(a)).toBe(1);
  });

  it("does not attribute a first-seen difference to the donor", async () => {
    const id = await addMovie("3", false);
    expect(await followSourceChanges(ctx.handle.db, source, plan([movie("3", true)]))).toMatchObject({ followed: 0, ownedNow: 1 });
    expect(await monitored(id)).toBe(0);
  });

  it("puts what the donor stops listing but Mediarr edited on a review list and never removes it", async () => {
    const db = ctx.handle.db;
    const ids = [];
    for (let n = 10; n < 20; n++) ids.push(await addMovie(String(n)));
    const all = Array.from({ length: 10 }, (_, i) => movie(String(10 + i), true));
    // first seen with a different flag: Mediarr's value stands and the item is Mediarr's own
    expect(await followSourceChanges(db, source, plan([movie("10", false), ...all.slice(1)])))
      .toMatchObject({ ownedNow: 1 });
    expect(await monitored(ids[0]!)).toBe(1);

    const report = await followSourceChanges(db, source, plan(all.slice(1)));
    expect(report).toMatchObject({ missingNow: 1, heldKinds: [], unmonitored: 0 });
    const missing = await listMissingSourceItems(db);
    expect(missing).toEqual([expect.objectContaining({ itemKey: "movie:tmdb:10", resourceRef: `movie:${ids[0]}` })]);
    expect(await db.selectFrom("movies").select("identity_id").execute()).toHaveLength(10);

    expect(await monitored(ids[0]!)).toBe(1);
    await reviewMissingSourceItem(db, { sourceApp: "radarr", sourceLocation: source.location, itemKey: "movie:tmdb:10", decision: "unmonitor" });
    expect(await monitored(ids[0]!)).toBe(0);
    expect(await listMissingSourceItems(db)).toEqual([]);
    await expect(reviewMissingSourceItem(db, { sourceApp: "radarr", sourceLocation: source.location, itemKey: "movie:tmdb:10", decision: "keep" }))
      .rejects.toThrow(/no longer waiting/);

    // Listed again: the mark and the review clear.
    expect(await followSourceChanges(db, source, plan(all))).toMatchObject({ returned: 1 });
  });

  it("treats a donor read that loses many items at once, or withholds media, as incomplete", async () => {
    const db = ctx.handle.db;
    for (let n = 20; n < 40; n++) await addMovie(String(n));
    const all = Array.from({ length: 20 }, (_, i) => movie(String(20 + i), true));
    await followSourceChanges(db, source, plan(all));

    const partial = await followSourceChanges(db, source, plan(all.slice(10)));
    expect(partial.missingNow).toBe(0);
    expect(partial.heldKinds).toEqual(["movie: 10 of 20 missing at once; not marked"]);

    const withheld = await followSourceChanges(db, source, plan(all.slice(1), [
      { area: "movie", name: "x", reason: "Media import withheld: enabled donor release restrictions need native review" },
    ]));
    expect(withheld.missingNow).toBe(0);
    expect(await listMissingSourceItems(db)).toEqual([]);
  });

  it("follows season monitoring through the season toggle, which sets its episodes", async () => {
    const db = ctx.handle.db;
    const repo = new SeriesRepository(db);
    const show = await repo.create({ title: "Show", monitored: true });
    await new IdentityRepository(db).setExternalAlias(show, { provider: "tvdb", namespace: "series", value: "77" });
    await repo.addSeason(show, 1, true);
    const series = (seasonMonitored: boolean) => ({
      kind: "series", name: "Show", action: "skip-exists", provenance: "",
      payload: { tvdbId: "77", monitored: true, seasons: [{ seasonNumber: 1, monitored: seasonMonitored }] },
    }) as MigrationPlan["items"][number];
    const sonarr = { app: "sonarr", location: "http://sonarr:8989" };
    await followSourceChanges(db, sonarr, plan([series(true)]));
    expect(await followSourceChanges(db, sonarr, plan([series(false)]))).toMatchObject({ followed: 1 });
    const season = await db.selectFrom("seasons").select("monitored").where("series_identity_id", "=", show).executeTakeFirstOrThrow();
    expect(season.monitored).toBe(0);
  });
});

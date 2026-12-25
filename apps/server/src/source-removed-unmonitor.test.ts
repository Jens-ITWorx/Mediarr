import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SecretBox } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, SeriesRepository } from "@mediarr/domain";
import type { MigrationPlan } from "@mediarr/migration";
import { HttpRequestError, type HttpRequester, type SafeResponse } from "@mediarr/networking";
import { followSourceChanges, listMissingSourceItems, SOURCE_REMOVED_REVIEW } from "./services/sourceFollow.js";
import { syncSourceLinks, type SourceSyncDeps } from "./services/sourceLinks.js";

/**
 * Audit 2026-12-24: five series deleted in Sonarr stayed monitored in Mediarr (one with 8,133
 * monitored episodes), so after takeover Mediarr would hunt what the old app dropped. A complete,
 * successful donor read that no longer lists an untouched item now unmonitors it and its children;
 * a failed or empty read never does, and an item edited in Mediarr keeps waiting for review.
 */
let ctx: TestDbContext;
const sonarr = { app: "sonarr", location: "http://sonarr:8989" };

beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const plan = (items: MigrationPlan["items"]) =>
  ({ source: { app: "sonarr", version: null, location: sonarr.location }, items, unsupported: [], conflicts: [] }) as unknown as MigrationPlan;
const seriesItem = (tvdbId: string, seasons: number[]) =>
  ({
    kind: "series", name: `Show ${tvdbId}`, action: "skip-exists", provenance: "",
    payload: { tvdbId, monitored: true, seasons: seasons.map((seasonNumber) => ({ seasonNumber, monitored: true })) },
  }) as MigrationPlan["items"][number];

async function addShow(tvdbId: string, seasons: number[], episodesPerSeason = 3) {
  const db = ctx.handle.db;
  const repo = new SeriesRepository(db);
  const id = await repo.create({ title: `Show ${tvdbId}`, monitored: true });
  await new IdentityRepository(db).setExternalAlias(id, { provider: "tvdb", namespace: "series", value: tvdbId });
  for (const season of seasons) {
    await repo.addSeason(id, season, true);
    for (let episode = 1; episode <= episodesPerSeason; episode++)
      await repo.addEpisode(id, { seasonNumber: season, episodeNumber: episode, monitored: true });
  }
  return id;
}
const flags = async (id: string) => {
  const db = ctx.handle.db;
  const series = await db.selectFrom("series").select("monitored").where("identity_id", "=", id).executeTakeFirstOrThrow();
  const seasons = await db.selectFrom("seasons").select(["season_number", "monitored"]).where("series_identity_id", "=", id)
    .orderBy("season_number").execute();
  const episodes = await db.selectFrom("episodes").select("monitored").where("series_identity_id", "=", id).execute();
  return {
    series: series.monitored,
    seasons: Object.fromEntries(seasons.map((row) => [row.season_number, row.monitored])),
    monitoredEpisodes: episodes.filter((row) => row.monitored === 1).length,
    episodes: episodes.length,
  };
};

describe("an item the donor deleted", () => {
  it("is unmonitored with its seasons and episodes after a complete read, and nothing is deleted", async () => {
    const db = ctx.handle.db;
    const gone = await addShow("100", [1, 2]);
    const kept = await addShow("200", [1]);
    // an extra episode whose season has no season row must not stay monitored either
    await new SeriesRepository(db).addEpisode(gone, { seasonNumber: 3, episodeNumber: 1, monitored: true });
    await followSourceChanges(db, sonarr, plan([seriesItem("100", [1, 2]), seriesItem("200", [1])]));

    const report = await followSourceChanges(db, sonarr, plan([seriesItem("200", [1])]));
    expect(report).toMatchObject({ unmonitored: 1, heldKinds: [] });
    expect(report.unmonitoredItems).toEqual([
      expect.objectContaining({ itemKey: "series:tvdb:100", kind: "series", title: "Show 100", resourceRef: `series:${gone}`, children: 3 }),
    ]);
    expect(await flags(gone)).toEqual({ series: 0, seasons: { 1: 0, 2: 0 }, monitoredEpisodes: 0, episodes: 7 });
    expect(await flags(kept)).toEqual({ series: 1, seasons: { 1: 1 }, monitoredEpisodes: 3, episodes: 3 });
    // decided, so not on the review list; recorded as removed in the source
    expect(await listMissingSourceItems(db)).toEqual([]);
    const states = await db.selectFrom("source_item_states").select(["item_key", "review", "donor_monitored"])
      .where("review", "=", SOURCE_REMOVED_REVIEW).orderBy("item_key").execute();
    expect(states.map((row) => row.item_key)).toEqual(["season:tvdb:100:1", "season:tvdb:100:2", "series:tvdb:100"]);

    // the next run does nothing again; a donor that lists the series again is followed again
    expect(await followSourceChanges(db, sonarr, plan([seriesItem("200", [1])]))).toMatchObject({ unmonitored: 0 });
    const back = await followSourceChanges(db, sonarr, plan([seriesItem("100", [1, 2]), seriesItem("200", [1])]));
    expect(back).toMatchObject({ returned: 3 });
    expect((await flags(gone)).series).toBe(1);
  });

  it("keeps an item edited in Mediarr monitored and on the review list, and spares an edited season", async () => {
    const db = ctx.handle.db;
    const edited = await addShow("300", [1]);
    const parent = await addShow("400", [1, 2]);
    await addShow("500", [1]);
    await followSourceChanges(db, sonarr, plan([seriesItem("300", [1]), seriesItem("400", [1, 2]), seriesItem("500", [1])]));
    // after the last sync: the series is unmonitored and monitored again by hand → Mediarr's own;
    // season 2 of the other show is unmonitored by hand → Mediarr's own
    await db.updateTable("series").set({ monitored: 0 }).where("identity_id", "=", edited).execute();
    await new SeriesRepository(db).setSeasonMonitored(parent, 2, false);
    await followSourceChanges(db, sonarr, plan([seriesItem("300", [1]), seriesItem("400", [1, 2]), seriesItem("500", [1])]));
    await db.updateTable("series").set({ monitored: 1 }).where("identity_id", "=", edited).execute();
    await new SeriesRepository(db).setSeasonMonitored(parent, 2, true);

    const report = await followSourceChanges(db, sonarr, plan([seriesItem("500", [1])]));
    expect(report.unmonitoredItems.map((item) => item.itemKey)).toEqual(["series:tvdb:400"]);
    expect((await flags(edited)).series).toBe(1);
    expect(await flags(parent)).toMatchObject({ series: 0, seasons: { 1: 0, 2: 1 } });
    expect((await listMissingSourceItems(db)).map((item) => item.itemKey).sort())
      .toEqual(["season:tvdb:300:1", "season:tvdb:400:2", "series:tvdb:300"]);
  });

  it("is never unmonitored on an empty read", async () => {
    const db = ctx.handle.db;
    const a = await addShow("600", [1], 1), b = await addShow("601", [1], 1);
    await followSourceChanges(db, sonarr, plan([seriesItem("600", [1]), seriesItem("601", [1])]));
    // a library that reads as empty (an endpoint answering 404) is no proof of a removal
    const empty = await followSourceChanges(db, sonarr, plan([]));
    expect(empty).toMatchObject({ missingNow: 4, unmonitored: 0 });
    expect((await flags(a)).series).toBe(1);
    expect((await flags(b)).series).toBe(1);
  });

  it("is never unmonitored when many items disappear at once", async () => {
    const db = ctx.handle.db;
    const ids = [];
    for (let n = 0; n < 10; n++) ids.push(await addShow(String(700 + n), [1], 1));
    const all = ids.map((_, n) => seriesItem(String(700 + n), [1]));
    await followSourceChanges(db, sonarr, plan(all));
    const partial = await followSourceChanges(db, sonarr, plan(all.slice(6))); // 6 of 10 gone
    expect(partial).toMatchObject({ missingNow: 0, unmonitored: 0 });
    expect(partial.heldKinds).toContain("series: 6 of 10 missing at once; not marked");
    for (const id of ids) expect((await flags(id)).series).toBe(1);
  });

  it("leaves a season that disappears from a still-listed series on the review list", async () => {
    const db = ctx.handle.db;
    const show = await addShow("900", [1, 2]);
    await followSourceChanges(db, sonarr, plan([seriesItem("900", [1, 2])]));
    const report = await followSourceChanges(db, sonarr, plan([seriesItem("900", [1])]));
    expect(report).toMatchObject({ missingNow: 1, unmonitored: 0 });
    expect(await flags(show)).toMatchObject({ series: 1, seasons: { 1: 1, 2: 1 } });
    expect((await listMissingSourceItems(db)).map((item) => item.itemKey)).toEqual(["season:tvdb:900:2"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Through the real sync, with a fake Sonarr

const cipher = new SecretBox("test-master-key-with-at-least-32-characters!");
const ok = (body: unknown, url: string): SafeResponse => ({
  statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify(body)), url,
  text: () => JSON.stringify(body), json: () => body,
});
function fakeSonarr(state: { series: () => unknown[] | "fail" }): HttpRequester {
  return {
    request: async (raw) => {
      const url = String(raw);
      const route = new URL(url).pathname;
      if (route === "/api/v3/system/status") return ok({ version: "4.0.0" }, url);
      if (route === "/api/v3/series") {
        const series = state.series();
        if (series === "fail") throw new HttpRequestError("Sonarr answered 500", url, 500);
        return ok(series, url);
      }
      return ok([], url);
    },
  };
}
const donorSeries = (tvdbId: number) => ({
  id: tvdbId, title: `Show ${tvdbId}`, tvdbId, monitored: true, seasons: [{ seasonNumber: 1, monitored: true }],
});

describe("a kept Sonarr sync", () => {
  it("unmonitors nothing when the listing fails, and names what a successful listing no longer has", async () => {
    const db = ctx.handle.db;
    const gone = await addShow("1700", [1]);
    await addShow("1800", [1]);
    const at = new Date().toISOString();
    await db.insertInto("source_links").values({
      id: "link-sonarr", app: "sonarr", location: sonarr.location, api_key: cipher.encrypt("sonarr-key-123456"),
      path_mappings: "[]", enabled: 1, created_at: at, updated_at: at, last_run_at: null, last_status: null, last_detail: null,
    }).execute();
    let listing: () => unknown[] | "fail" = () => [donorSeries(1700), donorSeries(1800)];
    const reportRemoved = vi.fn(async () => undefined);
    const deps: SourceSyncDeps = {
      db, cipher, http: fakeSonarr({ series: () => listing() }),
      authorizeEffect: async () => undefined,
      backupDatabase: async () => "/config/backups/backup-x.db",
      applyOptions: {},
      reloadNaming: async () => undefined,
      appendApplied: async () => undefined,
      enqueueFileReconcile: async () => "job",
      enqueueLibraryScan: async () => [],
      compareProwlarr: async () => "report",
      reportFailure: async () => undefined,
      reportRemoved,
      isEffectDenied: () => false,
    };
    const first = await syncSourceLinks(deps, { runId: "run-1" });
    expect(first.links[0]?.status).not.toBe("failed");

    listing = () => "fail";
    const failed = await syncSourceLinks(deps, { runId: "run-2" });
    expect(failed.links[0]).toMatchObject({ status: "failed" });
    expect((await flags(gone)).series).toBe(1);
    expect(reportRemoved).not.toHaveBeenCalled();
    const state = await db.selectFrom("source_item_states").select(["missing_since", "review"])
      .where("item_key", "=", "series:tvdb:1700").executeTakeFirstOrThrow();
    expect(state).toEqual({ missing_since: null, review: null });

    listing = () => [donorSeries(1800)];
    const succeeded = await syncSourceLinks(deps, { runId: "run-3" });
    expect(succeeded.links[0]?.detail).toMatch(/1 removed in sonarr unmonitored/);
    expect(await flags(gone)).toMatchObject({ series: 0, monitoredEpisodes: 0 });
    expect(reportRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ id: "link-sonarr" }),
      { total: 1, items: [expect.objectContaining({ title: "Show 1700", children: 1 })] }
    );
  });
});

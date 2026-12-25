import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ComicRepository } from "@mediarr/comics";
import { FileAssetRepository } from "@mediarr/domain";
import { MonitorEngine } from "@mediarr/monitoring";
import { HuntEngine } from "@mediarr/release-engine";
import { adoptComicSeriesFromCvinfo, comicLibraryWritable, ensureComicsHuntCampaign, parseCvinfo, syncComicSeriesMonitorSources } from "./comicAdoption.js";
import { BUILTIN_GETCOMICS_MARKER, builtinGetComicsDownloadDir, ensureBuiltinGetComics } from "./builtinGetComics.js";

let ctx: TestDbContext;
let root: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  root = mkdtempSync(path.join(tmpdir(), "mediarr-comic-adopt-"));
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(root, { recursive: true, force: true });
});

async function seriesWithFile(title: string, cvinfo: string | null): Promise<string> {
  const comics = new ComicRepository(ctx.handle.db);
  const series = await comics.createSeries({ title, startYear: 2016, monitored: false });
  const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
  const folder = path.join(root, `${title} (2016)`);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${title} 001 (2016).cbz`);
  writeFileSync(file, "PK");
  if (cvinfo !== null) writeFileSync(path.join(folder, "cvinfo"), cvinfo);
  const asset = await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: file, sizeBytes: 2 });
  await comics.linkIssueFile(issue, asset.id);
  return series;
}

const aliases = (id: string) =>
  ctx.handle.db.selectFrom("external_aliases").select(["provider", "namespace", "value"]).where("identity_id", "=", id).execute();
const monitored = async (id: string) =>
  (await ctx.handle.db.selectFrom("comic_series").select("monitored").where("identity_id", "=", id).executeTakeFirstOrThrow()).monitored;

describe("comics without Mylar", () => {
  it("waits for a writable comic library", async () => {
    expect(await comicLibraryWritable(root)).toBe(true);
    expect(await comicLibraryWritable(path.join(root, "missing"))).toBe(false);
  });

  it("parses the ComicVine volume from Mylar's cvinfo", () => {
    expect(parseCvinfo("https://comicvine.gamespot.com/batman/4050-91273/\n")).toBe("91273");
    expect(parseCvinfo("https://comicvine.gamespot.com/batman/4000-91273/")).toBeNull();
    expect(parseCvinfo("")).toBeNull();
    expect(parseCvinfo("4050-123\n4050-456")).toBeNull();
    expect(parseCvinfo("4050-123\n4050-123")).toBe("123");
  });

  it("links and follows series from cvinfo once, and never re-follows one the owner stopped", async () => {
    const batman = await seriesWithFile("Batman", "https://comicvine.gamespot.com/batman/4050-91273/");
    const loose = await seriesWithFile("Loose", null);
    expect(await adoptComicSeriesFromCvinfo(ctx.handle.db)).toEqual({ examined: 2, linked: 1, followed: 1, conflicts: 0, noCvinfo: 1 });
    expect(await aliases(batman)).toEqual([{ provider: "comicvine", namespace: "comic", value: "91273" }]);
    expect(await monitored(batman)).toBe(1);
    expect(await monitored(loose)).toBe(0);

    await new ComicRepository(ctx.handle.db).setSeriesMonitored(batman, false);
    expect(await adoptComicSeriesFromCvinfo(ctx.handle.db)).toMatchObject({ examined: 1, linked: 0 });
    expect(await monitored(batman)).toBe(0);
  });

  it("does not grant a split volume to the first series even when processing only one", async () => {
    const a = await seriesWithFile("Part one", "4050-48000");
    const b = await seriesWithFile("Part two", "4050-48000");
    expect(await adoptComicSeriesFromCvinfo(ctx.handle.db, { limit: 1 }))
      .toMatchObject({ examined: 1, conflicts: 1, linked: 0, followed: 0 });
    expect(await adoptComicSeriesFromCvinfo(ctx.handle.db))
      .toMatchObject({ examined: 2, conflicts: 2, linked: 0, followed: 0 });
    for (const id of [a, b]) {
      expect(await aliases(id)).toEqual([]);
      expect(await monitored(id)).toBe(0);
    }
  });

  it("checks all folders when the fourth issue contradicts the first three", async () => {
    const db = ctx.handle.db;
    const series = await seriesWithFile("Mixed", "4050-21");
    const comics = new ComicRepository(db);
    const second = path.join(root, "Other");
    mkdirSync(second);
    writeFileSync(path.join(second, "cvinfo"), "4050-22");
    for (const number of [2, 3, 4]) {
      const issue = await comics.upsertIssue(series, { issueIdentifier: String(number) });
      const file = path.join(number === 4 ? second : path.join(root, "Mixed (2016)"), number + ".cbz");
      writeFileSync(file, "PK");
      const asset = await new FileAssetRepository(db).upsertByPath({ path: file, sizeBytes: 2 });
      await comics.linkIssueFile(issue, asset.id);
    }
    expect(await adoptComicSeriesFromCvinfo(db)).toMatchObject({ linked: 0, conflicts: 1 });
    expect(await aliases(series)).toEqual([]);
    expect(await monitored(series)).toBe(0);
  });

  it("holds both owners when a second folder includes a conflicting volume list", async () => {
    await seriesWithFile("One", "4050-21");
    await seriesWithFile("Many", "4050-21\n4050-22");
    expect(await adoptComicSeriesFromCvinfo(ctx.handle.db)).toMatchObject({ conflicts: 2, linked: 0 });
  });

  it("leaves a volume that another series already holds for review", async () => {
    const first = await seriesWithFile("Saga", "https://comicvine.gamespot.com/saga/4050-48000/");
    await new ComicRepository(ctx.handle.db).addSeriesAlias(first, "comicvine", "comic-series", "48000");
    const copy = await seriesWithFile("Saga copy", "https://comicvine.gamespot.com/saga/4050-48000/");
    expect(await adoptComicSeriesFromCvinfo(ctx.handle.db)).toMatchObject({ examined: 1, linked: 0, conflicts: 1 });
    expect(await aliases(copy)).toEqual([]);
  });

  it("keeps one staggered monitor source per followed series, paused while unfollowed", async () => {
    const monitor = new MonitorEngine(ctx.handle.db, {});
    const a = await seriesWithFile("Batman", "https://comicvine.gamespot.com/batman/4050-91273/");
    const b = await seriesWithFile("Catwoman", "https://comicvine.gamespot.com/catwoman/4050-110000/");
    await adoptComicSeriesFromCvinfo(ctx.handle.db);
    const now = Date.parse("2026-12-11T10:00:00Z");
    expect(await syncComicSeriesMonitorSources(ctx.handle.db, monitor, { now: () => now })).toEqual({ created: 2, paused: 0, resumed: 0 });
    const sources = await ctx.handle.db.selectFrom("monitorable_sources").selectAll().orderBy("locator").execute();
    expect(sources.map((s) => [s.kind, s.provider, s.locator, s.mode, s.poll_interval_seconds, s.identity_ref])).toEqual([
      ["comic-series", "comic-series", "110000", "auto_future", 21600, b],
      ["comic-series", "comic-series", "91273", "auto_future", 21600, a],
    ]);
    expect(sources.map((s) => s.next_check_at).sort()).toEqual(["2026-12-11T10:00:00.000Z", "2026-12-11T10:01:00.000Z"]);
    expect(await syncComicSeriesMonitorSources(ctx.handle.db, monitor)).toEqual({ created: 0, paused: 0, resumed: 0 });

    await new ComicRepository(ctx.handle.db).setSeriesMonitored(a, false);
    expect(await syncComicSeriesMonitorSources(ctx.handle.db, monitor, { seriesId: a })).toEqual({ created: 0, paused: 1, resumed: 0 });
    await new ComicRepository(ctx.handle.db).setSeriesMonitored(a, true);
    expect(await syncComicSeriesMonitorSources(ctx.handle.db, monitor, { seriesId: a })).toEqual({ created: 0, paused: 0, resumed: 1 });
  });
});

describe("missing comics Hunt campaign", () => {
  it("is added once when a series is followed, and not again after the owner deletes it", async () => {
    const hunt = new HuntEngine(ctx.handle.db, { listTargets: async () => [], search: async () => ({ found: false }) } as never);
    const series = await seriesWithFile("Batman", null);
    expect(await ensureComicsHuntCampaign(ctx.handle.db, hunt)).toBe(false);
    await new ComicRepository(ctx.handle.db).setSeriesMonitored(series, true);
    expect(await ensureComicsHuntCampaign(ctx.handle.db, hunt)).toBe(true);
    const campaigns = await ctx.handle.db.selectFrom("campaigns").select(["name", "type", "domain", "state"]).execute();
    expect(campaigns).toEqual([{ name: "Missing comics", type: "missing", domain: "comics", state: "active" }]);
    await ctx.handle.db.deleteFrom("campaigns").execute();
    expect(await ensureComicsHuntCampaign(ctx.handle.db, hunt)).toBe(false);
    expect(await ctx.handle.db.selectFrom("campaigns").select("id").execute()).toEqual([]);
  });
});

describe("built-in GetComics", () => {
  it("adds the GetComics indexer and download client once, and respects later removal", async () => {
    expect(await ensureBuiltinGetComics(ctx.handle.db, root)).toEqual({ indexer: true, client: true, skipped: false });
    const indexers = await ctx.handle.db.selectFrom("indexers").select(["name", "protocol", "enabled", "categories"]).execute();
    expect(indexers).toEqual([{ name: "GetComics", protocol: "getcomics", enabled: 1, categories: "[7030]" }]);
    const clients = await ctx.handle.db.selectFrom("download_clients").select(["kind", "enabled", "settings"]).execute();
    expect(clients).toEqual([{ kind: "getcomics", enabled: 1, settings: JSON.stringify({ downloadDir: builtinGetComicsDownloadDir(root) }) }]);

    await ctx.handle.db.deleteFrom("download_clients").execute();
    expect(await ensureBuiltinGetComics(ctx.handle.db, root)).toEqual({ indexer: false, client: false, skipped: true });
    expect(await ctx.handle.db.selectFrom("download_clients").select("id").execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("app_settings").select("key").where("key", "=", BUILTIN_GETCOMICS_MARKER).execute()).toHaveLength(1);
  });

  it("does not add a second GetComics indexer next to one the owner made", async () => {
    await ensureBuiltinGetComics(ctx.handle.db, root);
    await ctx.handle.db.deleteFrom("app_settings").where("key", "=", BUILTIN_GETCOMICS_MARKER).execute();
    expect(await ensureBuiltinGetComics(ctx.handle.db, root)).toEqual({ indexer: false, client: false, skipped: false });
    expect(await ctx.handle.db.selectFrom("indexers").select("id").execute()).toHaveLength(1);
  });
});

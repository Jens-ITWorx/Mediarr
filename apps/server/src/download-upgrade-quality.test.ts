import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ComicRepository } from "@mediarr/comics";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { grabUpgradeQualities, type GrabUpgradeSource } from "./services/grabUpgrades.js";

/** OP035: an active upgrade grab shows the quality it replaces and the quality it brings. */
let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());

async function file(name: string, quality: string | null, missing = false) {
  const id = randomUUID();
  const now = nowIso();
  await ctx.handle.db.insertInto("file_assets").values({
    id, path: `/library/${name}`, size_bytes: 1000, mtime: null, media_info: null, discovered_at: now,
    verified_at: now, missing_since: missing ? now : null, created_at: now, updated_at: now, device_id: null,
    inode: null, link_count: null, quick_hash: null, import_quality: quality, post_processing_until: null,
  }).execute();
  return id;
}

const grab = (id: string, ref: string | null, title: string, status = "downloading", slot: string | null = null): GrabUpgradeSource =>
  ({ id, status, release_title: title, resource_ref: ref, representation_slot_id: slot });

describe("OP035 grab upgrade qualities", () => {
  it("names the current file quality and the release quality for an active movie upgrade", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const movies = new MovieRepository(db);
    const upgraded = await movies.create({ title: "Upgraded" });
    const edition = (await movies.get(upgraded))!.editions[0]!.id;
    await movies.attachFile(edition, await file("Upgraded.720p.WEB-DL.mkv", "WEBDL-720p"));
    await movies.attachFile(edition, await file("Upgraded.SD.mkv", "SD"));
    const fresh = await movies.create({ title: "Fresh" });
    const unknown = await movies.create({ title: "Unknown quality" });
    await movies.attachFile((await movies.get(unknown))!.editions[0]!.id, await file("Unknown.quality.mkv", null));
    const gone = await movies.create({ title: "Gone" });
    await movies.attachFile((await movies.get(gone))!.editions[0]!.id, await file("Gone.1080p.BluRay.mkv", "Bluray-1080p", true));

    const result = await grabUpgradeQualities(db, [
      grab("g-up", `movie:${upgraded}`, "Upgraded.2020.1080p.BluRay.x264-GRP"),
      grab("g-fresh", `movie:${fresh}`, "Fresh.2020.1080p.BluRay.x264-GRP"),
      grab("g-unknown", `movie:${unknown}`, "Unknown.Quality.2020.x264-GRP"),
      grab("g-gone", `movie:${gone}`, "Gone.2020.2160p.WEB-DL-GRP"),
      grab("g-imported", `movie:${upgraded}`, "Upgraded.2020.2160p.BluRay.REMUX-GRP", "imported"),
      grab("g-private", "adult-scene:x", "Private.1080p.WEB-DL", "downloading"),
    ]);
    // the best present file (720p beats SD) → the parsed release quality
    expect(result.get("g-up")).toEqual({ from: "WEBDL-720p", to: "Bluray-1080p" });
    // nothing present: a first download, not an upgrade
    expect(result.has("g-fresh")).toBe(false);
    // a present file with no readable quality, and a release without one: honest unknowns
    expect(result.get("g-unknown")).toEqual({ from: null, to: null });
    // a file that went missing does not make the grab an upgrade
    expect(result.has("g-gone")).toBe(false);
    // once imported the current file IS the grab, so nothing is claimed
    expect(result.has("g-imported")).toBe(false);
    expect(result.has("g-private")).toBe(false);
  });

  it("scopes a slot grab to its own representation and reads episode and comic evidence", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const now = nowIso();
    const movies = new MovieRepository(db);
    const movie = await movies.create({ title: "Two slots" });
    const edition = (await movies.get(movie))!.editions[0]!.id;
    for (const [rep, key] of [["rep-hd", "default"], ["rep-uhd", "uhd"]] as const)
      await db.insertInto("movie_representations").values({ id: rep, edition_id: edition, slot_key: key, quality_profile_id: null,
        root_folder_id: null, monitored: 1, status: "filled", created_at: now, updated_at: now } as never).execute();
    await db.insertInto("movie_representation_files").values({ representation_id: "rep-hd", file_asset_id: await file("Two.1080p.mkv", "WEBDL-1080p") }).execute();

    const series = new SeriesRepository(db);
    const show = await series.create({ title: "Show" });
    const episode = await series.addEpisode(show, { seasonNumber: 1, episodeNumber: 1, title: "Pilot" });
    await db.insertInto("episode_file_mappings").values({ episode_identity_id: episode, file_asset_id: await file("Show.S01E01.HDTV.720p.mkv", null) } as never).execute();

    const comics = new ComicRepository(db);
    const comicSeries = await comics.createSeries({ title: "Comic" });
    const issue = await comics.upsertIssue(comicSeries, { issueIdentifier: "1" });
    await db.updateTable("comic_issues").set({ file_asset_id: await file("Comic.001.cbz", null) }).where("identity_id", "=", issue).execute();
    const emptyIssue = await comics.upsertIssue(comicSeries, { issueIdentifier: "2" });

    const result = await grabUpgradeQualities(db, [
      grab("g-hd", `movie:${movie}`, "Two.2020.1080p.BluRay-GRP", "sent", "rep-hd"),
      grab("g-uhd", `movie:${movie}`, "Two.2020.2160p.BluRay-GRP", "sent", "rep-uhd"),
      grab("g-ep", `episode:${episode}`, "Show.S01E01.1080p.WEB-DL-GRP"),
      grab("g-comic", `comic-issue:${issue}`, "Comic 001 (2020)"),
      grab("g-comic-new", `comic-issue:${emptyIssue}`, "Comic 002 (2020)"),
      grab("g-album", "album:any", "Artist - Album FLAC"),
    ]);
    expect(result.get("g-hd")).toEqual({ from: "WEBDL-1080p", to: "Bluray-1080p" });
    // the UHD slot has no file of its own: a first download for that slot
    expect(result.has("g-uhd")).toBe(false);
    // no recorded import quality: the file name's quality is the evidence
    expect(result.get("g-ep")).toEqual({ from: "HDTV-720p", to: "WEBDL-1080p" });
    // comics have no quality ladder: an upgrade with unknown qualities
    expect(result.get("g-comic")).toEqual({ from: null, to: null });
    expect(result.has("g-comic-new")).toBe(false);
    // albums cannot tell an upgrade from missing tracks, so nothing is claimed
    expect(result.has("g-album")).toBe(false);
  });
});

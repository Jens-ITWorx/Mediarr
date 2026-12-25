import { beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ComicRepository } from "@mediarr/comics";
import { MusicRepository, IdentityRepository } from "@mediarr/domain";
import { applyPlan, planFromArr, planFromMylar, reconcileDonorFiles } from "./index.js";
import type { ArrSnapshot } from "./arr.js";
import type { MylarSnapshot } from "./mylar.js";

/**
 * Mediarr scanned the music and comics folders long before Lidarr and Mylar are taken over, so the
 * library exists without provider ids and without monitoring. Importing by id alone would add all
 * of it a second time; these tests pin that the shared file or folder decides.
 */
let ctx: TestDbContext;
let db: Db;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
});

async function asset(path: string): Promise<string> {
  const id = `asset:${path}`;
  const now = nowIso();
  await db.insertInto("file_assets").values({
    id, path, size_bytes: 10, mtime: null, media_info: null, discovered_at: now, verified_at: now,
    missing_since: null, created_at: now, updated_at: now,
  } as never).execute();
  return id;
}

/** What a library scan leaves behind: names from tags, one file per track, nothing monitored. */
async function scannedAlbum(artistId: string, title: string, tracks: [disc: number, track: number, title: string, path: string | null][]) {
  const music = new MusicRepository(db);
  const album = await music.addAlbum(artistId, {
    title, tracks: tracks.map(([disc, track, name]) => ({ disc, track, title: name })),
  });
  await music.setAlbumMonitored(album.albumId, false);
  await db.updateTable("tracks").set({ monitored: 0 }).where("album_edition_id", "=", album.editionId).execute();
  for (const [index, [, , , path]] of tracks.entries())
    if (path)
      await db.insertInto("track_file_mappings").values({ track_id: album.trackIds[index]!, file_asset_id: await asset(path) }).execute();
  return album;
}

const track = (id: number, albumId: number, disc: number, number: number, title: string, fileId = 0) => ({
  id, albumId, mediumNumber: disc, absoluteTrackNumber: number, trackNumber: String(number), title,
  trackFileId: fileId, foreignRecordingId: `rec-${id}`, foreignTrackId: `trk-${id}`, duration: 200_000,
});
const album = (id: number, title: string, monitored = true) => ({
  id, title, foreignAlbumId: `rg-${id}`, albumType: "Album", releaseDate: "2001-05-01T00:00:00Z", monitored,
});

function lidarr(input: {
  artists: { id: number; name: string; monitored?: boolean; albums: ReturnType<typeof album>[]; files: [id: number, albumId: number, path: string][] }[];
  tracks: ReturnType<typeof track>[];
}): ArrSnapshot {
  const tracksByAlbumId = new Map<number, Record<string, unknown>[]>();
  for (const entry of input.tracks) tracksByAlbumId.set(entry.albumId, [...(tracksByAlbumId.get(entry.albumId) ?? []), entry]);
  return {
    source: { app: "lidarr", version: "3", location: "https://fixture.invalid" },
    movies: [], series: [], episodesBySeriesId: new Map(),
    artists: input.artists.map((a) => ({ id: a.id, artistName: a.name, foreignArtistId: `mb-${a.id}`, monitored: a.monitored !== false })),
    albumsByArtistId: new Map(input.artists.map((a) => [a.id, a.albums])),
    tracksByAlbumId,
    trackFilesByArtistId: new Map(input.artists.map((a) => [a.id, a.files.map(([id, albumId, path]) => ({ id, albumId, path }))])),
    authors: [], qualityProfiles: [], customFormats: [], namingConfig: null, delayProfiles: [], tags: [],
    rootFolders: [{ path: "/media/" }], indexers: [], downloadClients: [], languageProfiles: [],
  };
}

/** Every plan lists the donor's root folders for the operator to check; the library's own conflicts matter here. */
const libraryConflicts = (plan: Awaited<ReturnType<typeof planFromArr>>) => plan.conflicts.filter((note) => note.area !== "root-folder");
const artistItems = (plan: Awaited<ReturnType<typeof planFromArr>>) => plan.items.filter((item) => item.kind === "artist");
const alias = async (value: string) =>
  (await db.selectFrom("external_aliases").select("identity_id").where("value", "=", value).execute()).map((row) => row.identity_id);

describe("taking over a Lidarr library Mediarr already scanned", () => {
  beforeEach(async () => {
    await db.insertInto("root_folders").values({ id: "music", domain: "music", path: "/media/music", label: "Music", created_at: nowIso() }).execute();
  });

  it("links artist, album and tracks through the shared files, monitors them and adds only what is missing", async () => {
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "ABBA", monitored: false });
    const gold = await scannedAlbum(artist, "Gold", [
      [1, 1, "Dancing Queen", "/media/music/ABBA/Gold (1992)/01.flac"],
      [1, 3, "Take a Chance", "/media/music/ABBA/Gold (1992)/03.flac"],
    ]);
    const snapshot = lidarr({
      artists: [{ id: 1, name: "ABBA", albums: [album(10, "Gold: Greatest Hits"), album(11, "Voyage"), album(12, "Live", false)],
        files: [[100, 10, "/media/ABBA/Gold (1992)/01.flac"], [101, 10, "/media/ABBA/Gold (1992)/03.flac"]] }],
      tracks: [track(1, 10, 1, 1, "Dancing Queen", 100), track(2, 10, 1, 2, "Knowing Me"), track(3, 10, 1, 3, "Take a Chance on Me", 101),
        track(4, 11, 1, 1, "I Still Have Faith"), track(5, 12, 1, 1, "Hello")],
    });
    const plan = await planFromArr(db, snapshot);
    expect(libraryConflicts(plan)).toEqual([]);
    expect(artistItems(plan)).toMatchObject([{
      action: "merge", existingIdentityId: artist,
      detail: "3 albums, 5 tracks; linked to the artist in the library through 2 shared files; 1 albums are already in the library; 1 missing tracks are added to them",
    }]);

    // The server always passes a restore point, which runs every item in one transaction.
    const result = await applyPlan(db, plan, undefined, { beforeConfigurationMutation: async () => async () => {} });
    expect(result.failed).toEqual([]);
    expect(await db.selectFrom("artists").select(["identity_id", "monitored"]).execute()).toEqual([{ identity_id: artist, monitored: 1 }]);
    expect(await alias("mb-1")).toEqual([artist]);
    expect(await alias("rg-10")).toEqual([gold.albumId]);
    const albums = await db.selectFrom("album_groups").select(["title", "release_year", "monitored"]).orderBy("title").execute();
    expect(albums).toEqual([
      { title: "Gold", release_year: 2001, monitored: 1 },
      { title: "Live", release_year: 2001, monitored: 0 },
      { title: "Voyage", release_year: 2001, monitored: 1 },
    ]);
    expect(await db.selectFrom("tracks").select(["track_number", "title", "recording_external_id", "monitored"])
      .where("album_edition_id", "=", gold.editionId).orderBy("track_number").execute()).toEqual([
      { track_number: 1, title: "Dancing Queen", recording_external_id: "rec-1", monitored: 1 },
      { track_number: 2, title: "Knowing Me", recording_external_id: "rec-2", monitored: 1 },
      { track_number: 3, title: "Take a Chance", recording_external_id: "rec-3", monitored: 1 },
    ]);
    // every file still belongs to exactly the track the scan gave it
    expect(await db.selectFrom("track_file_mappings").select("track_id").execute()).toHaveLength(2);
    expect(artistItems(await planFromArr(db, snapshot)).map((item) => item.action)).toEqual(["skip-exists"]);

    const files = await reconcileDonorFiles(db, {
      source: snapshot.source, items: [], rootFolders: ["/media/"],
      files: [100, 101].map((id, index) => ({
        domain: "track" as const, provider: "musicbrainz" as const, externalId: "mb-1", itemTitle: "ABBA",
        album: { musicbrainzId: "rg-10", title: "Gold" }, recordings: [index ? "rec-3" : "rec-1"], trackNumbers: [{ disc: 1, track: index ? 3 : 1 }],
        donorPath: `/media/ABBA/Gold (1992)/0${index ? 3 : 1}.flac`, sizeBytes: 10, dateAdded: null, quality: null, resolution: null, languages: [], mediaInfo: null,
      })),
    }, { mode: "apply", pathMappings: [{ from: "/media", to: "/media/music" }], stat: async () => ({ sizeBytes: 10, mtime: null }) } as never);
    expect(files.counts).toMatchObject({ verified: 2, unmatchedItem: 0, unmatchedTrack: 0 });
    expect(files.changes).toMatchObject({ assetsCreated: 0, linksCreated: 0 });
  });

  it("brings an album the scan filed under another spelling to the right artist and drops the empty spelling", async () => {
    const music = new MusicRepository(db);
    const main = await music.createArtist({ name: "JAY-Z", monitored: false });
    const spelling = await music.createArtist({ name: "Jay-Z feat. Kanye", monitored: false });
    await scannedAlbum(main, "The Blueprint", [[1, 1, "a", "/media/music/J/B/1.flac"], [1, 2, "b", "/media/music/J/B/2.flac"]]);
    const moved = await scannedAlbum(spelling, "Throne", [[1, 1, "c", "/media/music/J/T/1.flac"]]);
    const plan = await planFromArr(db, lidarr({
      artists: [{ id: 1, name: "JAY-Z", albums: [album(10, "The Blueprint"), album(11, "Watch the Throne")],
        files: [[100, 10, "/media/J/B/1.flac"], [101, 10, "/media/J/B/2.flac"], [102, 11, "/media/J/T/1.flac"]] }],
      tracks: [track(1, 10, 1, 1, "a", 100), track(2, 10, 1, 2, "b", 101), track(3, 11, 1, 1, "c", 102)],
    }));
    expect((await applyPlan(db, plan)).failed).toEqual([]);
    expect(await db.selectFrom("artists").select("name").execute()).toEqual([{ name: "JAY-Z" }]);
    expect(await db.selectFrom("album_groups").select("artist_identity_id").where("identity_id", "=", moved.albumId).execute())
      .toEqual([{ artist_identity_id: main }]);
    expect(await db.selectFrom("album_groups").select("identity_id").execute()).toHaveLength(2);
  });

  it("never links on a name alone: without a shared file a person decides, and nothing is added", async () => {
    const artist = await new MusicRepository(db).createArtist({ name: "Against The Current", monitored: false });
    await scannedAlbum(artist, "In Our Bones", [[1, 1, "a", "/media/music/ATC/1.flac"]]);
    const plan = await planFromArr(db, lidarr({
      artists: [{ id: 1, name: "Against the Current", albums: [album(10, "Something Else")], files: [[100, 10, "/media/Other/1.flac"]] }],
      tracks: [track(1, 10, 1, 1, "x", 100)],
    }));
    expect(libraryConflicts(plan)).toMatchObject([{ area: "artist", name: "Against the Current" }]);
    expect(artistItems(plan)).toMatchObject([{ action: "skip-exists" }]);
    await applyPlan(db, plan);
    expect(await db.selectFrom("artists").select("name").execute()).toEqual([{ name: "Against The Current" }]);
    expect(await alias("mb-1")).toEqual([]);
  });

  it("gives a file Lidarr counts under two artists to the one with most of its files", async () => {
    const music = new MusicRepository(db);
    const local = await music.createArtist({ name: "The Offspring", monitored: false });
    await scannedAlbum(local, "Smash", [[1, 1, "a", "/media/music/O/S/1.flac"], [1, 2, "b", "/media/music/O/S/2.flac"]]);
    const single = await scannedAlbum(local, "Single", [[1, 1, "c", "/media/music/O/X/1.flac"]]);
    const plan = await planFromArr(db, lidarr({
      artists: [
        { id: 1, name: "The Offspring", albums: [album(10, "Smash")], files: [[100, 10, "/media/O/S/1.flac"], [101, 10, "/media/O/S/2.flac"]] },
        { id: 2, name: "The Offspring", albums: [album(20, "Single")], files: [[102, 20, "/media/O/X/1.flac"]] },
      ],
      tracks: [track(1, 10, 1, 1, "a", 100), track(2, 10, 1, 2, "b", 101), track(3, 20, 1, 1, "c", 102)],
    }));
    expect(artistItems(plan).map((item) => item.action)).toEqual(["merge", "create"]);
    expect((await applyPlan(db, plan)).failed).toEqual([]);
    expect(await alias("mb-1")).toEqual([local]);
    // the single exists once, now under the second Lidarr artist
    expect(await alias("rg-20")).toEqual([single.albumId]);
    expect(await db.selectFrom("album_groups").select("identity_id").execute()).toHaveLength(2);
  });

  it("refuses an artist that was linked by hand after the preview", async () => {
    const artist = await new MusicRepository(db).createArtist({ name: "ABBA", monitored: false });
    await scannedAlbum(artist, "Gold", [[1, 1, "a", "/media/music/A/1.flac"]]);
    const plan = await planFromArr(db, lidarr({
      artists: [{ id: 1, name: "ABBA", albums: [album(10, "Gold")], files: [[100, 10, "/media/A/1.flac"]] }],
      tracks: [track(1, 10, 1, 1, "a", 100)],
    }));
    await new IdentityRepository(db).setExternalAlias(artist, { provider: "musicbrainz", namespace: "artist", value: "mb-other" });
    const result = await applyPlan(db, plan);
    expect(result.failed).toMatchObject([{ kind: "artist", error: expect.stringContaining("changed in the library since the preview") }]);
    expect(await alias("mb-1")).toEqual([]);
    expect(await alias("mb-other")).toEqual([artist]);
  });
});

describe("taking over Mylar comics Mediarr already scanned", () => {
  const issue = (number: string, status = "Downloaded") => ({
    comicVineId: `i-${number}`, number, name: `Issue ${number}`, issueDate: "2018-07-01", releaseDate: null, status, annual: false,
  });
  const mylar = (series: Partial<MylarSnapshot["series"][number]>[]): MylarSnapshot => ({
    source: { app: "mylar", version: "1", location: "https://fixture.invalid" },
    series: series.map((entry, index) => ({
      comicVineId: String(index + 1), name: "Comic", publisher: "Marvel", year: 2018, status: "Active",
      totalIssues: 3, latestIssue: null, coverUrl: null, folder: null, issues: [], ...entry,
    })),
  });
  async function scanned(title: string, year: number | null, folder: string, numbers: string[]) {
    const repo = new ComicRepository(db);
    const id = await repo.createSeries({ title, startYear: year, monitored: false });
    for (const number of numbers) {
      const issueId = await repo.upsertIssue(id, { issueIdentifier: number, monitored: false });
      await db.updateTable("comic_issues").set({ file_asset_id: await asset(`${folder}/${title} ${number}.cbz`) })
        .where("identity_id", "=", issueId).execute();
    }
    return id;
  }

  it("links the folder's series to the volume, joins its other spelling and adds the wanted issue", async () => {
    const folder = "/media/comics/The Amazing Spider-Man (2018)";
    const main = await scanned("The Amazing Spider-Man", 2018, folder, ["001", "002"]);
    const other = await scanned("Amazing Spider-Man", null, folder, ["3", "2"]);
    const snapshot = mylar([{ comicVineId: "111", name: "The Amazing Spider-Man", folder: "/comics/The Amazing Spider-Man (2018)",
      issues: [issue("1"), issue("2"), issue("3"), issue("4", "Wanted")] }]);
    const plan = await planFromMylar(db, snapshot);
    expect(plan.conflicts).toEqual([]);
    expect(plan.items).toMatchObject([{ action: "merge", existingIdentityId: main,
      payload: { linkScanned: true, mergeSeriesIds: [other], missingIdentifiers: ["4"] } }]);
    expect((await applyPlan(db, plan)).failed).toEqual([]);

    const repo = new ComicRepository(db);
    const issues = await repo.listIssues(main);
    expect(issues.map((row) => [row.issueIdentifier, row.monitored, row.fileAssetId != null])).toEqual([
      ["001", true, true], ["002", true, true], ["3", true, true], ["4", true, false],
    ]);
    expect(await alias("111")).toEqual([main]);
    expect(await alias("i-3")).toEqual([issues[2]!.identityId]);
    // the second copy of issue 2 is another file: it keeps its own place
    expect((await repo.listIssues(other)).map((row) => row.issueIdentifier)).toEqual(["2"]);
    expect((await planFromMylar(db, snapshot)).items.map((item) => item.action)).toEqual(["skip-exists"]);
  });

  it("keeps the issue Mylar has when a volume numbers two issues alike", async () => {
    const skipped = { ...issue("0", "Skipped"), comicVineId: "i-0b", name: "Interlude" };
    const plan = await planFromMylar(db, mylar([{ comicVineId: "9", name: "Batwoman", issues: [skipped, issue("0"), issue("1")] }]));
    expect(plan.conflicts).toEqual([]);
    expect(plan.unsupported).toMatchObject([{ area: "comic-series", name: "Batwoman", reason: expect.stringContaining("#0 Interlude") }]);
    expect((await applyPlan(db, plan)).failed).toEqual([]);
    expect(await alias("i-0")).toHaveLength(1);
    expect(await alias("i-0b")).toEqual([]);
    expect(await db.selectFrom("comic_issues").select("identity_id").execute()).toHaveLength(2);
  });

  it("asks a person when only the title is the same", async () => {
    await scanned("Batgirl", 2018, "/media/comics/Somewhere", ["1"]);
    const plan = await planFromMylar(db, mylar([{ comicVineId: "7", name: "Batgirl", folder: "/comics/Batgirl (2018)", issues: [issue("1")] }]));
    expect(plan.items).toMatchObject([{ action: "skip-exists" }]);
    expect(plan.conflicts).toMatchObject([{ area: "comic-series", name: "Batgirl" }]);
  });
});

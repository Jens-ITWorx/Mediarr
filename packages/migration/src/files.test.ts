import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  IdentityRepository,
  MovieRepository,
  RepresentationProfileRepository,
  SeriesRepository,
} from "@mediarr/domain";
import {
  donorMediaInfo,
  mapPath,
  normalizeMappings,
  readDonorFiles,
  reconcileDonorFiles,
  type DonorFileSnapshot,
  type StatProbe,
} from "./files.js";

/**
 * P0C — file truth reconciliation. Fixtures mirror the live parity cases: Radarr "101 Dalmatians
 * (1996)" (a 2 GiB WEBDL-1080p file the migration had dropped) and Sonarr "The 100" (a series with
 * files, a season pack multi-episode file and a missing episode). Disk is simulated by a stat probe
 * so every disk state — present, absent, size drift, unmounted root — is exercised deterministically.
 */

// ---------------------------------------------------------------------------
// donor fixture server
// ---------------------------------------------------------------------------

const RADARR_MOVIES = [
  {
    id: 1,
    title: "101 Dalmatians",
    year: 1996,
    tmdbId: 11674,
    hasFile: true,
    monitored: true,
    path: "/Films/101 Dalmatians (1996)",
    movieFile: {
      id: 10,
      path: "/Films/101 Dalmatians (1996)/101 Dalmatians (1996) - WEBDL-1080p h265 EAC3 5.1.mkv",
      relativePath: "101 Dalmatians (1996) - WEBDL-1080p h265 EAC3 5.1.mkv",
      size: 2097969583,
      dateAdded: "2024-05-01T10:00:00Z",
      quality: { quality: { name: "WEBDL-1080p", resolution: 1080, source: "webdl" } },
      languages: [{ id: 1, name: "English" }],
      mediaInfo: {
        audioCodec: "EAC3",
        audioChannels: 5.1,
        audioLanguages: "eng",
        videoCodec: "x265",
        resolution: "1920x1080",
        runTime: "1:43:12",
        videoBitDepth: 10,
        videoBitrate: 2500000,
        audioBitrate: 640000,
        videoDynamicRangeType: "",
        subtitles: "eng/dut",
      },
    },
  },
  {
    id: 2,
    title: "Ghost Movie",
    year: 2001,
    tmdbId: 999,
    hasFile: true,
    monitored: true,
    movieFile: {
      id: 11,
      path: "/Films/Ghost Movie (2001)/ghost.mkv",
      size: 100,
      quality: { quality: { name: "Bluray-1080p", resolution: 1080 } },
    },
  },
  { id: 3, title: "No File", year: 2010, tmdbId: 555, hasFile: false, monitored: true },
  {
    id: 4,
    title: "Not Migrated",
    year: 2011,
    tmdbId: 777,
    hasFile: true,
    monitored: true,
    movieFile: {
      id: 12,
      path: "/Films/Not Migrated (2011)/nm.mkv",
      size: 50,
      quality: { quality: { name: "HDTV-720p", resolution: 720 } },
    },
  },
  {
    id: 5,
    title: "Elsewhere",
    year: 2012,
    tmdbId: 888,
    hasFile: true,
    monitored: true,
    movieFile: {
      id: 13,
      path: "/Archive/Elsewhere (2012)/e.mkv",
      size: 60,
      quality: { quality: { name: "HDTV-720p", resolution: 720 } },
    },
  },
];

const SONARR_SERIES = [
  {
    id: 7,
    title: "The 100",
    year: 2014,
    tvdbId: 268592,
    monitored: true,
    path: "/Series/The 100",
    statistics: { episodeFileCount: 3, episodeCount: 4 },
  },
];
const SONARR_EPISODES: Record<number, unknown[]> = {
  7: [
    { id: 71, seriesId: 7, seasonNumber: 1, episodeNumber: 1, episodeFileId: 701, hasFile: true },
    { id: 72, seriesId: 7, seasonNumber: 1, episodeNumber: 2, episodeFileId: 702, hasFile: true },
    { id: 73, seriesId: 7, seasonNumber: 1, episodeNumber: 3, episodeFileId: 702, hasFile: true },
    { id: 74, seriesId: 7, seasonNumber: 1, episodeNumber: 4, episodeFileId: 0, hasFile: false },
  ],
};
const SONARR_EPISODE_FILES: Record<number, unknown[]> = {
  7: [
    {
      id: 701,
      seriesId: 7,
      seasonNumber: 1,
      path: "/Series/The 100/Season 01/The 100 - S01E01.mkv",
      size: 1000,
      quality: { quality: { name: "WEBDL-1080p", resolution: 1080 } },
    },
    {
      id: 702,
      seriesId: 7,
      seasonNumber: 1,
      path: "/Series/The 100/Season 01/The 100 - S01E02-E03.mkv",
      size: 2000,
      quality: { quality: { name: "Bluray-2160p", resolution: 2160 } },
    },
  ],
};

const LIDARR_ARTISTS = [
  {
    id: 3,
    artistName: "Elton John",
    foreignArtistId: "b83bc61f-8451-4a5d-8b8e-7e9ed295e822",
    monitored: true,
    path: "/media/Elton John",
    statistics: { trackFileCount: 2 },
  },
];
const LIDARR_ALBUMS: Record<number, unknown[]> = {
  3: [{ id: 54, title: "Goodbye Yellow Brick Road", foreignAlbumId: "gybr-0000", artistId: 3 }],
};
const LIDARR_TRACKS: Record<number, unknown[]> = {
  3: [
    {
      id: 9001,
      albumId: 54,
      title: "Funeral for a Friend",
      trackNumber: "1",
      absoluteTrackNumber: 1,
      mediumNumber: 1,
      foreignRecordingId: "rec-ffaf",
      trackFileId: 50272,
      hasFile: true,
    },
    {
      id: 9002,
      albumId: 54,
      title: "Love Lies Bleeding",
      trackNumber: "2",
      absoluteTrackNumber: 2,
      mediumNumber: 1,
      foreignRecordingId: "rec-llb",
      trackFileId: 50272,
      hasFile: true,
    },
    {
      id: 9003,
      albumId: 54,
      title: "Candle in the Wind",
      trackNumber: "1",
      absoluteTrackNumber: 3,
      mediumNumber: 2,
      foreignRecordingId: "rec-citw",
      trackFileId: 50273,
      hasFile: true,
    },
    {
      id: 9004,
      albumId: 54,
      title: "Missing Track",
      trackNumber: "2",
      absoluteTrackNumber: 4,
      mediumNumber: 2,
      foreignRecordingId: "rec-miss",
      trackFileId: 0,
      hasFile: false,
    },
  ],
};
const LIDARR_TRACKFILES: Record<number, unknown[]> = {
  3: [
    {
      id: 50272,
      artistId: 3,
      albumId: 54,
      path: "/media/Elton John/Goodbye Yellow Brick Road (1973)/CD 01/01 - Funeral for a Friend + Love Lies Bleeding.flac",
      size: 671620210,
      dateAdded: "2025-10-07T01:56:53Z",
      quality: { quality: { id: 21, name: "FLAC 24bit" } },
      mediaInfo: {
        audioChannels: 6,
        audioBitRate: "8048 kbps",
        audioCodec: "FLAC",
        audioBits: "24bit",
        audioSampleRate: "88.2kHz",
      },
    },
    {
      id: 50273,
      artistId: 3,
      albumId: 54,
      path: "/media/Elton John/Goodbye Yellow Brick Road (1973)/CD 02/01 - Candle in the Wind.flac",
      size: 30000000,
      quality: { quality: { id: 6, name: "FLAC" } },
    },
  ],
};

let server: Server;
let baseUrl: string;
let requests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(req.url ?? "");
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (body: unknown): void => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };
    if (req.headers["x-api-key"] !== "k") {
      res.statusCode = 401;
      return res.end();
    }
    switch (url.pathname) {
      case "/api/v3/system/status":
        return send({ version: "5.0.0" });
      case "/api/v3/rootfolder":
        return send(
          url.searchParams.get("app") === "sonarr"
            ? [{ path: "/Series" }]
            : [{ path: "/Films" }, { path: "/Archive" }]
        );
      case "/api/v3/movie":
        return send(RADARR_MOVIES);
      case "/api/v3/series":
        return send(SONARR_SERIES);
      case "/api/v3/episode":
        return send(SONARR_EPISODES[Number(url.searchParams.get("seriesId"))] ?? []);
      case "/api/v3/episodefile":
        return send(SONARR_EPISODE_FILES[Number(url.searchParams.get("seriesId"))] ?? []);
      // lidarr (P1C)
      case "/api/v1/system/status":
        return send({ version: "2.9.6" });
      case "/api/v1/rootfolder":
        return send([{ path: "/media" }]);
      case "/api/v1/artist":
        return send(LIDARR_ARTISTS);
      case "/api/v1/album":
        return send(LIDARR_ALBUMS[Number(url.searchParams.get("artistId"))] ?? []);
      case "/api/v1/track":
        return send(LIDARR_TRACKS[Number(url.searchParams.get("artistId"))] ?? []);
      case "/api/v1/trackfile":
        return send(LIDARR_TRACKFILES[Number(url.searchParams.get("artistId"))] ?? []);
      default:
        res.statusCode = 404;
        return res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], timeoutMs: 5_000 });

// ---------------------------------------------------------------------------
// simulated disk
// ---------------------------------------------------------------------------

function disk(files: Record<string, number>): StatProbe {
  return async (p) =>
    p in files
      ? {
          sizeBytes: files[p]!,
          mtime: "2024-05-01T10:00:00.000Z",
          inode: String(files[p]),
          deviceId: "1",
          linkCount: 1,
        }
      : null;
}

let dbCtx: TestDbContext;
beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
  requests = [];
});

async function seedMovies(): Promise<{ dalmatians: string; ghost: string; noFile: string }> {
  const movies = new MovieRepository(dbCtx.handle.db);
  const identities = new IdentityRepository(dbCtx.handle.db);
  const dalmatians = await movies.create({ title: "101 Dalmatians", year: 1996, monitored: true });
  await identities.setExternalAlias(dalmatians, {
    provider: "tmdb",
    namespace: "movie",
    value: "11674",
  });
  const ghost = await movies.create({ title: "Ghost Movie", year: 2001, monitored: true });
  await identities.setExternalAlias(ghost, { provider: "tmdb", namespace: "movie", value: "999" });
  const noFile = await movies.create({ title: "No File", year: 2010, monitored: true });
  await identities.setExternalAlias(noFile, { provider: "tmdb", namespace: "movie", value: "555" });
  const elsewhere = await movies.create({ title: "Elsewhere", year: 2012, monitored: true });
  await identities.setExternalAlias(elsewhere, {
    provider: "tmdb",
    namespace: "movie",
    value: "888",
  });
  return { dalmatians, ghost, noFile };
}

async function seedSeries(): Promise<string> {
  const series = new SeriesRepository(dbCtx.handle.db);
  const identities = new IdentityRepository(dbCtx.handle.db);
  const id = await series.create({ title: "The 100", year: 2014, monitored: true });
  await identities.setExternalAlias(id, { provider: "tvdb", namespace: "series", value: "268592" });
  await series.addSeason(id, 1, true);
  for (const n of [1, 2, 3])
    await series.addEpisode(id, { seasonNumber: 1, episodeNumber: n, monitored: true });
  // episode 4 deliberately absent in Mediarr (donor knows it, Mediarr does not) — and it has no file anyway
  return id;
}

async function movieFiles(identityId: string) {
  return dbCtx.handle.db
    .selectFrom("movie_editions")
    .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
    .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
    .select([
      "file_assets.path",
      "file_assets.size_bytes",
      "file_assets.missing_since",
      "file_assets.import_quality",
      "file_assets.media_info",
    ])
    .where("movie_editions.movie_identity_id", "=", identityId)
    .execute();
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

describe("readDonorFiles", () => {
  it("reads Radarr movie files with quality, languages and projected media info", async () => {
    const snap = await readDonorFiles(http, { app: "radarr", url: baseUrl, apiKey: "k" });
    expect(snap.source).toEqual({ app: "radarr", version: "5.0.0", location: baseUrl });
    expect(snap.items).toHaveLength(5);
    expect(snap.items.filter((i) => i.hasFile)).toHaveLength(4);
    const dal = snap.files.find((f) => f.externalId === "11674")!;
    expect(dal).toMatchObject({
      domain: "movie",
      provider: "tmdb",
      itemTitle: "101 Dalmatians",
      donorPath:
        "/Films/101 Dalmatians (1996)/101 Dalmatians (1996) - WEBDL-1080p h265 EAC3 5.1.mkv",
      sizeBytes: 2097969583,
      quality: "WEBDL-1080p",
      resolution: 1080,
      languages: ["English"],
    });
    expect(dal.mediaInfo).toMatchObject({
      container: "mkv",
      durationSeconds: 6192,
      video: { codec: "x265", width: 1920, height: 1080, hdrFormats: [], bitDepth: 10 },
      audio: [{ codec: "EAC3", channels: 5.1, language: "eng" }],
      subtitles: [{ language: "eng" }, { language: "dut" }],
      bitrate: 3140000,
      source: "donor:radarr",
    });
    expect(requests.filter((r) => r.includes("/movie"))).toHaveLength(1);
  });

  it("reads Sonarr episode files and resolves multi-episode files to every episode they carry", async () => {
    const snap = await readDonorFiles(http, { app: "sonarr", url: baseUrl, apiKey: "k" });
    expect(snap.items).toEqual([
      { provider: "tvdb", externalId: "268592", title: "The 100", hasFile: true },
    ]);
    expect(snap.files).toHaveLength(2);
    const pack = snap.files.find((f) => f.donorPath.endsWith("S01E02-E03.mkv"))!;
    expect(pack).toMatchObject({
      domain: "episode",
      season: 1,
      episodes: [2, 3],
      sizeBytes: 2000,
      resolution: 2160,
    });
    // one /episodefile + one /episode call per series — never one call per episode
    expect(requests.filter((r) => r.startsWith("/api/v3/episodefile"))).toHaveLength(1);
    expect(requests.filter((r) => r.startsWith("/api/v3/episode?"))).toHaveLength(1);
  });

  it("refuses donors without a file inventory contract", async () => {
    await expect(
      readDonorFiles(http, { app: "prowlarr", url: baseUrl, apiKey: "k" })
    ).rejects.toThrow(/radarr, sonarr and lidarr/);
  });
});

describe("path mapping", () => {
  it("maps by longest prefix, tolerates trailing slashes and leaves unmapped paths untouched", () => {
    const m = normalizeMappings([
      { from: "/data/", to: "/mnt/data" },
      { from: "/data/movies", to: "/Films/" },
    ]);
    expect(m.map((x) => x.from)).toEqual(["/data/movies", "/data"]);
    expect(mapPath("/data/movies/A (2001)/a.mkv", m)).toBe("/Films/A (2001)/a.mkv");
    expect(mapPath("/data/tv/B/b.mkv", m)).toBe("/mnt/data/tv/B/b.mkv");
    expect(mapPath("/datastore/x.mkv", m)).toBe("/datastore/x.mkv");
    expect(mapPath("C:\\media\\x.mkv", [{ from: "C:/media", to: "/Films" }])).toBe("/Films/x.mkv");
  });

  it("projects donor media info tolerantly", () => {
    expect(donorMediaInfo({ path: "/x/y.mp4" }, "sonarr")).toBeNull();
    expect(
      donorMediaInfo(
        {
          path: "/x/y.mp4",
          mediaInfo: { videoCodec: "h264", resolution: "bogus", runTime: "nope" },
        },
        "sonarr"
      )
    ).toMatchObject({
      container: "mp4",
      durationSeconds: null,
      video: { codec: "h264", width: null, height: null },
      audio: [],
    });
  });
});

describe("reconcileDonorFiles — movies", () => {
  const presentDisk = disk({
    "/Films/101 Dalmatians (1996)/101 Dalmatians (1996) - WEBDL-1080p h265 EAC3 5.1.mkv": 2097969583,
    "/Films/Ghost Movie (2001)/ghost.mkv": 120, // donor says 100 → size drift, disk wins
    "/Films/Not Migrated (2011)/nm.mkv": 50,
  });
  const rootExists = async (dir: string) => dir.startsWith("/Films");

  it("preview verifies, explains and links nothing", async () => {
    const { dalmatians } = await seedMovies();
    const snap = await readDonorFiles(http, { app: "radarr", url: baseUrl, apiKey: "k" });
    const report = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "preview",
      stat: presentDisk,
      rootExists,
    });
    expect(report.domain).toBe("movie");
    expect(report.counts).toMatchObject({
      donorItems: 5,
      donorItemsWithFiles: 4,
      donorFiles: 4,
      matchedIdentity: 3, // 11674, 999, 888 — 777 was never migrated
      verified: 2,
      sizeMismatch: 1,
      unverifiable: 1, // /Archive is not mounted
      missingOnDisk: 0,
      unmatchedItem: 1,
    });
    expect(report.changes).toEqual({
      assetsCreated: 2,
      assetsUpdated: 0,
      linksCreated: 2,
      representationsFilled: 0,
      markedMissing: 0,
    });
    expect(report.unmountedRoots).toEqual(["/Archive"]);
    expect(report.findings.unmatched[0]).toMatchObject({
      title: "Not Migrated",
      reason: "no Mediarr identity for tmdb:777",
    });
    expect(report.findings.sizeMismatch[0]).toMatchObject({
      title: "Ghost Movie",
      reason: expect.stringContaining("100 ≠ disk size 120"),
    });
    expect(report.findings.unverifiable[0]).toMatchObject({
      title: "Elsewhere",
      mediarrPath: "/Archive/Elsewhere (2012)/e.mkv",
    });
    // preview wrote nothing
    expect(await movieFiles(dalmatians)).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
  });

  it("apply links verified files to the default edition and is idempotent on the second run", async () => {
    const { dalmatians, ghost, noFile } = await seedMovies();
    const snap = await readDonorFiles(http, { app: "radarr", url: baseUrl, apiKey: "k" });
    const first = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: presentDisk,
      rootExists,
    });
    expect(first.changes).toEqual({
      assetsCreated: 2,
      assetsUpdated: 0,
      linksCreated: 2,
      representationsFilled: 0,
      markedMissing: 0,
    });

    const dal = await movieFiles(dalmatians);
    expect(dal).toHaveLength(1);
    expect(dal[0]).toMatchObject({
      path: "/Films/101 Dalmatians (1996)/101 Dalmatians (1996) - WEBDL-1080p h265 EAC3 5.1.mkv",
      size_bytes: 2097969583,
      missing_since: null,
      import_quality: "WEBDL-1080p",
    });
    expect(JSON.parse(dal[0]!.media_info as string)).toMatchObject({
      source: "donor:radarr",
      video: { height: 1080 },
    });
    const ghostFiles = await movieFiles(ghost);
    expect(ghostFiles[0]).toMatchObject({ size_bytes: 120 }); // disk truth, not the donor's 100
    expect(await movieFiles(noFile)).toEqual([]);

    const before = await dbCtx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .orderBy("path")
      .execute();
    const second = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: presentDisk,
      rootExists,
    });
    expect(second.changes).toEqual({
      assetsCreated: 0,
      assetsUpdated: 0,
      linksCreated: 0,
      representationsFilled: 0,
      markedMissing: 0,
    });
    expect(second.counts.verified).toBe(2);
    const after = await dbCtx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .orderBy("path")
      .execute();
    // only verified_at moves; identity, size, links and media info are untouched
    expect(after.map(({ verified_at: _v, ...rest }) => rest)).toEqual(
      before.map(({ verified_at: _v, ...rest }) => rest)
    );
    expect(
      await dbCtx.handle.db.selectFrom("movie_edition_files").select("file_asset_id").execute()
    ).toHaveLength(2);
  });

  it("registers a selected new movie without refreshing or marking any existing file", async () => {
    const { dalmatians, ghost } = await seedMovies();
    const db = dbCtx.handle.db;
    const snap = await readDonorFiles(http, { app: "radarr", url: baseUrl, apiKey: "k" });
    const first = { ...snap, files: snap.files.filter(file=>file.externalId==="11674") };
    const second = { ...snap, files: snap.files.filter(file=>file.externalId==="999") };
    const options = async (snapshot: typeof snap, identityId: string) => {
      const id = "scoped-test-" + identityId;
      await db.insertInto("movie_editions").values({ id, movie_identity_id: identityId, name: null,
        is_default:1, created_at:new Date().toISOString() }).execute();
      return { mode: "apply" as const, stat: presentDisk, rootExists,
        reviewedMovieLinks: new Map([[snapshot.files[0]!.donorPath,{identityId,editionId:id}]]) };
    };
    const firstOptions = await options(first,dalmatians);
    const secondOptions = await options(second,ghost);
    expect((await db.transaction().execute(tx=>reconcileDonorFiles(tx, first, firstOptions))).changes.linksCreated).toBe(1);
    const existing = await movieFiles(dalmatians);
    const result = await db.transaction().execute(tx=>reconcileDonorFiles(tx, second, secondOptions));
    expect(result.changes).toEqual({ assetsCreated: 1, assetsUpdated: 0, linksCreated: 1, representationsFilled: 0, markedMissing: 0 });
    expect(await movieFiles(ghost)).toHaveLength(1);
    expect(await movieFiles(dalmatians)).toEqual(existing);
    await expect(db.transaction().execute(tx=>reconcileDonorFiles(tx, first, firstOptions))).rejects.toThrow("registered after review");
    expect(await movieFiles(dalmatians)).toEqual(existing);
  });

  it("marks a previously linked file missing when the disk lost it, and never deletes rows", async () => {
    const { dalmatians } = await seedMovies();
    const snap = await readDonorFiles(http, { app: "radarr", url: baseUrl, apiKey: "k" });
    await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: presentDisk,
      rootExists,
    });

    const laterDisk = disk({ "/Films/Ghost Movie (2001)/ghost.mkv": 120 });
    const report = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: laterDisk,
      rootExists,
    });
    expect(report.counts.missingOnDisk).toBe(1);
    expect(report.changes.markedMissing).toBe(1);
    const dal = await movieFiles(dalmatians);
    expect(dal).toHaveLength(1);
    expect(dal[0]!.missing_since).not.toBeNull();

    // the file comes back → row is revived, not duplicated
    const back = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: presentDisk,
      rootExists,
    });
    expect(back.changes).toMatchObject({ assetsCreated: 0, assetsUpdated: 1, linksCreated: 0 });
    expect((await movieFiles(dalmatians))[0]!.missing_since).toBeNull();
    expect(await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).toHaveLength(2);
  });

  it("forgets a movie's links to files missing for over a day once its donor file is verified", async () => {
    const { dalmatians } = await seedMovies();
    const db = dbCtx.handle.db;
    const snap = await readDonorFiles(http, { app: "radarr", url: baseUrl, apiKey: "k" });
    await reconcileDonorFiles(db, snap, { mode: "apply", stat: presentDisk, rootExists });
    const edition = await db.selectFrom("movie_editions").select("id")
      .where("movie_identity_id", "=", dalmatians).executeTakeFirstOrThrow();
    // the file the donor replaced long ago, and one that went missing an hour ago (maybe a remount)
    const assets = new FileAssetRepository(db);
    const stale = async (name: string, missingFor: number) => {
      const asset = await assets.upsertByPath({ path: `/Films/101 Dalmatians (1996)/${name}`, sizeBytes: 10 });
      await db.updateTable("file_assets").set({ missing_since: new Date(Date.now() - missingFor).toISOString() })
        .where("id", "=", asset.id).execute();
      await db.insertInto("movie_edition_files").values({ edition_id: edition.id, file_asset_id: asset.id }).execute();
      return asset.id;
    };
    const old = await stale("old-720p.mkv", 3 * 86_400_000);
    const recent = await stale("recent.mkv", 3_600_000);
    expect(await movieFiles(dalmatians)).toHaveLength(3);

    const preview = await reconcileDonorFiles(db, snap, { mode: "preview", stat: presentDisk, rootExists });
    expect(preview.changes.staleLinksRemoved).toBeUndefined();
    expect(await movieFiles(dalmatians)).toHaveLength(3);

    const report = await reconcileDonorFiles(db, snap, { mode: "apply", stat: presentDisk, rootExists });
    expect(report.changes.staleLinksRemoved).toBe(1);
    const linked = (await movieFiles(dalmatians)).map((row) => row.path).sort();
    expect(linked).toEqual([
      "/Films/101 Dalmatians (1996)/101 Dalmatians (1996) - WEBDL-1080p h265 EAC3 5.1.mkv",
      "/Films/101 Dalmatians (1996)/recent.mkv",
    ]);
    // the file records stay; only the link went
    const ids = (await db.selectFrom("file_assets").select("id").execute()).map((row) => row.id);
    expect(ids).toEqual(expect.arrayContaining([old, recent]));
  });

  it("fills the realized representation slot by resolution when HD/UHD slots exist", async () => {
    const { dalmatians } = await seedMovies();
    const edition = await dbCtx.handle.db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", dalmatians)
      .executeTakeFirstOrThrow();
    const now = new Date().toISOString();
    for (const key of ["1080p", "2160p"]) {
      await dbCtx.handle.db
        .insertInto("movie_representations")
        .values({
          id: `rep-${key}`,
          edition_id: edition.id,
          slot_key: key,
          quality_profile_id: null,
          root_folder_id: null,
          monitored: 1,
          status: "wanted",
          created_at: now,
          updated_at: now,
        })
        .execute();
    }
    const snap = await readDonorFiles(http, { app: "radarr", url: baseUrl, apiKey: "k" });
    const report = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: presentDisk,
      rootExists,
    });
    expect(report.changes.representationsFilled).toBe(1);
    const reps = await dbCtx.handle.db
      .selectFrom("movie_representations")
      .select(["slot_key", "status"])
      .where("edition_id", "=", edition.id)
      .orderBy("slot_key")
      .execute();
    expect(reps).toEqual([
      { slot_key: "1080p", status: "filled" },
      { slot_key: "2160p", status: "wanted" },
    ]);
    const again = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: presentDisk,
      rootExists,
    });
    expect(again.changes.representationsFilled).toBe(0);
  });

  it.each(["movie", "series"] as const)(
    "registers an existing %s file in the assigned HD slot without filling UHD",
    async (domain) => {
      const db = dbCtx.handle.db;
      const movie = domain === "movie";
      const owner = movie ? (await seedMovies()).dalmatians : await seedSeries();
      const snapshot = await readDonorFiles(http, {
        app: movie ? "radarr" : "sonarr", url: baseUrl, apiKey: "k",
      });
      const file = snapshot.files.find((candidate) => candidate.resolution === 1080)!;
      const roots = ["hd", "uhd"].map((id) => ({
        id, domain, path: id === "hd" ? (movie ? "/Films" : "/Series") : "/UHD",
        label: id, created_at: new Date().toISOString(),
      }));
      await db.insertInto("root_folders").values(roots).execute();
      const profile = await new RepresentationProfileRepository(db).create({
        domain, name: "HD and UHD",
        slots: roots.map((root, index) => ({
          key: index === 0 ? "1080p" : "2160p", label: root.label, rootFolderId: root.id,
          qualityProfileId: null, clientTag: null, required: true,
        })),
      });
      await db.updateTable(movie ? "movies" : "series").set({ representation_profile_id: profile })
        .where("identity_id", "=", owner).execute();
      const reps = () => db.selectFrom(movie ? "movie_representations" : "episode_representations")
        .select(["slot_key", "status", "monitored"]).execute();
      const options = { stat: disk({ [file.donorPath]: file.sizeBytes }), rootExists: async () => true };
      const one = { ...snapshot, files: [file] };
      const preview = await reconcileDonorFiles(db, one, { ...options, mode: "preview" });
      expect(preview.changes.representationsFilled).toBe(1);
      expect(await reps()).toEqual([]);
      const unknown = await reconcileDonorFiles(db, {
        ...one, files: [{ ...file, resolution: null }],
      }, { ...options, mode: "preview" });
      expect(unknown.changes.representationsFilled).toBe(0);
      const result = await reconcileDonorFiles(db, one, { ...options, mode: "apply" });
      expect(result.changes.representationsFilled).toBe(1);
      expect(await reps()).toEqual([{ slot_key: "1080p", status: "filled", monitored: 1 }]);
      const links = await db.selectFrom(movie ? "movie_representation_files" : "episode_representation_files")
        .select("file_asset_id").execute();
      expect(links).toHaveLength(1);
      const retry = await reconcileDonorFiles(db, one, { ...options, mode: "apply" });
      expect(retry.changes.representationsFilled).toBe(0);
    }
  );

  it("honours explicit path mappings and aborts cooperatively", async () => {
    await seedMovies();
    const snap: DonorFileSnapshot = {
      ...(await readDonorFiles(http, { app: "radarr", url: baseUrl, apiKey: "k" })),
    };
    const mapped = disk({
      "/mnt/movies/101 Dalmatians (1996)/101 Dalmatians (1996) - WEBDL-1080p h265 EAC3 5.1.mkv": 2097969583,
    });
    const report = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "preview",
      stat: mapped,
      rootExists: async (d) => d === "/mnt/movies",
      pathMappings: [{ from: "/Films", to: "/mnt/movies" }],
    });
    expect(report.counts.verified).toBe(1);
    expect(report.counts.missingOnDisk).toBe(1); // ghost.mkv is not on the mapped disk
    expect(report.unmountedRoots).toEqual(["/Archive"]);

    const ac = new AbortController();
    ac.abort();
    await expect(
      reconcileDonorFiles(dbCtx.handle.db, snap, {
        mode: "preview",
        stat: mapped,
        signal: ac.signal,
      })
    ).rejects.toThrow(/aborted/);
  });
});

describe("reconcileDonorFiles — episodes", () => {
  const seriesDisk = disk({
    "/Series/The 100/Season 01/The 100 - S01E01.mkv": 1000,
    "/Series/The 100/Season 01/The 100 - S01E02-E03.mkv": 2000,
  });

  it("links every episode a multi-episode file carries, exactly once, and reports unknown episodes", async () => {
    const seriesId = await seedSeries();
    const snap = await readDonorFiles(http, { app: "sonarr", url: baseUrl, apiKey: "k" });
    const first = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: seriesDisk,
    });
    expect(first.domain).toBe("series");
    expect(first.counts).toMatchObject({
      donorFiles: 2,
      matchedIdentity: 2,
      verified: 2,
      unmatchedEpisode: 0,
    });
    expect(first.changes).toMatchObject({ assetsCreated: 2, linksCreated: 3 });

    const links = await dbCtx.handle.db
      .selectFrom("episode_file_mappings")
      .innerJoin("episodes", "episodes.identity_id", "episode_file_mappings.episode_identity_id")
      .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
      .select(["episodes.episode_number", "file_assets.path"])
      .where("episodes.series_identity_id", "=", seriesId)
      .orderBy("episodes.episode_number")
      .execute();
    expect(links).toEqual([
      { episode_number: 1, path: "/Series/The 100/Season 01/The 100 - S01E01.mkv" },
      { episode_number: 2, path: "/Series/The 100/Season 01/The 100 - S01E02-E03.mkv" },
      { episode_number: 3, path: "/Series/The 100/Season 01/The 100 - S01E02-E03.mkv" },
    ]);

    const second = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: seriesDisk,
    });
    expect(second.changes).toEqual({
      assetsCreated: 0,
      assetsUpdated: 0,
      linksCreated: 0,
      representationsFilled: 0,
      markedMissing: 0,
    });

    // a donor file for an episode Mediarr never imported is reported, not invented
    const stranger: DonorFileSnapshot = {
      ...snap,
      files: [
        {
          ...snap.files[0]!,
          episodes: [9],
          donorPath: "/Series/The 100/Season 01/The 100 - S01E09.mkv",
        },
      ],
    };
    const report = await reconcileDonorFiles(dbCtx.handle.db, stranger, {
      mode: "preview",
      stat: disk({ "/Series/The 100/Season 01/The 100 - S01E09.mkv": 5 }),
    });
    expect(report.counts.unmatchedEpisode).toBe(1);
    expect(report.findings.unmatched[0]).toMatchObject({ reason: "Mediarr has no episode S01E09" });
  });
});

describe("reconcileDonorFiles — music (lidarr)", () => {
  const musicDisk = disk({
    "/Music/Elton John/Goodbye Yellow Brick Road (1973)/CD 01/01 - Funeral for a Friend + Love Lies Bleeding.flac": 671620210,
    "/Music/Elton John/Goodbye Yellow Brick Road (1973)/CD 02/01 - Candle in the Wind.flac": 30000000,
  });

  it("reads Lidarr track files with recordings/positions and links them by album alias + recording id", async () => {
    const snap = await readDonorFiles(http, { app: "lidarr", url: baseUrl, apiKey: "k" });
    expect(snap.items).toEqual([
      {
        provider: "musicbrainz",
        externalId: "b83bc61f-8451-4a5d-8b8e-7e9ed295e822",
        title: "Elton John",
        hasFile: true,
      },
    ]);
    expect(snap.files).toHaveLength(2);
    const pack = snap.files[0]!;
    expect(pack).toMatchObject({
      domain: "track",
      album: { musicbrainzId: "gybr-0000", title: "Goodbye Yellow Brick Road" },
      recordings: ["rec-ffaf", "rec-llb"],
      trackNumbers: [
        { disc: 1, track: 1 },
        { disc: 1, track: 2 },
      ],
      quality: "FLAC 24bit",
    });
    expect(pack.mediaInfo).toMatchObject({
      container: "flac",
      audio: [{ codec: "FLAC", channels: 6 }],
      bitrate: 8048000,
    });

    // seed the artist + album exactly as the Lidarr migration does
    const { MusicRepository } = await import("@mediarr/domain");
    const music = new MusicRepository(dbCtx.handle.db);
    const identities = new IdentityRepository(dbCtx.handle.db);
    const artistId = await music.createArtist({ name: "Elton John", monitored: true });
    await identities.setExternalAlias(artistId, {
      provider: "musicbrainz",
      namespace: "artist",
      value: "b83bc61f-8451-4a5d-8b8e-7e9ed295e822",
    });
    const { albumId, trackIds } = await music.addAlbum(artistId, {
      title: "Goodbye Yellow Brick Road",
      releaseYear: 1973,
      tracks: [
        { disc: 1, track: 1, title: "Funeral for a Friend", recordingId: "rec-ffaf" },
        { disc: 1, track: 2, title: "Love Lies Bleeding", recordingId: "rec-llb" },
        { disc: 2, track: 3, title: "Candle in the Wind" }, // no recording id → matched by position
        { disc: 2, track: 4, title: "Missing Track", recordingId: "rec-miss" },
      ],
    });
    await identities.setExternalAlias(albumId, {
      provider: "musicbrainz",
      namespace: "album",
      value: "gybr-0000",
    });

    const report = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: musicDisk,
      rootExists: async (d) => d === "/Music",
      pathMappings: [{ from: "/media", to: "/Music" }],
    });
    expect(report.domain).toBe("music");
    expect(report.counts).toMatchObject({
      donorFiles: 2,
      matchedIdentity: 2,
      verified: 2,
      unmatchedTrack: 0,
    });
    // one file backs two recordings; the second file is matched by (disc, track) position
    expect(report.changes).toMatchObject({ assetsCreated: 2, linksCreated: 3 });
    const mappings = await dbCtx.handle.db
      .selectFrom("track_file_mappings")
      .innerJoin("tracks", "tracks.id", "track_file_mappings.track_id")
      .innerJoin("file_assets", "file_assets.id", "track_file_mappings.file_asset_id")
      .select(["tracks.title", "file_assets.path"])
      .orderBy("tracks.title")
      .execute();
    expect(mappings.map((m) => [m.title, m.path.split("/").pop()])).toEqual([
      ["Candle in the Wind", "01 - Candle in the Wind.flac"],
      ["Funeral for a Friend", "01 - Funeral for a Friend + Love Lies Bleeding.flac"],
      ["Love Lies Bleeding", "01 - Funeral for a Friend + Love Lies Bleeding.flac"],
    ]);
    expect(trackIds).toHaveLength(4);

    const again = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "apply",
      stat: musicDisk,
      rootExists: async (d) => d === "/Music",
      pathMappings: [{ from: "/media", to: "/Music" }],
    });
    expect(again.changes).toEqual({
      assetsCreated: 0,
      assetsUpdated: 0,
      linksCreated: 0,
      representationsFilled: 0,
      markedMissing: 0,
    });

    // an unmounted music root is reported, never guessed
    const unmounted = await reconcileDonorFiles(dbCtx.handle.db, snap, {
      mode: "preview",
      stat: musicDisk,
      rootExists: async () => false,
    });
    expect(unmounted.counts.unverifiable).toBe(2);
    expect(unmounted.unmountedRoots).toEqual(["/media"]);
  });
});

describe("donor bitrate completeness", () => {
  it("requires both positive video and audio rates for video files", () => {
    const base = {
      path: "/films/movie.mkv",
      mediaInfo: {
        videoCodec: "h264",
        audioCodec: "aac",
        videoBitrate: 6000000,
        audioBitrate: 1024000,
      },
    };
    expect(donorMediaInfo(base, "radarr")).toMatchObject({
      bitrate: 7024000,
      bitrateCompleteness: "complete",
    });
    for (const videoBitrate of [undefined, null, 0, -1]) {
      expect(
        donorMediaInfo({ ...base, mediaInfo: { ...base.mediaInfo, videoBitrate } }, "radarr")
      ).toMatchObject({ bitrate: null, bitrateCompleteness: "incomplete" });
    }
    expect(
      donorMediaInfo({ ...base, mediaInfo: { ...base.mediaInfo, audioBitrate: null } }, "radarr")
    ).toMatchObject({ bitrate: null, bitrateCompleteness: "incomplete" });
  });
  it("accepts known audio-only rates but does not infer audio-only from absent video metadata", () => {
    expect(
      donorMediaInfo(
        { path: "/music/track.flac", mediaInfo: { audioCodec: "FLAC", audioBitRate: "8048 kbps" } },
        "lidarr"
      )
    ).toMatchObject({ bitrate: 8048000, bitrateCompleteness: "complete" });
    expect(
      donorMediaInfo({ path: "/films/movie.mkv", mediaInfo: { audioBitrate: 1024000 } }, "radarr")
    ).toMatchObject({ bitrate: null, bitrateCompleteness: "incomplete" });
  });
});

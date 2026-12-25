import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { applyPlan, planFromArr, readArrSnapshot } from "./index.js";

/**
 * P1C slice 1 — Lidarr artists arrive WITH their albums and tracks (fixture shapes mirror the live
 * Lidarr 2.x API observed on 2026-09-03: /artist, /album?artistId, /track?artistId). An artist that
 * was migrated earlier without albums is MERGED, not skipped; a second run adds nothing.
 */
const ARTISTS = [
  {
    id: 3,
    artistName: "Elton John",
    foreignArtistId: "b83bc61f-8451-4a5d-8b8e-7e9ed295e822",
    monitored: true,
    path: "/media/Elton John",
  },
  {
    id: 4,
    artistName: "No Albums Yet",
    foreignArtistId: "aaaaaaaa-0000-0000-0000-000000000004",
    monitored: false,
  },
];
const ALBUMS: Record<number, unknown[]> = {
  3: [
    {
      id: 23,
      title: "The One",
      foreignAlbumId: "364607c7-ae6f-3ec8-bb1a-fcee332497a7",
      albumType: "Album",
      releaseDate: "1992-02-22T00:00:00Z",
      monitored: true,
      artistId: 3,
    },
    {
      id: 54,
      title: "Goodbye Yellow Brick Road",
      foreignAlbumId: "gybr-0000",
      albumType: "Album",
      releaseDate: "1973-10-05T00:00:00Z",
      monitored: false,
      artistId: 3,
    },
  ],
  4: [],
};
const TRACKS: Record<number, unknown[]> = {
  3: [
    {
      id: 3715,
      albumId: 23,
      title: "Simple Life",
      trackNumber: "1",
      absoluteTrackNumber: 1,
      mediumNumber: 1,
      foreignTrackId: "ce14a639",
      foreignRecordingId: "ac3c6e01",
      duration: 386000,
      trackFileId: 96853,
      hasFile: true,
    },
    {
      id: 3716,
      albumId: 23,
      title: "The One",
      trackNumber: "2",
      absoluteTrackNumber: 2,
      mediumNumber: 1,
      foreignTrackId: "ce14a640",
      foreignRecordingId: "ac3c6e02",
      duration: 353000,
      trackFileId: 0,
      hasFile: false,
    },
    {
      id: 9001,
      albumId: 54,
      title: "Funeral for a Friend",
      trackNumber: "1",
      absoluteTrackNumber: 1,
      mediumNumber: 1,
      foreignTrackId: "ffaf",
      foreignRecordingId: "rec-ffaf",
      duration: 671000,
      trackFileId: 50272,
      hasFile: true,
    },
    {
      id: 9002,
      albumId: 54,
      title: "Candle in the Wind",
      trackNumber: "1",
      absoluteTrackNumber: 2,
      mediumNumber: 2,
      foreignTrackId: "citw",
      foreignRecordingId: "rec-citw",
      duration: 230000,
      trackFileId: 50273,
      hasFile: true,
    },
  ],
  4: [],
};

let server: Server;
let baseUrl: string;
let calls: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    calls.push(url.pathname + url.search);
    const send = (b: unknown): void => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(b));
    };
    if (req.headers["x-api-key"] !== "k") {
      res.statusCode = 401;
      return res.end();
    }
    const artistId = Number(url.searchParams.get("artistId"));
    switch (url.pathname) {
      case "/api/v1/system/status":
        return send({ version: "2.9.6" });
      case "/api/v1/artist":
        return send(ARTISTS);
      case "/api/v1/album":
        return send(ALBUMS[artistId] ?? []);
      case "/api/v1/track":
        return send(TRACKS[artistId] ?? []);
      case "/api/v1/trackfile":
      case "/api/v1/tag":
      case "/api/v1/rootfolder":
      case "/api/v1/indexer":
      case "/api/v1/qualityprofile":
      case "/api/v1/customformat":
      case "/api/v1/delayprofile":
      case "/api/v1/downloadclient":
        return send([]);
      case "/api/v1/config/naming":
        return send({});
      default:
        res.statusCode = 404;
        return res.end();
    }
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

describe("Lidarr artists with albums and tracks", () => {
  it("reads one /album and one /track call per artist and plans albums with the artist", async () => {
    const snap = await readArrSnapshot(http, { app: "lidarr", url: baseUrl, apiKey: "k" });
    expect(snap.artists).toHaveLength(2);
    expect(snap.albumsByArtistId.get(3)).toHaveLength(2);
    expect(snap.tracksByAlbumId.get(23)).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith("/api/v1/album"))).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith("/api/v1/track?"))).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith("/api/v1/trackfile?"))).toHaveLength(2);

    const plan = await planFromArr(dbCtx.handle.db, snap);
    const artists = plan.items.filter((i) => i.kind === "artist");
    expect(artists.map((a) => [a.name, a.action, a.detail])).toEqual([
      ["Elton John", "create", "2 albums, 4 tracks"],
      ["No Albums Yet", "create", "0 albums, 0 tracks"],
    ]);
    const payload = artists[0]!.payload as {
      albums: {
        title: string;
        tracks: { disc: number; track: number; recordingId: string | null }[];
      }[];
    };
    expect(payload.albums[1]!.tracks).toEqual([
      {
        disc: 1,
        track: 1,
        title: "Funeral for a Friend",
        recordingId: "rec-ffaf",
        trackId: "ffaf",
        durationSeconds: 671,
        monitored: true,
      },
      {
        disc: 2,
        track: 2,
        title: "Candle in the Wind",
        recordingId: "rec-citw",
        trackId: "citw",
        durationSeconds: 230,
        monitored: true,
      },
    ]);
  });

  it("applies albums/tracks with MusicBrainz aliases, merges an album-less existing artist, and is idempotent", async () => {
    const db = dbCtx.handle.db;
    const snap = await readArrSnapshot(http, { app: "lidarr", url: baseUrl, apiKey: "k" });
    // simulate the earlier artist-only migration for Elton John
    const first = await planFromArr(db, {
      ...snap,
      albumsByArtistId: new Map(),
      tracksByAlbumId: new Map(),
    });
    await applyPlan(db, first);
    expect(await db.selectFrom("album_groups").select("identity_id").execute()).toHaveLength(0);

    const plan = await planFromArr(db, snap);
    expect(plan.items.filter((i) => i.kind === "artist").map((a) => [a.name, a.action])).toEqual([
      ["Elton John", "merge"],
      ["No Albums Yet", "skip-exists"],
    ]);
    const result = await applyPlan(db, plan);
    expect(result.merged).toBe(1);
    expect(result.failed).toEqual([]);

    const albums = await db
      .selectFrom("album_groups")
      .select(["identity_id", "title", "release_year", "monitored", "album_type"])
      .orderBy("title")
      .execute();
    expect(albums.map((a) => [a.title, a.release_year, a.monitored, a.album_type])).toEqual([
      ["Goodbye Yellow Brick Road", 1973, 0, "album"],
      ["The One", 1992, 1, "album"],
    ]);
    const tracks = await db
      .selectFrom("tracks")
      .select(["disc_number", "track_number", "title", "recording_external_id", "duration_seconds"])
      .orderBy("title")
      .execute();
    expect(tracks).toHaveLength(4);
    expect(tracks.find((t) => t.title === "Candle in the Wind")).toMatchObject({
      disc_number: 2,
      track_number: 2,
      recording_external_id: "rec-citw",
      duration_seconds: 230,
    });
    const aliases = await db
      .selectFrom("external_aliases")
      .select(["namespace", "value"])
      .where("provider", "=", "musicbrainz")
      .execute();
    expect(
      aliases
        .filter((a) => a.namespace === "album")
        .map((a) => a.value)
        .sort()
    ).toEqual(["364607c7-ae6f-3ec8-bb1a-fcee332497a7", "gybr-0000"]);
    expect(await db.selectFrom("artists").select("identity_id").execute()).toHaveLength(2);

    // third run: everything known → skip, nothing duplicated
    const again = await planFromArr(db, snap);
    expect(
      again.items.filter((i) => i.kind === "artist").every((a) => a.action === "skip-exists")
    ).toBe(true);
    const r3 = await applyPlan(db, again);
    expect(r3).toMatchObject({ created: 0, merged: 0 });
    expect(await db.selectFrom("album_groups").select("identity_id").execute()).toHaveLength(2);
    expect(await db.selectFrom("tracks").select("id").execute()).toHaveLength(4);
  });

  it("merges a release a kept Lidarr gained later, and never duplicates id-less albums", async () => {
    const db = dbCtx.handle.db;
    await applyPlan(db, await planFromArr(db, await readArrSnapshot(http, { app: "lidarr", url: baseUrl, apiKey: "k" })));
    const added = {
      id: 77, title: "Songs from the West Coast", foreignAlbumId: "swc-0000",
      albumType: "Album", releaseDate: "2001-10-01T00:00:00Z", monitored: true, artistId: 3,
    };
    const idLess = { id: 78, title: "Bootleg", albumType: "Album", monitored: true, artistId: 3 };
    ALBUMS[3]!.push(added, idLess);
    try {
      const plan = await planFromArr(db, await readArrSnapshot(http, { app: "lidarr", url: baseUrl, apiKey: "k" }));
      expect(plan.items.find((i) => i.name === "Elton John")?.action).toBe("merge");
      const result = await applyPlan(db, plan);
      expect(result).toMatchObject({ merged: 1, failed: [] });
      const titles = (await db.selectFrom("album_groups").select("title").execute()).map((a) => a.title).sort();
      expect(titles).toEqual(["Goodbye Yellow Brick Road", "Songs from the West Coast", "The One"]);
      const again = await planFromArr(db, await readArrSnapshot(http, { app: "lidarr", url: baseUrl, apiKey: "k" }));
      expect(again.items.find((i) => i.name === "Elton John")?.action).toBe("skip-exists");
    } finally {
      ALBUMS[3]!.splice(2);
    }
  });
});

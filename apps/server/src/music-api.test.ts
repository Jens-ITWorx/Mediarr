import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Music catalogue (master TODO 091–096): artist search with disambiguation → release groups →
 * add from MusicBrainz (aliases, idempotent) → tracks resolved by a durable job. A local stub
 * stands in for MusicBrainz; every request must carry the identified User-Agent.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let stub: Server;
const seenAgents = new Set<string>();

const ARTIST = "83d91898-7763-47d7-b03b-b92132375c47";
const ARTIST2 = "5b11f4ce-a62d-471e-81fc-a69a8278c7da";
const RG1 = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
const RG2 = "f5093c06-23e3-404f-aeaa-40f72885ee3a";
const RG3 = "c0c1a5e2-2d16-4d64-9b31-2a8b7fb3c111";
const REL1 = "a8b3f2a1-0000-4000-8000-000000000001";
const REL2 = "a8b3f2a1-0000-4000-8000-000000000002";
const REL3 = "a8b3f2a1-0000-4000-8000-000000000003";
const REL4 = "a8b3f2a1-0000-4000-8000-000000000004";
const REC1 = "d943593d-0000-4000-8000-000000000001";
const REC2 = "d943593d-0000-4000-8000-000000000002";
const REC3 = "d943593d-0000-4000-8000-000000000003";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-music-api-"));
  stub = createServer((req, res) => {
    seenAgents.add(String(req.headers["user-agent"] ?? ""));
    const url = new URL(req.url ?? "/", "http://x");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/artist") {
      return res.end(
        JSON.stringify({
          artists: [
            {
              id: ARTIST,
              name: "Pink Floyd",
              "sort-name": "Pink Floyd",
              type: "Group",
              country: "GB",
              "life-span": { begin: "1965", ended: false },
              tags: [
                { name: "progressive rock", count: 9 },
                { name: "rock", count: 4 },
              ],
              score: 100,
            },
            {
              id: ARTIST2,
              name: "Pink",
              "sort-name": "Pink",
              type: "Person",
              country: "US",
              disambiguation: "US pop singer",
              "life-span": { begin: "1979-09-08" },
              score: 80,
            },
          ],
        })
      );
    }
    if (url.pathname === "/release-group") {
      return res.end(
        JSON.stringify({
          "release-group-count": 3,
          "release-groups": [
            {
              id: RG1,
              title: "The Dark Side of the Moon",
              "primary-type": "Album",
              "first-release-date": "1973-03-01",
            },
            {
              id: RG2,
              title: "Money",
              "primary-type": "Single",
              "first-release-date": "1973-05-07",
            },
            {
              id: RG3,
              title: "Pulse",
              "primary-type": "Album",
              "secondary-types": ["Live"],
              "first-release-date": "1995-05-29",
            },
          ],
        })
      );
    }
    if (url.pathname === "/release") {
      const requestedGroup = url.searchParams.get("release-group");
      if (requestedGroup === RG2 || requestedGroup === RG3) {
        return res.end(
          JSON.stringify({
            releases: [
              {
                id: requestedGroup === RG2 ? REL3 : REL4,
                title: requestedGroup === RG2 ? "Money" : "Pulse",
                date: requestedGroup === RG2 ? "1973-05-07" : "1995-05-29",
                country: "GB",
                status: "Official",
                media: [{ format: "CD", "track-count": 2 }],
              },
            ],
          })
        );
      }
      return res.end(
        JSON.stringify({
          releases: [
            {
              id: REL1,
              title: "The Dark Side of the Moon",
              date: "1973-03-01",
              country: "GB",
              status: "Official",
              media: [{ format: '12" Vinyl', "track-count": 2 }],
            },
            {
              id: REL2,
              title: "The Dark Side of the Moon",
              date: "2011-09-26",
              country: "XE",
              status: "Official",
              disambiguation: "Immersion box",
              media: [{ format: "CD", "track-count": 3 }],
            },
          ],
        })
      );
    }
    if (url.pathname === `/release/${REL3}` || url.pathname === `/release/${REL4}`) {
      const money = url.pathname === `/release/${REL3}`;
      return res.end(
        JSON.stringify({
          id: money ? REL3 : REL4,
          "release-group": { id: money ? RG2 : RG3 },
          title: money ? "Money" : "Pulse",
          date: money ? "1973-05-07" : "1995-05-29",
          country: "GB",
          media: [
            {
              position: 1,
              format: "CD",
              "track-count": 2,
              tracks: [
                { position: 1, title: "Speak to Me", length: 90000, recording: { id: REC1 } },
                { position: 2, title: "Breathe", length: 163000, recording: { id: REC2 } },
              ],
            },
          ],
        })
      );
    }
    if (url.pathname === `/release/${REL2}`) {
      return res.end(
        JSON.stringify({
          id: REL2,
          "release-group": { id: RG1 },
          title: "The Dark Side of the Moon",
          date: "2011-09-26",
          country: "XE",
          media: [
            {
              position: 1,
              format: "CD",
              "track-count": 3,
              tracks: [
                { position: 1, title: "Speak to Me", length: 90000, recording: { id: REC1 } },
                { position: 2, title: "Breathe", length: 163000, recording: { id: REC2 } },
                { position: 3, title: "On the Run", length: 225000, recording: { id: REC3 } },
              ],
            },
          ],
        })
      );
    }
    if (url.pathname === `/release/${REL1}`) {
      return res.end(
        JSON.stringify({
          id: REL1,
          "release-group": { id: RG1 },
          title: "The Dark Side of the Moon",
          date: "1973-03-01",
          country: "GB",
          media: [
            {
              position: 1,
              format: '12" Vinyl',
              "track-count": 2,
              tracks: [
                { position: 1, title: "Speak to Me", length: 90000, recording: { id: REC1 } },
                { position: 2, title: "Breathe", length: 163000, recording: { id: REC2 } },
              ],
            },
          ],
        })
      );
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  process.env.MUSICBRAINZ_ENDPOINT = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: ["127.0.0.1"] },
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  delete process.env.MUSICBRAINZ_ENDPOINT;
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  stub.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function api(method: string, url: string, body?: unknown) {
  return app.inject({
    method: method as "GET",
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
}

async function waitJob(jobId: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const row = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["status"])
      .where("id", "=", jobId)
      .executeTakeFirst();
    if (
      row &&
      (row.status === "succeeded" || row.status === "failed" || row.status === "cancelled")
    )
      return row.status;
    await new Promise((r) => setTimeout(r, 40));
  }
  return "timeout";
}

describe("music: search → release groups → add from MusicBrainz", () => {
  let artistId: string;

  it.each([
    { name: "Valid artist", sortName: "x".repeat(301) },
    { name: "x".repeat(301) },
    { name: "\u0130".repeat(151) },
  ])("refuses Add metadata that would make sort-name review impossible", async (names) => {
    const db = dbCtx.handle.db;
    const before = await db.selectFrom("media_identities").selectAll().execute();
    const res = await api("POST", "/music/artists/from-musicbrainz", {
      mbid: randomUUID(), ...names, releaseGroups: [],
    });
    expect(res.statusCode).toBe(400);
    expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(before);
  });

  it.each([" ", "bad\u0001artist", "x".repeat(1001)])(
    "rejects invalid Add artist name %j before identity creation",
    async (name) => {
      const db = dbCtx.handle.db;
      const before = await db.selectFrom("media_identities").selectAll().execute();
      const res = await api("POST", "/music/artists/from-musicbrainz", {
        mbid: randomUUID(), name, releaseGroups: [],
      });
      expect(res.statusCode).toBe(400);
      expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(before);
    }
  );

  it.each([" ", "bad\u0001sort", "x".repeat(1001)])(
    "rejects invalid Add artist sort name %j before identity creation",
    async (sortName) => {
      const db = dbCtx.handle.db;
      const before = await db.selectFrom("media_identities").selectAll().execute();
      const res = await api("POST", "/music/artists/from-musicbrainz", {
        mbid: randomUUID(), name: "Valid artist", sortName, releaseGroups: [],
      });
      expect(res.statusCode).toBe(400);
      expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(before);
    }
  );

  it.each([" ", "bad\u0001title", "x".repeat(1001)])(
    "rejects invalid Add title %j as a client error with no partial batch",
    async (title) => {
      const db = dbCtx.handle.db;
      const before = await db.selectFrom("media_identities").selectAll().execute();
      const res = await api("POST", "/music/artists/from-musicbrainz", {
        mbid: randomUUID(), name: "Invalid title artist",
        releaseGroups: [
          { mbid: randomUUID(), title: "Valid first album", year: 2001, firstReleaseDate: "2001-02" },
          { mbid: randomUUID(), title, year: 2001, firstReleaseDate: "2001-02" },
        ],
      });
      expect(res.statusCode).toBe(400);
      expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(before);
    }
  );

  it.each(["2001-02-29", "2001-13", "2002-01", "2001\n"])(
    "rejects malformed/incoherent Add date %s before creating any identities or jobs",
    async (firstReleaseDate) => {
      const db = dbCtx.handle.db;
      const before = await db.selectFrom("media_identities").selectAll().execute();
      const jobs = await db.selectFrom("jobs").selectAll().execute();
      const res = await api("POST", "/music/artists/from-musicbrainz", {
        mbid: randomUUID(),
        name: "Invalid date artist",
        releaseGroups: [
          { mbid: randomUUID(), title: "Invalid date", year: 2001, firstReleaseDate },
        ],
      });
      expect(res.statusCode).toBe(400);
      expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(before);
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
    }
  );

  it("searches artists with disambiguation and marks ones already in the library", async () => {
    const res = await api("GET", "/music/search/artists?q=pink");
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      results: {
        mbid: string;
        name: string;
        disambiguation: string | null;
        type: string | null;
        country: string | null;
        begin: string | null;
        tags: string[];
        artistId: string | null;
      }[];
    }>();
    expect(body.results.map((r) => [r.name, r.type, r.country, r.disambiguation])).toEqual([
      ["Pink Floyd", "Group", "GB", null],
      ["Pink", "Person", "US", "US pop singer"],
    ]);
    expect(body.results[0]!.tags).toEqual(["progressive rock", "rock"]);
    expect(body.results[0]!.artistId).toBeNull();
    expect([...seenAgents].every((ua) => ua.startsWith("Mediarr/"))).toBe(true);
    expect((await api("GET", "/music/search/artists?q=p")).statusCode).toBe(400);
  });

  it("lists an artist's release groups with mapped album types", async () => {
    const res = await api("GET", `/music/search/artists/${ARTIST}/release-groups`);
    expect(res.json().releaseGroups[0]?.coverUrl).toMatch(/^\/api\/v1\/artwork\/search\//);
    expect(res.statusCode).toBe(200);
    const groups = res.json<{
      releaseGroups: {
        mbid: string;
        title: string;
        albumType: string;
        year: number | null;
        inLibrary: boolean;
      }[];
    }>().releaseGroups;
    // newest first
    expect(groups.map((g) => [g.title, g.albumType, g.year, g.inLibrary])).toEqual([
      ["Pulse", "live", 1995, false],
      ["Money", "single", 1973, false],
      ["The Dark Side of the Moon", "album", 1973, false],
    ]);
    expect((await api("GET", "/music/search/artists/not-an-mbid/release-groups")).statusCode).toBe(
      400
    );
  });

  it("adds the artist with selected release groups, records MBID aliases and resolves tracks in a job", async () => {
    const res = await api("POST", "/music/artists/from-musicbrainz", {
      mbid: ARTIST,
      name: "Pink Floyd",
      releaseGroups: [
        {
          mbid: RG1,
          title: "The Dark Side of the Moon",
          albumType: "album",
          year: 1973,
          firstReleaseDate: "1973-03-01",
        },
        { mbid: RG2, title: "Money", albumType: "single", year: 1973, monitored: false },
      ],
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<{
      artistId: string;
      created: boolean;
      albums: { albumId: string; status: string }[];
      trackJobs: number;
    }>();
    artistId = body.artistId;
    expect(body.created).toBe(true);
    expect(body.albums.map((a) => a.status)).toEqual(["added", "added"]);
    expect(body.trackJobs).toBe(2);

    // the track-resolve jobs run through the governor-paced provider
    const jobs = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["id"])
      .where("type", "=", "music.resolve-tracks")
      .execute();
    expect(jobs).toHaveLength(2);
    for (const j of jobs) expect(await waitJob(j.id)).toBe("succeeded");

    const detail = await api("GET", `/music/artists/${artistId}`);
    expect(detail.statusCode).toBe(200);
    const d = detail.json<{
      artist: { name: string; musicbrainzId: string; monitored: boolean };
      albums: { title: string; monitored: boolean; trackCount: number; albumType: string }[];
    }>();
    expect(d.artist).toMatchObject({ name: "Pink Floyd", musicbrainzId: ARTIST, monitored: true });
    expect(d.albums.map((a) => [a.title, a.albumType, a.monitored, a.trackCount])).toEqual([
      ["Money", "single", false, 2],
      ["The Dark Side of the Moon", "album", true, 2],
    ]);
    const album = await api("GET", `/music/albums/${body.albums[0]!.albumId}`);
    expect((await api("GET", `/music/artists/${artistId}`)).json().albums).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "The Dark Side of the Moon",
          firstReleaseDate: "1973-03-01",
          releaseYear: 1973,
          defaultTrackCount: 2,
          presentDefaultTrackCount: 0,
          posterUrl: null,
        }),
      ])
    );
    expect(
      album.json<{
        editions: { tracks: { title: string; recordingExternalId: string }[]; discCount: number }[];
      }>().editions[0]
    ).toMatchObject({
      discCount: 1,
      tracks: [
        { title: "Speak to Me", recordingExternalId: REC1 },
        { title: "Breathe", recordingExternalId: REC2 },
      ],
    });
  });

  it("is idempotent: the same MBID reuses the artist and skips known release groups; search shows it in the library", async () => {
    const res = await api("POST", "/music/artists/from-musicbrainz", {
      mbid: ARTIST,
      name: "Pink Floyd (again)",
      releaseGroups: [
        { mbid: RG1, title: "The Dark Side of the Moon" },
        { mbid: RG3, title: "Pulse", albumType: "live", year: 1995 },
      ],
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ artistId: string; created: boolean; albums: { status: string }[] }>();
    expect(body.artistId).toBe(artistId);
    expect(body.created).toBe(false);
    expect(body.albums.map((a) => a.status)).toEqual(["exists", "added"]);
    const artists = (await api("GET", "/music/artists")).json<{
      artists: { name: string; albumCount: number }[];
    }>().artists;
    expect(artists).toEqual([expect.objectContaining({ name: "Pink Floyd", albumCount: 3 })]);
    const search = (await api("GET", "/music/search/artists?q=pink")).json<{
      results: { artistId: string | null }[];
    }>();
    expect(search.results[0]!.artistId).toBe(artistId);
    const groups = (await api("GET", `/music/search/artists/${ARTIST}/release-groups`)).json<{
      releaseGroups: { inLibrary: boolean }[];
    }>().releaseGroups;
    expect(groups.map((g) => g.inLibrary)).toEqual([true, true, true]);

    const patch = await api("PATCH", `/music/artists/${artistId}`, {
      expectedMonitored: true,
      monitored: false,
    });
    expect(patch.statusCode).toBe(200);
    expect(
      (await api("GET", `/music/artists/${artistId}`)).json<{ artist: { monitored: boolean } }>()
        .artist.monitored
    ).toBe(false);
  });

  it("lists an album's editions and switches to a chosen release, refusing once files are mapped", async () => {
    const detail = (await api("GET", `/music/artists/${artistId}`)).json<{
      albums: { identityId: string; title: string }[];
    }>();
    const album = detail.albums.find((a) => a.title === "The Dark Side of the Moon")!;
    const releases = await api("GET", `/music/albums/${album.identityId}/releases`);
    expect(releases.statusCode).toBe(200);
    const body = releases.json<{
      currentReleaseMbid: string | null;
      locked: boolean;
      releases: {
        releaseMbid: string;
        country: string | null;
        formats: string[];
        trackCount: number;
        current: boolean;
        disambiguation: string | null;
      }[];
    }>();
    expect(body.currentReleaseMbid).toBe(REL1);
    expect(body.locked).toBe(false);
    expect(
      body.releases.map((r) => [
        r.releaseMbid,
        r.country,
        r.formats,
        r.trackCount,
        r.current,
        r.disambiguation,
      ])
    ).toEqual([
      [REL1, "GB", ['12" Vinyl'], 2, true, null],
      [REL2, "XE", ["CD"], 3, false, "Immersion box"],
    ]);

    const choose = await api("POST", `/music/albums/${album.identityId}/release`, {
      releaseMbid: REL2,
    });
    expect(choose.statusCode).toBe(200);
    expect(choose.json()).toMatchObject({
      ok: true,
      releaseMbid: REL2,
      tracks: 3,
      edition: "XE · 2011 · CD",
    });
    const agg = (await api("GET", `/music/albums/${album.identityId}`)).json<{
      editions: { name: string | null; tracks: { title: string }[] }[];
    }>();
    expect(agg.editions[0]!.name).toBe("XE · 2011 · CD");
    expect(agg.editions[0]!.tracks.map((t) => t.title)).toEqual([
      "Speak to Me",
      "Breathe",
      "On the Run",
    ]);
    expect(
      (await api("GET", `/music/albums/${album.identityId}/releases`)).json<{
        currentReleaseMbid: string;
      }>().currentReleaseMbid
    ).toBe(REL2);

    // a file on disk fixes the edition
    const editionTracks = (await api("GET", `/music/albums/${album.identityId}`)).json<{
      editions: { tracks: { id: string; title: string }[] }[];
    }>().editions[0]!.tracks;
    const track = editionTracks.find((tr) => tr.title === "Breathe")!;
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: "fa-breathe",
        path: "/Muziek/breathe.flac",
        size_bytes: 1,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: null,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("track_file_mappings")
      .values({ track_id: track.id, file_asset_id: "fa-breathe" })
      .execute();
    const refused = await api("POST", `/music/albums/${album.identityId}/release`, {
      releaseMbid: REL1,
    });
    expect(refused.statusCode).toBe(409);
    expect(
      (await api("GET", `/music/albums/${album.identityId}/releases`)).json<{ locked: boolean }>()
        .locked
    ).toBe(true);
    expect(
      (
        await api("PATCH", `/music/albums/${album.identityId}`, {
          expectedMonitored: true,
          expectedArtistId: artistId,
          expectedArtistMonitored: false,
          monitored: false,
        })
      ).statusCode
    ).toBe(200);
  });

  it.each([
    { name: "  Bj\u00f6rk  ", sortName: "  Bj\u00f6rk, Artist  " },
    { name: "x".repeat(1000), sortName: "y".repeat(300) },
  ])("preserves valid Add artist spelling and reviewable sort name through HTTP", async (names) => {
    const response = await api("POST", "/music/artists/from-musicbrainz", {
      mbid: randomUUID(), ...names, releaseGroups: [],
    });
    expect(response.statusCode).toBe(201);
    const stored = await dbCtx.handle.db.selectFrom("artists")
      .select(["name", "sort_name"]).where("name", "=", names.name).executeTakeFirst();
    expect(stored).toEqual({ name: names.name, sort_name: names.sortName });
  });
});

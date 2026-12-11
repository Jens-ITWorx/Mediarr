import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository, MetadataRepository, MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { partialDateInWindow } from "./services/musicUpcoming.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let root: string;
let cookie: string;

const call = (method: "GET" | "POST", url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "mediarr-ux-media-"));
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, { dataDir: root, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: root, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(root, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((value) => value.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(root, { recursive: true, force: true });
});

describe("OM008 music new and upcoming", () => {
  it("places month and day dates in the window and only counts year-only dates", () => {
    expect(partialDateInWindow("2026-11-05", "2026-10-11", "2027-01-09")).toBe(true);
    expect(partialDateInWindow("2026-12", "2026-10-11", "2027-01-09")).toBe(true);
    expect(partialDateInWindow("2026", "2026-10-11", "2027-01-09")).toBe(false);
    expect(partialDateInWindow("2026-09-30", "2026-10-11", "2027-01-09")).toBe(false);
  });

  it("lists releases of followed artists with present, wanted and ignored status", async () => {
    const db = dbCtx.handle.db;
    const music = new MusicRepository(db);
    const followed = await music.createArtist({ name: "Followed" });
    const unfollowed = await music.createArtist({ name: "Unfollowed", monitored: false });
    const present = await music.addAlbum(followed, { title: "Out Now", tracks: [{ disc: 1, track: 1, title: "A" }] });
    const wanted = await music.addAlbum(followed, { title: "Soon", tracks: [{ disc: 1, track: 1, title: "B" }] });
    const ignored = await music.addAlbum(followed, { title: "Skipped", tracks: [{ disc: 1, track: 1, title: "C" }] });
    const old = await music.addAlbum(followed, { title: "Old", tracks: [{ disc: 1, track: 1, title: "D" }] });
    const other = await music.addAlbum(unfollowed, { title: "Other", tracks: [{ disc: 1, track: 1, title: "E" }] });
    const dates: [string, string][] = [
      [present.albumId, day(-5)],
      [wanted.albumId, day(20)],
      [ignored.albumId, day(10)],
      [old.albumId, day(-200)],
      [other.albumId, day(3)],
    ];
    for (const [id, date] of dates)
      await db.updateTable("album_groups").set({ first_release_date: date }).where("identity_id", "=", id).execute();
    await music.setAlbumMonitored(ignored.albumId, false);
    const asset = await new FileAssetRepository(db).upsertByPath({ path: path.join(root, "music", "a.flac"), sizeBytes: 10 });
    await music.mapFileToTracks(asset.id, present.trackIds);

    const response = await call("GET", "/music/upcoming");
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as { releases: { albumId: string; status: string; upcoming: boolean }[] };
    const byId = new Map(body.releases.map((release) => [release.albumId, release]));
    expect(byId.get(present.albumId)).toMatchObject({ status: "present", upcoming: false });
    expect(byId.get(wanted.albumId)).toMatchObject({ status: "wanted", upcoming: true });
    expect(byId.get(ignored.albumId)).toMatchObject({ status: "ignored" });
    expect(byId.has(old.albumId)).toBe(false);
    expect(byId.has(other.albumId)).toBe(false);
  });
});

describe("OM006 album comparison", () => {
  it("compares two albums that share a recording, read-only", async () => {
    const db = dbCtx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Compared" });
    const recording = randomUUID();
    const album = await music.addAlbum(artist, {
      title: "The Album",
      tracks: [
        { disc: 1, track: 1, title: "Hit", recordingId: recording, durationSeconds: 100 },
        { disc: 1, track: 2, title: "Deep cut", durationSeconds: 100 },
      ],
    });
    const single = await music.addAlbum(artist, {
      title: "The Single",
      albumType: "single",
      tracks: [{ disc: 1, track: 1, title: "Hit", recordingId: recording, durationSeconds: 100 }],
    });
    const files = new FileAssetRepository(db);
    const a = await files.upsertByPath({ path: path.join(root, "album", "01.flac"), sizeBytes: 10_000_000 });
    const b = await files.upsertByPath({ path: path.join(root, "album", "02.flac"), sizeBytes: 10_000_000 });
    const c = await files.upsertByPath({ path: path.join(root, "single", "01.mp3"), sizeBytes: 4_000_000 });
    await music.mapFileToTracks(a.id, [album.trackIds[0]!]);
    await music.mapFileToTracks(b.id, [album.trackIds[1]!]);
    await music.mapFileToTracks(c.id, [single.trackIds[0]!]);

    const response = await call("GET", `/music/albums/${album.albumId}/compare/${single.albumId}`);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as {
      left: { fileCount: number; trackCount: number; formats: { format: string }[]; averageBitrate: { bps: number; estimated: boolean } | null };
      right: { fileCount: number; formats: { format: string }[] };
      sharedRecordings: number;
    };
    expect(body.sharedRecordings).toBe(1);
    expect(body.left).toMatchObject({ fileCount: 2, trackCount: 2 });
    expect(body.left.formats[0]!.format).toBe("flac");
    expect(body.left.averageBitrate).toEqual({ bps: 800_000, estimated: true, files: 2 });
    expect(body.right.formats[0]!.format).toBe("mp3");
    expect((await call("GET", `/music/albums/${album.albumId}/compare/${randomUUID()}`)).statusCode).toBe(404);
  });
});

describe("OM031 and OM029 books", () => {
  let workId: string;
  beforeAll(async () => {
    const books = new BookRepository(dbCtx.handle.db);
    const author = await books.createAuthor({ name: "Followed Author" });
    workId = await books.addWork(author, { title: "Next Book", firstPublishedYear: new Date().getUTCFullYear() + 1 });
    await books.addWork(author, { title: "Old Book", firstPublishedYear: 1990 });
  });

  it("lists announced works of followed authors with their search state", async () => {
    const response = await call("GET", "/books/upcoming");
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as { works: { title: string; autoSearch: boolean }[] };
    expect(body.works.map((work) => work.title)).toEqual(["Next Book"]);
    expect(body.works[0]!.autoSearch).toBe(false);
  });

  it("resolves a conflict per field with compare-and-set and clears the candidates", async () => {
    const metadata = new MetadataRepository(dbCtx.handle.db);
    await metadata.setField(workId, "subtitle", "From the file", { provider: "manual" });
    await metadata.recordCandidate(workId, "subtitle", "From OpenLibrary", "openlibrary", 0.9);

    const stale = await call("POST", `/books/works/${workId}/metadata-conflicts`, {
      resolutions: [{ field: "subtitle", expectedValue: "Something else", choice: "candidate", provider: "openlibrary" }],
    });
    expect(stale.statusCode).toBe(409);

    const ok = await call("POST", `/books/works/${workId}/metadata-conflicts`, {
      resolutions: [{ field: "subtitle", expectedValue: "From the file", choice: "candidate", provider: "openlibrary" }],
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const field = await metadata.getField(workId, "subtitle");
    expect(field?.value).toBe("From OpenLibrary");
    expect(field?.locked).toBe(true);
    expect(await metadata.getCandidates(workId, "subtitle")).toEqual([]);
  });
});

describe("OM048 Audiobookshelf publication status", () => {
  it("is absent without an integration and reports the latest outcome with one", async () => {
    const db = dbCtx.handle.db;
    const repo = new AudiobookRepository(db);
    const work = await repo.findOrCreateWork(await repo.findOrCreateAuthor({ name: "Listener" }), { title: "Heard" });
    const published = await repo.createEdition({ workIdentityId: work, narrators: [], language: "en" });
    const never = await repo.createEdition({ workIdentityId: work, narrators: [], language: "nl" });

    let body = (await call("GET", "/audiobooks")).json() as {
      audiobookshelf: { enabled: boolean };
      editions: { id: string; absPublication?: unknown }[];
    };
    expect(body.audiobookshelf.enabled).toBe(false);
    expect(body.editions.find((edition) => edition.id === published)?.absPublication).toBeUndefined();

    await db
      .insertInto("integrations")
      .values({
        id: randomUUID(),
        kind: "audiobookshelf",
        name: "ABS",
        settings: "{}",
        enabled: 1,
        last_health: null,
        last_health_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    await runtime.events.append("audiobook.published", { resourceRef: `audiobook-edition:${published}`, payload: {} });
    body = (await call("GET", "/audiobooks")).json() as typeof body;
    expect(body.audiobookshelf.enabled).toBe(true);
    expect(body.editions.find((edition) => edition.id === published)?.absPublication).toMatchObject({ state: "published" });
    expect(body.editions.find((edition) => edition.id === never)?.absPublication).toBeNull();
  });
});

describe("OM063 comic covers job", () => {
  it("queues one job and reuses it while it is active", async () => {
    expect((await call("GET", "/comics/artwork-sweep")).json()).toEqual({ job: null });
    const first = await call("POST", "/comics/artwork-sweep", {});
    expect(first.statusCode, first.body).toBe(202);
    const second = await call("POST", "/comics/artwork-sweep", {});
    expect(second.json()).toMatchObject({ jobId: first.json().jobId, existing: true });
    const status = (await call("GET", "/comics/artwork-sweep")).json() as { job: { id: string; status: string } };
    expect(status.job.id).toBe(first.json().jobId);
  });
});

describe("FS092 episode replacement", () => {
  it("rejects unknown episodes and reasons", async () => {
    const unknown = await call("POST", `/series/${randomUUID()}/episodes/${randomUUID()}/replacement`, { reason: "damaged" });
    expect(unknown.statusCode).toBe(404);
    const invalid = await call("POST", `/series/${randomUUID()}/episodes/${randomUUID()}/replacement`, { reason: "delete" });
    expect(invalid.statusCode).toBe(400);
  });
});

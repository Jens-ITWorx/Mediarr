import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Master TODO 192 — the read-only Lidarr persona: scoped auth, stable ids, no mutation surface. */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let lidarrKey: string;
let radarrKey: string;

async function issue(scope: string, name: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/tokens",
    headers: { cookie },
    payload: { name, scopes: [scope] },
  });
  expect(res.statusCode).toBe(201);
  return res.json().token as string;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-lidarr-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  lidarrKey = await issue("compat:lidarr", "lidarr-client");
  radarrKey = await issue("compat:radarr", "seerr-radarr");

  const music = new MusicRepository(dbCtx.handle.db);
  const artist = await music.createArtist({ name: "Fixture Band" });
  await new IdentityRepository(dbCtx.handle.db).setExternalAlias(artist, {
    provider: "musicbrainz",
    namespace: "artist",
    value: "11111111-1111-4111-8111-111111111111",
  });
  await music.addAlbum(artist, {
    title: "First Light",
    releaseYear: 2004,
    tracks: [
      { disc: 1, track: 1, title: "One" },
      { disc: 1, track: 2, title: "Two" },
    ],
  });
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const get = (url: string, key = lidarrKey) =>
  app.inject({ method: "GET", url, headers: { "x-api-key": key } });

describe("Lidarr compatibility persona", () => {
  it("authenticates only compat:lidarr tokens", async () => {
    expect((await get("/compat/lidarr/api/v1/system/status", "")).statusCode).toBe(401);
    expect((await get("/compat/lidarr/api/v1/system/status", radarrKey)).statusCode).toBe(401);
    const status = await get("/compat/lidarr/api/v1/system/status");
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ appName: "Lidarr", readOnly: true });
    const query = await app.inject({
      method: "GET",
      url: `/compat/lidarr/api/v1/artist?apikey=${lidarrKey}`,
    });
    expect(query.statusCode).toBe(200);
  });

  it("lists artists and albums with stable numeric ids and MusicBrainz ids", async () => {
    const artists = (await get("/compat/lidarr/api/v1/artist")).json();
    expect(artists).toHaveLength(1);
    expect(artists[0]).toMatchObject({
      artistName: "Fixture Band",
      foreignArtistId: "11111111-1111-4111-8111-111111111111",
      statistics: { albumCount: 1 },
    });
    const again = (await get("/compat/lidarr/api/v1/artist")).json();
    expect(again[0].id).toBe(artists[0].id);

    const detail = await get(`/compat/lidarr/api/v1/artist/${artists[0].id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().statistics).toMatchObject({
      albumCount: 1,
      trackCount: 2,
      trackFileCount: 0,
    });
    expect((await get("/compat/lidarr/api/v1/artist/999999")).statusCode).toBe(404);

    const albums = (await get(`/compat/lidarr/api/v1/album?artistId=${artists[0].id}`)).json();
    expect(albums).toEqual([
      expect.objectContaining({
        title: "First Light",
        artistId: artists[0].id,
        releaseDate: "2004-01-01",
      }),
    ]);
    expect(albums[0].statistics).toMatchObject({ trackCount: 2, percentOfTracks: 0 });
    const all = (await get("/compat/lidarr/api/v1/album")).json();
    expect(all).toEqual([expect.objectContaining({ id: albums[0].id, artistId: artists[0].id })]);
    // an album id is not an artist id
    expect((await get(`/compat/lidarr/api/v1/artist/${albums[0].id}`)).statusCode).toBe(404);
  });

  it("serves the reference lists and exposes no mutation", async () => {
    expect((await get("/compat/lidarr/api/v1/rootfolder")).json()[0]).toMatchObject({ id: 1 });
    expect((await get("/compat/lidarr/api/v1/metadataprofile")).json()).toEqual([
      { id: 1, name: "Standard" },
    ]);
    expect((await get("/compat/lidarr/api/v1/qualityprofile")).statusCode).toBe(200);
    expect((await get("/compat/lidarr/api/v1/tag")).statusCode).toBe(200);
    const post = await app.inject({
      method: "POST",
      url: "/compat/lidarr/api/v1/artist",
      headers: { "x-api-key": lidarrKey },
      payload: { artistName: "x" },
    });
    expect(post.statusCode).toBeGreaterThanOrEqual(400);
    expect((await get("/compat/lidarr/api/v1/artist")).json()).toHaveLength(1);
  });
});

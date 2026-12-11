import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { statIdentity } from "@mediarr/storage";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { embeddedLyricsProvider, parseLrc, sidecarLyricsProvider } from "./services/lyrics.js";

describe("parseLrc", () => {
  it("parses timed lines, repeated stamps, headers and offset", () => {
    const parsed = parseLrc(
      "﻿[ar:Fixture Band]\n[ti:One]\n[offset:+500]\n[00:12.30]Second line\n[00:01.00][00:20.5]Chorus\nnot a stamp\n"
    );
    expect(parsed.synced).toBe(true);
    expect(parsed.tags).toEqual({ ar: "Fixture Band", ti: "One" });
    expect(parsed.lines).toEqual([
      { timeMs: 500, text: "Chorus" },
      { timeMs: 11_800, text: "Second line" },
      { timeMs: 20_000, text: "Chorus" },
    ]);
  });

  it("keeps plain lyrics untimed and strips control characters", () => {
    const parsed = parseLrc("\n\nFirst\u0007 verse\n\nSecond verse\n\n");
    expect(parsed.synced).toBe(false);
    expect(parsed.lines.map((line) => line.text)).toEqual(["First verse", "", "Second verse"]);
    expect(parsed.lines.every((line) => line.timeMs === null)).toBe(true);
  });
});

describe("embedded lyrics provider", () => {
  it("reads the ID3/Vorbis lyrics tag from the probe", async () => {
    const probe = JSON.stringify({
      format: {
        format_name: "flac",
        duration: "10",
        tags: { TITLE: "One", "lyrics-eng": "[00:02.00]Hello" },
      },
      streams: [{ codec_type: "audio", codec_name: "flac", channels: 2, sample_rate: "44100" }],
    });
    const lyrics = await embeddedLyricsProvider(async () => probe).find({ filePath: "x.flac" });
    expect(lyrics).toMatchObject({
      source: "embedded",
      synced: true,
      lines: [{ timeMs: 2000, text: "Hello" }],
    });
    const none = await embeddedLyricsProvider(async () =>
      probe.replace('"lyrics-eng":"[00:02.00]Hello"', '"COMMENT":"x"')
    ).find({ filePath: "x.flac" });
    expect(none).toBeNull();
    expect(
      await embeddedLyricsProvider(async () => "not json").find({ filePath: "x.flac" })
    ).toBeNull();
  });
});

describe("GET /music/tracks/:trackId/lyrics", () => {
  let ctx: TestDbContext;
  let dir: string;
  let root: string;
  let runtime: Runtime;
  let app: FastifyInstance;
  let cookie: string;
  let trackIds: string[];

  beforeAll(async () => {
    ctx = await createSqliteTestDb();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-lyrics-"));
    root = path.join(dir, "music");
    await mkdir(root);
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "fatal",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: root } };
    runtime = createRuntime(ctx.handle.db, { dataDir: dir, appConfig: config, pollMs: 20 });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "lyrics-admin", password: "correct-horse-battery" },
    });
    cookie = setup.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Fixture Band" });
    const album = await music.addAlbum(artist, {
      title: "First Light",
      tracks: [
        { disc: 1, track: 1, title: "Timed" },
        { disc: 1, track: 2, title: "Outside" },
        { disc: 1, track: 3, title: "Unmapped" },
        { disc: 1, track: 4, title: "No lyrics" },
      ],
    });
    trackIds = album.trackIds;
    const files = new FileAssetRepository(ctx.handle.db);
    const map = async (filePath: string, trackId: string) => {
      await writeFile(filePath, "synthetic audio");
      const file = await files.upsertByPath({ path: filePath, ...(await statIdentity(filePath)) });
      await music.mapFileToTracks(file.id, [trackId]);
    };
    await map(path.join(root, "01 Timed.flac"), trackIds[0]!);
    await writeFile(path.join(root, "01 Timed.lrc"), "[00:01.00]Hello\n[00:03.50]World\n");
    const outside = path.join(dir, "outside");
    await mkdir(outside);
    await map(path.join(outside, "02 Outside.flac"), trackIds[1]!);
    await writeFile(path.join(outside, "02 Outside.lrc"), "[00:01.00]Never served\n");
    await map(path.join(root, "04 No lyrics.flac"), trackIds[3]!);
  });

  afterAll(async () => {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  const lyrics = (trackId: string) =>
    app.inject({
      method: "GET",
      url: `/api/v1/music/tracks/${trackId}/lyrics`,
      headers: { cookie },
    });

  it("serves a sidecar .lrc for a mapped file inside the music root", async () => {
    const res = await lyrics(trackIds[0]!);
    expect(res.statusCode).toBe(200);
    expect(res.json().lyrics).toMatchObject({
      source: "sidecar-lrc",
      synced: true,
      lines: [
        { timeMs: 1000, text: "Hello" },
        { timeMs: 3500, text: "World" },
      ],
    });
  });

  it("never reads beside a file outside the library, and explains missing lyrics", async () => {
    expect((await lyrics(trackIds[1]!)).json()).toMatchObject({
      lyrics: null,
      reason: "outside-library",
    });
    expect((await lyrics(trackIds[2]!)).json()).toMatchObject({ lyrics: null, reason: "no-file" });
    expect((await lyrics(trackIds[3]!)).json()).toMatchObject({
      lyrics: null,
      reason: "not-found",
    });
  });

  it("prefers a .lrc over a .txt sidecar", async () => {
    await writeFile(path.join(root, "01 Timed.txt"), "Plain words");
    expect(
      (await sidecarLyricsProvider.find({ filePath: path.join(root, "01 Timed.flac") }))?.source
    ).toBe("sidecar-lrc");
    expect(
      (await sidecarLyricsProvider.find({ filePath: path.join(root, "missing.flac") })) ?? null
    ).toBeNull();
  });
});

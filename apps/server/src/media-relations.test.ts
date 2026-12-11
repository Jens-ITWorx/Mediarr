import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, MusicRepository } from "@mediarr/domain";
import { CreatorRepository } from "@mediarr/creator";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { titleCore } from "./services/mediaRelations.js";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-relations-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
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
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("suggested links from the library's own titles (SN105)", () => {
  it("folds soundtrack markers, years and articles into one comparable title", () => {
    expect(titleCore("Arrival (Original Motion Picture Soundtrack)")).toBe("arrival");
    expect(titleCore("The Arrival (2016)")).toBe("arrival");
    expect(titleCore("Arrival OST")).toBe("arrival");
    expect(titleCore("Arrival: Part Two")).toBe("arrival part two");
  });

  it("suggests the soundtrack album and leaves the confirmation to the operator", async () => {
    const movie = await new MovieRepository(dbCtx.handle.db).create({ title: "Suggestion Arrival", year: 2016 });
    const music = new MusicRepository(dbCtx.handle.db);
    const artist = await music.createArtist({ name: "Score Composer" });
    const { albumId } = await music.addAlbum(artist, { title: "Suggestion Arrival (Original Motion Picture Soundtrack)", tracks: [] });
    const { albumId: other } = await music.addAlbum(artist, { title: "Suggestion Arrival Live", tracks: [] });
    const ref = `movie:${movie}`;
    const before = await dbCtx.handle.db.selectFrom("media_relations").select("id").execute();
    const response = await app.inject({ url: `/api/v1/relations/suggestions?ref=${encodeURIComponent(ref)}`, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    const suggestions = response.json<{ suggestions: { fromRef: string; toRef: string; kind: string }[] }>().suggestions;
    expect(suggestions).toEqual([expect.objectContaining({ fromRef: ref, toRef: `album:${albumId}`, kind: "soundtrack" })]);
    expect(suggestions.some((s) => s.toRef === `album:${other}`)).toBe(false);
    // nothing stored by suggesting
    expect(await dbCtx.handle.db.selectFrom("media_relations").select("id").execute()).toHaveLength(before.length);
    // once confirmed through the normal route it is no longer suggested
    const created = await app.inject({ method: "POST", url: "/api/v1/relations", headers: { cookie }, payload: suggestions[0] ? { fromRef: suggestions[0].fromRef, toRef: suggestions[0].toRef, kind: suggestions[0].kind } : {} });
    expect(created.statusCode, created.body).toBe(201);
    const after = await app.inject({ url: `/api/v1/relations/suggestions?ref=${encodeURIComponent(ref)}`, headers: { cookie } });
    expect(after.json().suggestions).toEqual([]);
  });
});

describe("related media graph", () => {
  it("links a movie to its soundtrack, shows it from both sides and gates edits by mode", async () => {
    const movie = await new MovieRepository(dbCtx.handle.db).create({
      title: "Linked Film",
      year: 2010,
    });
    const music = new MusicRepository(dbCtx.handle.db);
    const artist = await music.createArtist({ name: "Composer" });
    const { albumId } = await music.addAlbum(artist, { title: "Linked Film OST", tracks: [] });
    const body = { fromRef: `movie:${movie}`, toRef: `album:${albumId}`, kind: "soundtrack" };
    await runtime.mode.setObserve(true);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/relations",
          headers: { cookie },
          payload: body,
        })
      ).statusCode
    ).toBe(503);
    await runtime.mode.setObserve(false);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/relations",
      headers: { cookie },
      payload: body,
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/relations",
          headers: { cookie },
          payload: body,
        })
      ).statusCode
    ).toBe(409);
    const fromMovie = (
      await app.inject({ url: `/api/v1/relations?ref=movie:${movie}`, headers: { cookie } })
    ).json();
    expect(fromMovie.relations).toEqual([
      expect.objectContaining({
        label: "Soundtrack",
        item: expect.objectContaining({ title: "Composer — Linked Film OST" }),
      }),
    ]);
    const fromAlbum = (
      await app.inject({ url: `/api/v1/relations?ref=album:${albumId}`, headers: { cookie } })
    ).json();
    expect(fromAlbum.relations[0]).toMatchObject({
      label: "Soundtrack of",
      item: { title: "Linked Film", route: `/movie/${movie}` },
    });
    const candidates = (
      await app.inject({ url: "/api/v1/relations/candidates?q=linked", headers: { cookie } })
    ).json();
    expect(candidates.candidates.map((c: { domain: string }) => c.domain).sort()).toEqual([
      "Album",
      "Movie",
    ]);
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/v1/relations/${created.json().id}`,
      headers: { cookie },
    });
    expect(removed.statusCode).toBe(200);
    expect(
      (
        await app.inject({ url: `/api/v1/relations?ref=movie:${movie}`, headers: { cookie } })
      ).json().relations
    ).toEqual([]);
  });

  it("links an artist to its music video and a track to a live performance (TODO 348)", async () => {
    const db = dbCtx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Video Band" });
    const album = await music.addAlbum(artist, {
      title: "Clips",
      tracks: [{ disc: 1, track: 1, title: "Signal Song" }],
    });
    const creator = new CreatorRepository(db);
    const video = (title: string) =>
      creator.upsertMedia({
        providerMediaId: title.replace(/\W/g, ""),
        title,
        url: `https://www.youtube.com/watch?v=${title.replace(/\W/g, "")}`,
        contentKind: "video",
      });
    const { id: clip } = await video("Signal Song (Official Video)");
    const { id: concert } = await video("Signal Song live at the Hall");
    const post = (payload: Record<string, string>) =>
      app.inject({ method: "POST", url: "/api/v1/relations", headers: { cookie }, payload });
    expect(
      (
        await post({
          fromRef: `artist:${artist}`,
          toRef: `creator-media:${clip}`,
          kind: "music-video",
        })
      ).statusCode
    ).toBe(201);
    expect(
      (
        await post({
          fromRef: `track:${album.trackIds[0]}`,
          toRef: `creator-media:${concert}`,
          kind: "live-performance",
        })
      ).statusCode
    ).toBe(201);
    const fromArtist = (
      await app.inject({ url: `/api/v1/relations?ref=artist:${artist}`, headers: { cookie } })
    ).json();
    expect(fromArtist.relations).toEqual([
      expect.objectContaining({
        label: "Music video",
        item: expect.objectContaining({ domain: "Video", route: `/creator-media/${clip}` }),
      }),
    ]);
    const fromVideo = (
      await app.inject({
        url: `/api/v1/relations?ref=creator-media:${concert}`,
        headers: { cookie },
      })
    ).json();
    expect(fromVideo.relations).toEqual([
      expect.objectContaining({
        label: "Live performance of",
        item: expect.objectContaining({
          domain: "Track",
          title: "Video Band — Signal Song (Clips)",
        }),
      }),
    ]);
    const candidates = (
      await app.inject({ url: "/api/v1/relations/candidates?q=signal", headers: { cookie } })
    ).json();
    expect(candidates.candidates.map((c: { domain: string }) => c.domain).sort()).toEqual([
      "Track",
      "Video",
      "Video",
    ]);
  });
});

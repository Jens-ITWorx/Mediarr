import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import * as artwork from "./routes/artwork.js";

for (const dialect of await testDialects())
  describe(`Album page API [${dialect.name}]`, () => {
    let app: Awaited<ReturnType<typeof buildApp>>;
    let runtime: ReturnType<typeof createRuntime>;
    let cleanup: () => Promise<void>;
    let dir: string;
    let cookie: string;
    beforeAll(async () => {
      const ctx = await dialect.create();
      cleanup = ctx.cleanup;
      dir = mkdtempSync(path.join(tmpdir(), "mediarr-album-page-"));
      runtime = createRuntime(ctx.handle.db, { dataDir: dir });
      app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "no-web"),
      });
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const music = new MusicRepository(ctx.handle.db);
      const artist = await music.createArtist({ name: "Paging Artist" });
      for (let i = 0; i < 4; i++) await music.addAlbum(artist, { title: `Album ${i}`, tracks: [] });
    });
    afterAll(async () => {
      vi.restoreAllMocks();
      await runtime?.stop();
      await app?.close();
      await cleanup?.();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });
    const get = (query: string) =>
      app.inject({ method: "GET", url: `/api/v1/music/albums${query}`, headers: { cookie } });
    it("keeps legacy envelope and enriches only requested page identities", async () => {
      const spy = vi
        .spyOn(artwork, "artworkPresence")
        .mockImplementation(async (_db, ids) => new Set(ids));
      const response = await get("?limit=2&offset=2");
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ total: 4, filteredTotal: 4, limit: 2, offset: 2 });
      expect(body.albums).toHaveLength(2);
      expect(spy.mock.calls.at(-1)![1]).toEqual(
        body.albums.map((album: { identityId: string }) => album.identityId)
      );
      for (const album of body.albums)
        expect(album.posterUrl).toBe(`/api/v1/artwork/poster/${album.identityId}`);
      const legacy = (await get("")).json();
      expect(Object.keys(legacy)).toEqual(["albums"]);
      expect(legacy.albums).toHaveLength(4);
      spy.mockRestore();
    });
    it("rejects malformed bounds and filters before enrichment", async () => {
      const spy = vi.spyOn(artwork, "artworkPresence");
      for (const query of [
        "?limit=0",
        "?limit=101",
        "?limit=1.2",
        "?limit=1e2",
        "?limit=",
        "?limit=2&offset=-1",
        "?limit=2&offset=1.5",
        "?limit=2&offset=9007199254740992",
        "?limit=2&monitored=yes",
        "?offset=2",
        "?q=Album",
        "?limit=2&limit=3",
      ])
        expect((await get(query)).statusCode, query).toBe(400);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });

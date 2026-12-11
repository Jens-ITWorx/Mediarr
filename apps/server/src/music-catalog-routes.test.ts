import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { IdentityRepository, MetadataRepository, MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects())
  describe(`Music catalog routes [${dialect.name}]`, () => {
    let app: Awaited<ReturnType<typeof buildApp>>;
    let runtime: ReturnType<typeof createRuntime>;
    let db: Awaited<ReturnType<typeof dialect.create>>["handle"]["db"];
    let cleanup: () => Promise<void>;
    let dir: string;
    let cookie: string;
    const artistMbid = randomUUID();
    const groupMbid = randomUUID();
    const page = {
      offset: 500,
      total: 501,
      nextOffset: null,
      skipped: 0,
      releaseGroups: [
        {
          mbid: groupMbid,
          title: "Late soundtrack",
          albumType: "album" as const,
          primaryType: "Album",
          secondaryTypes: ["Soundtrack", "Remix"],
          firstReleaseDate: "2026-01-01",
          year: 2026,
        },
      ],
    };
    beforeAll(async () => {
      const ctx = await dialect.create();
      db = ctx.handle.db;
      cleanup = ctx.cleanup;
      dir = mkdtempSync(path.join(tmpdir(), "mediarr-music-catalog-"));
      runtime = createRuntime(db, { dataDir: dir });
      vi.spyOn(runtime.musicBrainz, "listReleaseGroupsPage").mockResolvedValue(page);
      vi.spyOn(runtime.metadataGovernor, "schedule");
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
    });
    afterAll(async () => {
      await runtime?.stop();
      await app?.close();
      await cleanup?.();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });
    const get = (offset: string) =>
      app.inject({
        method: "GET",
        url: `/api/v1/music/search/artists/${artistMbid.toUpperCase()}/release-groups?offset=${offset}`,
        headers: { cookie },
      });

    it("forwards one requested page through the real governor and marks historical aliases in that page", async () => {
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Existing page artist" });
      const { albumId } = await music.addAlbum(artist, { title: "Known group", tracks: [] });
      await new IdentityRepository(db).setExternalAlias(albumId, {
        provider: "musicbrainz",
        namespace: "album",
        value: groupMbid.toUpperCase(),
      });
      vi.mocked(runtime.musicBrainz.listReleaseGroupsPage).mockClear();
      vi.mocked(runtime.metadataGovernor.schedule).mockClear();
      const response = await get("500");
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        artistMbid,
        offset: 500,
        total: 501,
        nextOffset: null,
        releaseGroups: [
          {
            mbid: groupMbid,
            inLibrary: true,
            primaryType: "Album",
            secondaryTypes: ["Soundtrack", "Remix"],
          },
        ],
      });
      expect(runtime.musicBrainz.listReleaseGroupsPage).toHaveBeenCalledExactlyOnceWith(
        artistMbid,
        500
      );
      expect(runtime.metadataGovernor.schedule).toHaveBeenCalledExactlyOnceWith(
        "musicbrainz",
        "foreground",
        expect.any(Function)
      );
    });

    it("recognizes a historical uppercase artist alias in lowercase search results", async () => {
      const mbid = randomUUID();
      const artistId = await new MusicRepository(db).createArtist({ name: "Historical artist" });
      await new IdentityRepository(db).setExternalAlias(artistId, {
        provider: "musicbrainz",
        namespace: "artist",
        value: mbid.toUpperCase(),
      });
      const search = vi.spyOn(runtime.musicBrainz, "searchArtists").mockResolvedValue([
        {
          mbid,
          name: "Historical artist",
          sortName: "Historical artist",
          disambiguation: null,
          type: null,
          country: null,
          begin: null,
          end: null,
          ended: false,
          tags: [],
          score: 100,
        },
      ]);
      try {
        const response = await app.inject({
          method: "GET",
          url: "/api/v1/music/search/artists?q=Historical",
          headers: { cookie },
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject({ results: [{ mbid, artistId }] });
        expect(search).toHaveBeenCalledExactlyOnceWith("Historical", 10);
      } finally {
        search.mockRestore();
      }
    });

    it("rejects malformed offsets before spending any provider request", async () => {
      vi.mocked(runtime.musicBrainz.listReleaseGroupsPage).mockClear();
      for (const invalid of ["-1", "1.5", "wat", "9007199254740992"])
        expect((await get(invalid)).statusCode).toBe(400);
      expect(runtime.musicBrainz.listReleaseGroupsPage).not.toHaveBeenCalled();
    });

    it("persists selected raw types atomically and retries without duplicate identities or intents", async () => {
      const mbid = randomUUID();
      const group = { ...page.releaseGroups[0]!, mbid: randomUUID(), monitored: false };
      const payload = { mbid, name: "Posted artist", monitored: false, releaseGroups: [group] };
      const post = () =>
        app.inject({
          method: "POST",
          url: "/api/v1/music/artists/from-musicbrainz",
          headers: { cookie },
          payload,
        });
      const first = await post();
      expect(first.statusCode, first.body).toBe(201);
      const retry = await post();
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json()).toMatchObject({
        artistId: first.json().artistId,
        created: false,
        albums: [{ albumId: first.json().albums[0].albumId, status: "exists" }],
      });
      const metadata = new MetadataRepository(db);
      const albumId = first.json().albums[0].albumId as string;
      expect(await metadata.getField(albumId, "primaryType")).toMatchObject({
        value: "Album",
        sourceProvider: "musicbrainz",
        sourceId: group.mbid,
      });
      expect(await metadata.getField(albumId, "secondaryTypes")).toMatchObject({
        value: ["Soundtrack", "Remix"],
      });
      expect(
        await db
          .selectFrom("jobs")
          .selectAll()
          .where("resource_ref", "=", `album:${albumId}`)
          .execute()
      ).toHaveLength(1);
      expect((await new MusicRepository(db).getAlbum(albumId))?.monitored).toBe(false);
    });

    it("allows page inspection in Observe while refusing adoption", async () => {
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/v1/operations/observe",
            headers: { cookie },
            payload: { enabled: true },
          })
        ).statusCode
      ).toBe(200);
      try {
        expect((await get("500")).statusCode).toBe(200);
        expect(
          (
            await app.inject({
              method: "POST",
              url: "/api/v1/music/artists/from-musicbrainz",
              headers: { cookie },
              payload: { mbid: randomUUID(), name: "Denied", releaseGroups: [] },
            })
          ).statusCode
        ).toBe(503);
      } finally {
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: false },
        });
      }
    });
  });

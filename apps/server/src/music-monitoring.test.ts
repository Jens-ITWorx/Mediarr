import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { listWanted } from "./services/wanted.js";
import { setAlbumMonitoring } from "./services/musicMonitoring.js";

for (const dialect of await testDialects()) {
  describe(`Music monitoring [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-music-monitoring-"));
      const db = ctx.handle.db;
      const runtime = createRuntime(db, { dataDir: dir });
      const app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "none"),
      });
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const repo = new MusicRepository(db);
      const artist = await repo.createArtist({ name: "Monitoring Artist" });
      const otherArtist = await repo.createArtist({ name: "Other Artist" });
      const album = await repo.addAlbum(artist, {
        title: "Monitoring Album",
        releaseYear: 2020,
        tracks: [{ disc: 1, track: 1, title: "First Track" }],
      });
      const sibling = await repo.addAlbum(artist, { title: "Sibling Album", tracks: [] });
      const sentinel = path.join(dir, "untouched.bin");
      writeFileSync(sentinel, "unchanged synthetic media bytes");
      const assets = new FileAssetRepository(db);
      const asset = await assets.upsertByPath({ path: sentinel, sizeBytes: 31 });
      await repo.mapFileToTracks(asset.id, album.trackIds);
      await runtime.ownership.ingestLibraryFile(asset.id, sentinel);
      await assets.markMissing(asset.id);
      await runtime.engine.enqueue(
        "music.resolve-tracks",
        { albumId: album.albumId },
        { idempotencyKey: "monitoring-existing-intent" }
      );
      const api = (
        method: "GET" | "PATCH" | "POST",
        url: string,
        payload?: Record<string, unknown>
      ) =>
        app.inject({
          method,
          url: `/api/v1${url}`,
          headers: { cookie },
          ...(payload ? { payload } : {}),
        });
      const patchArtist = (body: Record<string, unknown>, id = artist) =>
        api("PATCH", `/music/artists/${id}`, body);
      const patchAlbum = (body: Record<string, unknown>, id = album.albumId) =>
        api("PATCH", `/music/albums/${id}`, body);
      const albumBody = (
        expectedMonitored: boolean,
        monitored: boolean,
        expectedArtistMonitored = true
      ) => ({ expectedMonitored, monitored, expectedArtistId: artist, expectedArtistMonitored });
      const snapshot = async () => ({
        artists: await db.selectFrom("artists").selectAll().orderBy("identity_id").execute(),
        albums: await db.selectFrom("album_groups").selectAll().orderBy("identity_id").execute(),
        editions: await db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
        tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
        mappings: await db
          .selectFrom("track_file_mappings")
          .selectAll()
          .orderBy("track_id")
          .orderBy("file_asset_id")
          .execute(),
        files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        bytes: readFileSync(sentinel).toString("hex"),
      });
      return {
        db,
        api,
        artist,
        otherArtist,
        album: album.albumId,
        sibling: sibling.albumId,
        patchArtist,
        patchAlbum,
        albumBody,
        snapshot,
        wanted: async () => (await listWanted(db, { state: "missing", domain: "music" })).items,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("reports Artist-suppressed Album preference consistently in detail, both lists and Wanted", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        expect((await f.wanted()).some((r) => r.id === f.album)).toBe(true);
        const paused = await f.patchArtist({ expectedMonitored: true, monitored: false });
        expect(paused.statusCode, paused.body).toBe(200);
        expect(paused.json().monitoring).toEqual({ artist: false, effective: false });
        const detail = (await f.api("GET", `/music/artists/${f.artist}`)).json();
        expect(detail.artist.monitoring).toEqual({ artist: false, effective: false });
        expect(
          (await f.api("GET", "/music/artists"))
            .json()
            .artists.find((r: { identityId: string }) => r.identityId === f.artist).monitoring
        ).toEqual({ artist: false, effective: false });
        expect(
          detail.albums.find((r: { identityId: string }) => r.identityId === f.album).monitoring
        ).toEqual({ album: true, artist: false, effective: false });
        for (const url of ["/music/albums", "/music/albums?limit=20&monitored=true"]) {
          const row = (await f.api("GET", url))
            .json()
            .albums.find((r: { identityId: string }) => r.identityId === f.album);
          expect(row.monitored).toBe(true);
          expect(row.monitoring).toEqual({ album: true, artist: false, effective: false });
        }
        expect((await f.wanted()).some((r) => r.id === f.album)).toBe(false);
        const after = await f.snapshot();
        expect({ ...after, artists: before.artists }).toEqual(before);
        expect(after.artists.find((r) => r.identity_id === f.otherArtist)).toEqual(
          before.artists.find((r) => r.identity_id === f.otherArtist)
        );
      } finally {
        await f.close();
      }
    });

    it("serves the album chip counts from a reused summary that follows every write", async () => {
      const f = await fixture();
      try {
        const page = async (url: string) => (await f.api("GET", url)).json();
        const first = await page("/music/albums?limit=20");
        expect(first.total).toBe(2);
        // Paging and sorting reuse the same summary; a write outside any route invalidates it.
        expect((await page("/music/albums?limit=1&offset=1&sort=added")).total).toBe(2);
        await new MusicRepository(f.db).addAlbum(f.otherArtist, {
          title: "Late Album",
          tracks: [],
        });
        const after = await page("/music/albums?limit=20");
        expect(after.total).toBe(3);
        expect(after.albums).toHaveLength(3);
        expect((await page("/music/albums?limit=20&monitored=true")).filteredTotal).toBe(
          after.albums.filter((a: { monitored: boolean }) => a.monitored).length
        );
      } finally {
        await f.close();
      }
    });

    it("changes only one Album setting and preserves paused Artist suppression, siblings and prior intents", async () => {
      const f = await fixture();
      try {
        await f.patchArtist({ expectedMonitored: true, monitored: false });
        const before = await f.snapshot();
        const paused = await f.patchAlbum(f.albumBody(true, false, false));
        expect(paused.statusCode, paused.body).toBe(200);
        const resumed = await f.patchAlbum(f.albumBody(false, true, false));
        expect(resumed.statusCode, resumed.body).toBe(200);
        expect(resumed.json().monitoring).toEqual({ album: true, artist: false, effective: false });
        expect(await f.snapshot()).toEqual(before);
        expect((await f.wanted()).some((r) => r.id === f.album)).toBe(false);
        expect(
          (await f.patchArtist({ expectedMonitored: false, monitored: true })).statusCode
        ).toBe(200);
        expect((await f.wanted()).some((r) => r.id === f.album)).toBe(true);
      } finally {
        await f.close();
      }
    });

    it("refuses stale, foreign-parent and strict-payload edits without mutation", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        expect(
          (await f.patchArtist({ expectedMonitored: false, monitored: true })).statusCode
        ).toBe(409);
        expect((await f.patchAlbum(f.albumBody(false, true))).statusCode).toBe(409);
        expect(
          (await f.patchAlbum({ ...f.albumBody(true, false), expectedArtistId: f.otherArtist }))
            .statusCode
        ).toBe(409);
        expect((await f.patchAlbum(f.albumBody(true, false, false))).statusCode).toBe(409);
        for (const body of [
          { monitored: false },
          { expectedMonitored: true, monitored: false, extra: true },
          { expectedMonitored: 1, monitored: false },
        ]) {
          expect((await f.patchArtist(body)).statusCode).toBe(400);
        }
        expect((await f.patchAlbum({ expectedMonitored: true, monitored: false })).statusCode).toBe(
          400
        );
        expect((await f.patchAlbum({ ...f.albumBody(true, false), extra: true })).statusCode).toBe(
          400
        );
        expect(
          (await f.patchArtist({ expectedMonitored: true, monitored: false }, "missing")).statusCode
        ).toBe(404);
        expect((await f.patchAlbum(f.albumBody(true, false), "missing")).statusCode).toBe(404);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("allows only one concurrent stale-state winner for Artist and Album", async () => {
      const f = await fixture();
      try {
        const artistResults = await Promise.all([
          f.patchArtist({ expectedMonitored: true, monitored: false }),
          f.patchArtist({ expectedMonitored: true, monitored: false }),
        ]);
        expect(artistResults.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        const albumResults = await Promise.all([
          f.patchAlbum(f.albumBody(true, false, false)),
          f.patchAlbum(f.albumBody(true, false, false)),
        ]);
        expect(albumResults.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      } finally {
        await f.close();
      }
    });

    it("preserves no-op timestamps and refuses corrupt Artist/Album flags and changed Album ownership", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        expect((await f.patchArtist({ expectedMonitored: true, monitored: true })).statusCode).toBe(
          200
        );
        expect((await f.patchAlbum(f.albumBody(true, true))).statusCode).toBe(200);
        expect(await f.snapshot()).toEqual(before);
        await f.db
          .updateTable("artists")
          .set({ monitored: 2 })
          .where("identity_id", "=", f.artist)
          .execute();
        expect(
          (await f.api("GET", `/music/artists/${f.artist}`)).json().artist.monitoring
        ).toBeNull();
        expect(
          (await f.api("GET", "/music/artists"))
            .json()
            .artists.find((r: { identityId: string }) => r.identityId === f.artist).monitoring
        ).toBeNull();
        expect(
          (await f.patchArtist({ expectedMonitored: true, monitored: false })).statusCode
        ).toBe(409);
        expect((await f.patchAlbum(f.albumBody(true, false))).statusCode).toBe(409);
        await f.db
          .updateTable("artists")
          .set({ monitored: 1 })
          .where("identity_id", "=", f.artist)
          .execute();
        await f.db
          .updateTable("album_groups")
          .set({ monitored: 2 })
          .where("identity_id", "=", f.album)
          .execute();
        expect(
          (await f.api("GET", `/music/artists/${f.artist}`))
            .json()
            .albums.find((r: { identityId: string }) => r.identityId === f.album).monitoring
        ).toBeNull();
        expect((await f.patchAlbum(f.albumBody(false, true))).statusCode).toBe(409);
        await f.db
          .updateTable("album_groups")
          .set({ monitored: 1, artist_identity_id: f.otherArtist })
          .where("identity_id", "=", f.album)
          .execute();
        const changed = await f.snapshot();
        expect((await f.patchAlbum(f.albumBody(true, false))).statusCode).toBe(409);
        expect(await f.snapshot()).toEqual(changed);
      } finally {
        await f.close();
      }
    });

    if (dialect.name === "postgres")
      it("rolls back an Album edit if its Artist changes before the fresh parent read", async () => {
        const f = await fixture();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let reached!: () => void;
        const updateReturned = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let watchedQuery: unknown;
        try {
          const before = await f.snapshot();
          const guarded = f.db.withPlugin({
            transformQuery(args) {
              if (args.node.kind === "UpdateQueryNode") watchedQuery = args.queryId;
              return args.node;
            },
            async transformResult(args) {
              if (args.queryId === watchedQuery) {
                reached();
                await gate;
              }
              return args.result;
            },
          });
          const pending = setAlbumMonitoring(guarded, f.album, f.albumBody(true, false)).then(
            () => ({ status: 200 }),
            (error: unknown) => ({ status: (error as { statusCode: number }).statusCode })
          );
          await updateReturned;
          await f.db
            .updateTable("artists")
            .set({ monitored: 0 })
            .where("identity_id", "=", f.artist)
            .execute();
          release();
          expect(await pending).toEqual({ status: 409 });
          const after = await f.snapshot();
          expect(after.albums).toEqual(before.albums);
          expect({ ...after, artists: before.artists }).toEqual(before);
        } finally {
          release();
          await f.close();
        }
      });

    it("denies Observe and non-admin preference edits without mutation", async () => {
      const f = await fixture();
      try {
        await f.db
          .insertInto("app_settings")
          .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
          .execute();
        const before = await f.snapshot();
        expect(
          (await f.patchArtist({ expectedMonitored: true, monitored: false })).statusCode
        ).toBe(503);
        expect((await f.patchAlbum(f.albumBody(true, false))).statusCode).toBe(503);
        expect(await f.snapshot()).toEqual(before);
        await f.db
          .updateTable("app_settings")
          .set({ value: "0" })
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        expect(
          (await f.patchArtist({ expectedMonitored: true, monitored: false })).statusCode
        ).toBe(403);
        expect((await f.patchAlbum(f.albumBody(true, false))).statusCode).toBe(403);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });
  });
}

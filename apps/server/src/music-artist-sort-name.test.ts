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

for (const dialect of await testDialects()) {
  describe(`Music Artist sort name [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-music-sort-name-"));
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
        method: "GET" | "PATCH" | "POST" | "PUT",
        url: string,
        payload?: Record<string, unknown>
      ) =>
        app.inject({
          method,
          url: `/api/v1${url}`,
          headers: { cookie },
          ...(payload ? { payload } : {}),
        });
      const putSortName = (body: Record<string, unknown>, id = artist) =>
        api("PUT", `/music/artists/${id}/sort-name`, body);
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
        putSortName,
        snapshot,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("changes only reviewed library sort preference and ordering, preserving existing acquisition and media", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const changed = await f.putSortName({
          expectedSortName: "monitoring artist",
          sortName: "  zz Library sort  ",
        });
        expect(changed.statusCode, changed.body).toBe(200);
        expect(changed.json()).toMatchObject({ ok: true, sortName: "zz Library sort" });
        const after = await f.snapshot();
        const original = before.artists.find((a) => a.identity_id === f.artist)!;
        const edited = after.artists.find((a) => a.identity_id === f.artist)!;
        expect(edited).toMatchObject({
          ...original,
          sort_name: "zz Library sort",
          updated_at: expect.any(String),
        });
        expect({ ...after, artists: before.artists }).toEqual(before);
        const detail = await f.api("GET", `/music/artists/${f.artist}`);
        expect(detail.json().artist).toMatchObject({
          name: original.name,
          sortName: "zz Library sort",
        });
        const list = await f.api("GET", "/music/artists");
        expect(
          list
            .json()
            .artists.find((artist: { identityId: string }) => artist.identityId === f.artist)
        ).toMatchObject({ name: original.name, sortName: "zz Library sort" });
        const ordered = await new MusicRepository(f.db).listArtists();
        expect(ordered.map((a) => a.identityId)).toEqual([f.otherArtist, f.artist]);
      } finally {
        await f.close();
      }
    });

    it("preserves timestamps on a no-op and refuses stale and missing targets", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        expect(
          (
            await f.putSortName({
              expectedSortName: "monitoring artist",
              sortName: " monitoring artist ",
            })
          ).statusCode
        ).toBe(200);
        expect(await f.snapshot()).toEqual(before);
        expect(
          (await f.putSortName({ expectedSortName: "other value", sortName: "Replacement" }))
            .statusCode
        ).toBe(409);
        expect(
          (
            await f.putSortName(
              { expectedSortName: "monitoring artist", sortName: "Replacement" },
              "missing"
            )
          ).statusCode
        ).toBe(404);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("has exactly one winner for competing edits using the same reviewed string", async () => {
      const f = await fixture();
      try {
        const results = await Promise.all([
          f.putSortName({ expectedSortName: "monitoring artist", sortName: "First choice" }),
          f.putSortName({ expectedSortName: "monitoring artist", sortName: "Second choice" }),
        ]);
        expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        const stored = await f.db
          .selectFrom("artists")
          .selectAll()
          .where("identity_id", "=", f.artist)
          .executeTakeFirstOrThrow();
        expect(["First choice", "Second choice"]).toContain(stored.sort_name);
        expect(stored.name).toBe("Monitoring Artist");
      } finally {
        await f.close();
      }
    });

    it("keeps an exact raw old-value witness and rejects invalid/unknown field input", async () => {
      const f = await fixture();
      try {
        await f.db
          .updateTable("artists")
          .set({ sort_name: "  Raw review  " })
          .where("identity_id", "=", f.artist)
          .execute();
        const before = await f.snapshot();
        expect(
          (await f.putSortName({ expectedSortName: "Raw review", sortName: "Chosen sort" }))
            .statusCode
        ).toBe(409);
        expect(await f.snapshot()).toEqual(before);
        for (const input of [
          { sortName: "Chosen sort" },
          { expectedSortName: "  Raw review  ", sortName: " " },
          { expectedSortName: "  Raw review  ", sortName: "bad\u0000value" },
          { expectedSortName: "  Raw review  ", sortName: "bad\u0085value" },
          { expectedSortName: "  Raw review  ", sortName: "x".repeat(301) },
          {
            expectedSortName: "  Raw review  ",
            sortName: "Chosen sort",
            name: "Rename acquisition",
          },
          { expectedSortName: 3, sortName: "Chosen sort" },
        ])
          expect((await f.putSortName(input)).statusCode).toBe(400);
        expect(await f.snapshot()).toEqual(before);
        expect(
          (await f.putSortName({ expectedSortName: "  Raw review  ", sortName: "Chosen sort" }))
            .statusCode
        ).toBe(200);
      } finally {
        await f.close();
      }
    });

    it("does not let a fabricated normal witness normalize a corrupt blank stored preference", async () => {
      const f = await fixture();
      try {
        await f.db
          .updateTable("artists")
          .set({ sort_name: " " })
          .where("identity_id", "=", f.artist)
          .execute();
        const before = await f.snapshot();
        expect(
          (await f.putSortName({ expectedSortName: "monitoring artist", sortName: "Chosen sort" }))
            .statusCode
        ).toBe(409);
        expect(
          (await f.putSortName({ expectedSortName: " ", sortName: "Chosen sort" })).statusCode
        ).toBe(400);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("denies Observe and non-admin edits without changing persisted evidence", async () => {
      const f = await fixture();
      try {
        const body = { expectedSortName: "monitoring artist", sortName: "Chosen sort" };
        const before = await f.snapshot();
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        expect((await f.putSortName(body)).statusCode).toBe(403);
        await f.db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        await f.db
          .insertInto("app_settings")
          .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
          .execute();
        expect((await f.putSortName(body)).statusCode).toBe(503);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });
  });
}

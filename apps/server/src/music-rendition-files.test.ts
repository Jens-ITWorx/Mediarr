import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { loadConfig } from "@mediarr/config";
import { musicRenditionFilesSchema } from "@mediarr/contracts";
import {
  MusicRepository,
  FileAssetRepository,
  RootFolderRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())(
  "read-only Music rendition inventory [$name]",
  ({ create, name }) => {
    async function fixture() {
      const ctx = await create();
      const db = ctx.handle.db;
      const dir = await mkdtemp(path.join(tmpdir(), "mediarr-rendition-inventory-"));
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
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Slot inventory" });
      const album = await music.addAlbum(artist, {
        title: "Separate slots",
        tracks: [
          { disc: 1, track: 1, title: "One" },
          { disc: 1, track: 2, title: "Two" },
        ],
      });
      const slots: string[] = [];
      for (const key of ["flac", "mp3"]) {
        const root = await new RootFolderRepository(db).create({
          domain: "music",
          path: `/private/${key}`,
          label: key,
        });
        const profile = await new RepresentationProfileRepository(db).create({
          name: key,
          domain: "music",
          slots: [
            {
              key,
              label: key,
              rootFolderId: root,
              qualityProfileId: null,
              clientTag: null,
              required: true,
            },
          ],
        });
        const id = randomUUID();
        await db
          .insertInto("music_representations")
          .values({
            id,
            edition_id: album.editionId,
            slot_key: key,
            profile_id: profile,
            root_folder_id: root,
            audio_target: JSON.stringify({ version: 1, tier: "lossless" }),
            configuration_revision: "a".repeat(64),
            status: "prepared",
            created_at: new Date().toISOString(),
          })
          .execute();
        slots.push(id);
      }
      const link = async (slot: string, index: number, bytes = 100) => {
        const asset = await new FileAssetRepository(db).upsertByPath({
          path: `/private/${slot}/${index}.flac`,
          sizeBytes: bytes,
        });
        await db
          .insertInto("music_representation_files")
          .values({
            representation_id: slot,
            edition_id: album.editionId,
            track_id: album.trackIds[index]!,
            file_asset_id: asset.id,
          })
          .execute();
        return asset;
      };
      const get = (slot = slots[0]!, query = "", albumId = album.albumId) =>
        app.inject({
          method: "GET",
          url: `/api/v1/music/albums/${albumId}/representations/${slot}/tracks${query}`,
          headers: { cookie },
        });
      const cleanup = async () => {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        await rm(dir, { recursive: true, force: true });
      };
      return { db, music, album, slots, link, get, cleanup, app, runtime, cookie };
    }

    it("inspects exact-slot registered files without exposing roots or changing legacy projections", async () => {
      const ctx = await fixture();
      try {
        const legacy = await ctx.music.getAlbum(ctx.album.albumId);
        const first = await ctx.link(ctx.slots[0]!, 0, 100);
        await ctx.link(ctx.slots[1]!, 1, 900);
        const response = await ctx.get();
        expect(response.statusCode, response.body).toBe(200);
        const view = musicRenditionFilesSchema.parse(response.json());
        expect(view).toMatchObject({
          albumId: ctx.album.albumId,
          editionId: ctx.album.editionId,
          representationId: ctx.slots[0],
          page: { total: 2, offset: 0, limit: 25, hasMore: false, sort: "default" },
        });
        expect(view.rows).toMatchObject([
          {
            trackId: ctx.album.trackIds[0],
            state: "registered",
            file: { id: first.id, fileName: "0.flac", sizeBytes: 100 },
          },
          { trackId: ctx.album.trackIds[1], state: "unmapped", file: null },
        ]);
        expect(JSON.stringify(view)).not.toMatch(
          /\/private\/|root_folder|audio_target|configuration_revision|canAcquire|actor/
        );
        expect(await ctx.music.getAlbum(ctx.album.albumId)).toEqual(legacy);
        expect(await ctx.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
        expect(await ctx.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("sorts the complete slot before pagination with stable unknown-last sizes", async () => {
      const ctx = await fixture();
      try {
        const small = await ctx.link(ctx.slots[0]!, 0, 0);
        const large = await ctx.link(ctx.slots[0]!, 1, 900);
        const descending = musicRenditionFilesSchema.parse(
          (await ctx.get(undefined, "?sort=size-desc&limit=1")).json()
        );
        expect(descending.rows[0]?.file?.id).toBe(large.id);
        expect(descending.page).toMatchObject({ total: 2, hasMore: true, offset: 0, limit: 1 });
        expect(
          musicRenditionFilesSchema.parse(
            (await ctx.get(undefined, "?sort=size-desc&limit=1&offset=1")).json()
          ).rows[0]?.file?.id
        ).toBe(small.id);
        expect(
          musicRenditionFilesSchema.parse(
            (await ctx.get(undefined, "?sort=size-asc&limit=1")).json()
          ).rows[0]?.file?.id
        ).toBe(small.id);
        await ctx.db
          .updateTable("file_assets")
          .set({ size_bytes: -1 })
          .where("id", "=", small.id)
          .execute();
        for (const sort of ["size-asc", "size-desc"]) {
          const view = musicRenditionFilesSchema.parse(
            (await ctx.get(undefined, `?sort=${sort}`)).json()
          );
          expect(view.rows.map((row) => row.file?.sizeBytes)).toEqual([900, null]);
        }
        const beyond = musicRenditionFilesSchema.parse(
          (await ctx.get(undefined, "?offset=10000")).json()
        );
        expect(beyond.rows).toEqual([]);
        expect(beyond.page.hasMore).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it("retains historical ownership and missing registrations after configuration drift", async () => {
      const ctx = await fixture();
      try {
        const asset = await ctx.link(ctx.slots[0]!, 0);
        await ctx.db
          .updateTable("file_assets")
          .set({ missing_since: new Date().toISOString() })
          .where("id", "=", asset.id)
          .execute();
        await ctx.db
          .updateTable("music_representations")
          .set({ audio_target: "malformed", configuration_revision: "stale" })
          .where("id", "=", ctx.slots[0]!)
          .execute();
        const view = musicRenditionFilesSchema.parse((await ctx.get()).json());
        expect(view.rows[0]).toMatchObject({
          state: "recorded_missing",
          file: { id: asset.id, sizeBytes: 100 },
        });
        expect(view.rows[1]?.state).toBe("unmapped");
        const artist = await ctx.music.createArtist({ name: "Sibling" });
        const sibling = await ctx.music.addAlbum(artist, {
          title: "Sibling",
          tracks: [{ disc: 1, track: 1, title: "Other" }],
        });
        expect((await ctx.get(ctx.slots[0]!, "", sibling.albumId)).statusCode).toBe(404);
        expect((await ctx.get(randomUUID())).statusCode).toBe(404);
      } finally {
        await ctx.cleanup();
      }
    });

    it("redacts malformed or excessive stored labels and preserves recorded ownership", async () => {
      const ctx = await fixture();
      try {
        const asset = await ctx.link(ctx.slots[0]!, 0);
        await ctx.db
          .updateTable("file_assets")
          .set({ path: `/private/${"x".repeat(5000)}.flac` })
          .where("id", "=", asset.id)
          .execute();
        await ctx.db
          .updateTable("tracks")
          .set({ title: "x".repeat(5000) })
          .where("id", "=", ctx.album.trackIds[0]!)
          .execute();
        const view = musicRenditionFilesSchema.parse((await ctx.get()).json());
        expect(view.rows[0]).toMatchObject({
          title: null,
          state: "needs_review",
          file: { id: asset.id, fileName: null },
        });
        await ctx.db
          .updateTable("file_assets")
          .set({ path: "C:\\private\\windows.flac" })
          .where("id", "=", asset.id)
          .execute();
        expect(
          musicRenditionFilesSchema.parse((await ctx.get()).json()).rows[0]?.file?.fileName
        ).toBe("windows.flac");
        await ctx.db
          .updateTable("file_assets")
          .set({ path: "/private/bad\nname.flac" })
          .where("id", "=", asset.id)
          .execute();
        expect(musicRenditionFilesSchema.parse((await ctx.get()).json()).rows[0]?.state).toBe(
          "needs_review"
        );
        await ctx.db
          .updateTable("file_assets")
          .set({ path: "/private/   " })
          .where("id", "=", asset.id)
          .execute();
        expect(
          musicRenditionFilesSchema.parse((await ctx.get()).json()).rows[0]?.file?.fileName
        ).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it.skipIf(name !== "sqlite")(
      "redacts SQLite binary values in text columns without server errors",
      async () => {
        const ctx = await fixture();
        try {
          const asset = await ctx.link(ctx.slots[0]!, 0);
          await sql`update file_assets set path = cast('private/file.flac' as blob) where id = ${asset.id}`.execute(
            ctx.db
          );
          const fileResponse = await ctx.get();
          expect(fileResponse.statusCode, fileResponse.body).toBe(200);
          expect(musicRenditionFilesSchema.parse(fileResponse.json()).rows[0]).toMatchObject({
            state: "needs_review",
            file: { fileName: null },
          });
          await ctx.db
            .updateTable("file_assets")
            .set({ path: "/private/file.flac" })
            .where("id", "=", asset.id)
            .execute();
          await sql`update tracks set title = cast('Binary title' as blob) where id = ${ctx.album.trackIds[0]!}`.execute(
            ctx.db
          );
          const titleResponse = await ctx.get();
          expect(titleResponse.statusCode, titleResponse.body).toBe(200);
          expect(musicRenditionFilesSchema.parse(titleResponse.json()).rows[0]).toMatchObject({
            title: null,
            state: "registered",
          });
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("inspects a historical edition and shared asset without following the selected default", async () => {
      const ctx = await fixture();
      try {
        const asset = await ctx.link(ctx.slots[0]!, 0);
        await ctx.db
          .insertInto("music_representation_files")
          .values({
            representation_id: ctx.slots[1]!,
            edition_id: ctx.album.editionId,
            track_id: ctx.album.trackIds[0]!,
            file_asset_id: asset.id,
          })
          .execute();
        const replacement = randomUUID();
        await ctx.db
          .updateTable("album_editions")
          .set({ is_default: 0 })
          .where("id", "=", ctx.album.editionId)
          .execute();
        await ctx.db
          .insertInto("album_editions")
          .values({
            id: replacement,
            album_group_identity_id: ctx.album.albumId,
            name: "Later edition",
            is_default: 1,
            disc_count: 1,
            external_release_id: null,
          })
          .execute();
        for (const slot of ctx.slots) {
          const response = await ctx.get(slot);
          expect(response.statusCode, response.body).toBe(200);
          expect(musicRenditionFilesSchema.parse(response.json())).toMatchObject({
            editionId: ctx.album.editionId,
            rows: [{ file: { id: asset.id } }, { state: "unmapped" }],
          });
        }
      } finally {
        await ctx.cleanup();
      }
    });

    it("returns an empty edition but refuses an oversized inventory before projection", async () => {
      const ctx = await fixture();
      try {
        await ctx.db
          .deleteFrom("tracks")
          .where("album_edition_id", "=", ctx.album.editionId)
          .execute();
        const empty = musicRenditionFilesSchema.parse((await ctx.get()).json());
        expect(empty.rows).toEqual([]);
        expect(empty.page).toMatchObject({ total: 0, hasMore: false });
        await ctx.db.transaction().execute(async (trx) => {
          for (let offset = 0; offset < 10_001; offset += 250) {
            await trx
              .insertInto("tracks")
              .values(
                Array.from({ length: Math.min(250, 10_001 - offset) }, (_, index) => ({
                  id: randomUUID(),
                  album_edition_id: ctx.album.editionId,
                  disc_number: 1,
                  track_number: offset + index + 1,
                  title: "Bounded inventory",
                  recording_external_id: null,
                  duration_seconds: null,
                  monitored: 1,
                }))
              )
              .execute();
          }
        });
        const response = await ctx.get();
        expect(response.statusCode, response.body).toBe(409);
        expect(response.body).not.toMatch(/private|Bounded inventory|root_folder/);
      } finally {
        await ctx.cleanup();
      }
    });

    it.skipIf(name !== "sqlite")(
      "holds corrupt ownership and redacts dangling assets in a disposable database",
      async () => {
        const ctx = await fixture();
        try {
          const asset = await ctx.link(ctx.slots[0]!, 0);
          await sql`pragma foreign_keys = off`.execute(ctx.db);
          await ctx.db
            .updateTable("music_representation_files")
            .set({ edition_id: randomUUID() })
            .where("representation_id", "=", ctx.slots[0]!)
            .execute();
          expect((await ctx.get()).statusCode).toBe(409);
          await ctx.db
            .updateTable("music_representation_files")
            .set({ edition_id: ctx.album.editionId, file_asset_id: randomUUID() })
            .where("representation_id", "=", ctx.slots[0]!)
            .execute();
          const missing = await ctx.get();
          expect(missing.statusCode, missing.body).toBe(200);
          expect(musicRenditionFilesSchema.parse(missing.json()).rows[0]).toMatchObject({
            state: "needs_review",
            file: { fileName: null, sizeBytes: null },
          });
          await ctx.db
            .updateTable("music_representation_files")
            .set({ file_asset_id: "invalid" })
            .where("representation_id", "=", ctx.slots[0]!)
            .execute();
          expect((await ctx.get()).statusCode).toBe(409);
          await ctx.db
            .updateTable("music_representation_files")
            .set({ file_asset_id: asset.id })
            .where("representation_id", "=", ctx.slots[0]!)
            .execute();
        } finally {
          await sql`pragma foreign_keys = on`.execute(ctx.db);
          await ctx.cleanup();
        }
      }
    );

    it("requires authentication but permits viewer reads in Observe without mutations", async () => {
      const ctx = await fixture();
      try {
        await ctx.db.updateTable("users").set({ role: "user" }).execute();
        await ctx.runtime.mode.setObserve(true);
        expect((await ctx.get()).statusCode).toBe(200);
        const url = `/api/v1/music/albums/${ctx.album.albumId}/representations/${ctx.slots[0]}/tracks`;
        expect((await ctx.app.inject({ method: "GET", url })).statusCode).toBe(401);
        for (const query of [
          "?limit=0",
          "?limit=101",
          "?offset=-1",
          "?offset=10001",
          "?offset=1.5",
          "?sort=filename",
          "?unknown=true",
        ]) {
          expect((await ctx.get(undefined, query)).statusCode, query).toBe(400);
        }
        expect(await ctx.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
        expect(await ctx.db.selectFrom("music_representation_files").selectAll().execute()).toEqual(
          []
        );
        expect(await ctx.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });
  }
);

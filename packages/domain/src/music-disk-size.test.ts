import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository } from "./files.js";
import { MusicRepository, musicDiskSizeSql } from "./music.js";
import { RootFolderRepository, RepresentationProfileRepository } from "./representations.js";
import { insertRetainedMusicDiskArtifact } from "./music-disk-size.fixture.js";

describe.each(await testDialects())("retained Music disk totals [$name]", ({ name, create }) => {
  async function renditionFixture() {
    const ctx = await create();
    const db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Rendition bytes" });
    const album = await music.addAlbum(artist, {
      title: "Independent renditions",
      tracks: [
        { disc: 1, track: 1, title: "One" },
        { disc: 1, track: 2, title: "Two" },
      ],
    });
    const root = await new RootFolderRepository(db).create({
      domain: "music",
      path: "/fixture/renditions",
      label: "Rendition root",
    });
    const profile = await new RepresentationProfileRepository(db).create({
      name: "Rendition totals",
      domain: "music",
      slots: [
        {
          key: "flac",
          label: "FLAC",
          rootFolderId: root,
          qualityProfileId: null,
          clientTag: null,
          required: true,
        },
      ],
    });
    const insertSlot = async (editionId: string, key = "flac") => {
      const id = randomUUID();
      await db
        .insertInto("music_representations")
        .values({
          id,
          edition_id: editionId,
          slot_key: key,
          profile_id: profile,
          root_folder_id: root,
          audio_target: JSON.stringify({ version: 1, tier: "lossless" }),
          configuration_revision: "a".repeat(64),
          status: "prepared",
          created_at: nowIso(),
        })
        .execute();
      return id;
    };
    const totals = async () => {
      const values = [];
      for (const [scope, id] of [
        ["album", album.albumId],
        ["artist", artist],
      ] as const) {
        const row = await db
          .selectFrom("media_identities")
          .select(musicDiskSizeSql("media_identities.id", scope).as("bytes"))
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        values.push(row.bytes === null ? null : Number(row.bytes));
      }
      return values;
    };
    return { ...ctx, db, music, artist, album, insertSlot, totals };
  }

  it("includes rendition-only bytes once across slots, tracks and legacy membership", async () => {
    const ctx = await renditionFixture();
    try {
      const files = new FileAssetRepository(ctx.db);
      const shared = await files.upsertByPath({ path: "/fixture/shared.flac", sizeBytes: 100 });
      const mp3 = await files.upsertByPath({ path: "/fixture/second.mp3", sizeBytes: 60 });
      await ctx.music.mapFileToTracks(shared.id, ctx.album.trackIds);
      await ctx.db
        .insertInto("music_file_assignments")
        .values({
          file_asset_id: shared.id,
          album_identity_id: ctx.album.albumId,
          edition_id: ctx.album.editionId,
          revision: "b".repeat(64),
          updated_at: nowIso(),
        })
        .execute();
      const flacSlot = await ctx.insertSlot(ctx.album.editionId);
      const mp3Slot = await ctx.insertSlot(ctx.album.editionId, "mp3");
      await ctx.db
        .insertInto("music_representation_files")
        .values([
          ...ctx.album.trackIds.map((trackId) => ({
            representation_id: flacSlot,
            edition_id: ctx.album.editionId,
            track_id: trackId,
            file_asset_id: shared.id,
          })),
          {
            representation_id: mp3Slot,
            edition_id: ctx.album.editionId,
            track_id: ctx.album.trackIds[0]!,
            file_asset_id: shared.id,
          },
          {
            representation_id: mp3Slot,
            edition_id: ctx.album.editionId,
            track_id: ctx.album.trackIds[1]!,
            file_asset_id: mp3.id,
          },
        ])
        .execute();
      expect(await ctx.totals()).toEqual([160, 160]);
      const page = await ctx.music.listAlbumsPage({ limit: 1, offset: 0, sort: "size" });
      expect(page.albums[0]).toMatchObject({ identityId: ctx.album.albumId, sizeBytes: 160 });
      await ctx.db
        .updateTable("file_assets")
        .set({ missing_since: nowIso() })
        .where("id", "=", mp3.id)
        .execute();
      expect(await ctx.totals()).toEqual([100, 100]);
      expect(await ctx.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("counts an owned completed retained copy before size pagination without adopting it or double counting", async () => {
    const ctx = await renditionFixture();
    try {
      const files = new FileAssetRepository(ctx.db);
      const source = await files.upsertByPath({ path: "/fixture/original.flac", sizeBytes: 100 });
      const slot = await ctx.insertSlot(ctx.album.editionId);
      await ctx.db
        .insertInto("music_representation_files")
        .values({
          representation_id: slot,
          edition_id: ctx.album.editionId,
          track_id: ctx.album.trackIds[0]!,
          file_asset_id: source.id,
        })
        .execute();
      const artifact = await insertRetainedMusicDiskArtifact(ctx.db, {
        sourceFileAssetId: source.id,
        albumId: ctx.album.albumId,
        sizeBytes: 70,
      });
      const mapping = await ctx.db.selectFrom("music_representation_files").selectAll().execute();
      expect(await ctx.totals()).toEqual([170, 170]);
      const second = await ctx.music.addAlbum(ctx.artist, {
        title: "Middle",
        tracks: [{ disc: 1, track: 1, title: "Two" }],
      });
      const middle = await files.upsertByPath({ path: "/fixture/middle.flac", sizeBytes: 150 });
      await ctx.music.mapFileToTracks(middle.id, second.trackIds);
      for (const [order, expected] of [
        ["asc", [second.albumId, ctx.album.albumId]],
        ["desc", [ctx.album.albumId, second.albumId]],
      ] as const) {
        for (const [offset, id] of expected.entries()) {
          const page = await ctx.music.listAlbumsPage({ limit: 1, offset, sort: "size", order });
          expect(page.albums[0]?.identityId).toBe(id);
        }
      }
      await ctx.db
        .insertInto("track_file_mappings")
        .values({ track_id: ctx.album.trackIds[0]!, file_asset_id: artifact.asset.id })
        .execute();
      await ctx.db
        .insertInto("music_file_assignments")
        .values({
          file_asset_id: artifact.asset.id,
          album_identity_id: ctx.album.albumId,
          edition_id: ctx.album.editionId,
          revision: randomUUID(),
          updated_at: nowIso(),
        })
        .execute();
      expect(await ctx.totals()).toEqual([170, 320]);
      expect(await ctx.db.selectFrom("music_representation_files").selectAll().execute()).toEqual(
        mapping
      );
    } finally {
      await ctx.cleanup();
    }
  });

  it("excludes incomplete, foreign or unowned copy evidence and propagates unknown retained size", async () => {
    const ctx = await renditionFixture();
    try {
      const source = await new FileAssetRepository(ctx.db).upsertByPath({
        path: "/fixture/guarded.flac",
        sizeBytes: 100,
      });
      const slot = await ctx.insertSlot(ctx.album.editionId);
      await ctx.db
        .insertInto("music_representation_files")
        .values({
          representation_id: slot,
          edition_id: ctx.album.editionId,
          track_id: ctx.album.trackIds[0]!,
          file_asset_id: source.id,
        })
        .execute();
      const artifact = await insertRetainedMusicDiskArtifact(ctx.db, {
        sourceFileAssetId: source.id,
        albumId: ctx.album.albumId,
        sizeBytes: 70,
      });
      expect(await ctx.totals()).toEqual([170, 170]);
      await ctx.db
        .updateTable("staged_derivations")
        .set({
          phase: "needs_review",
          active_source_file_asset_id: source.id,
          derived_file_asset_id: null,
        })
        .where("id", "=", artifact.derivationId)
        .execute();
      expect(await ctx.totals()).toEqual([100, 100]);
      await ctx.db
        .updateTable("staged_derivations")
        .set({
          phase: "completed",
          active_source_file_asset_id: null,
          derived_file_asset_id: artifact.asset.id,
        })
        .where("id", "=", artifact.derivationId)
        .execute();
      await ctx.db
        .updateTable("ownership_claims")
        .set({ active: 0 })
        .where("id", "=", artifact.claimId)
        .execute();
      expect(await ctx.totals()).toEqual([100, 100]);
      await ctx.db
        .updateTable("ownership_claims")
        .set({ active: 1, path: "/fixture/foreign.flac" })
        .where("id", "=", artifact.claimId)
        .execute();
      expect(await ctx.totals()).toEqual([100, 100]);
      await ctx.db
        .updateTable("ownership_claims")
        .set({ path: artifact.asset.path })
        .where("id", "=", artifact.claimId)
        .execute();
      await ctx.db
        .updateTable("physical_files")
        .set({ inode: "999999999999999" })
        .where("id", "=", artifact.physicalId)
        .execute();
      expect(await ctx.totals()).toEqual([100, 100]);
      await ctx.db
        .updateTable("physical_files")
        .set({ inode: artifact.asset.inode! })
        .where("id", "=", artifact.physicalId)
        .execute();
      await ctx.db
        .updateTable("staged_derivations")
        .set({ resource_ref: `album:${randomUUID()}` })
        .where("id", "=", artifact.derivationId)
        .execute();
      expect(await ctx.totals()).toEqual([100, 100]);
      await ctx.db
        .updateTable("staged_derivations")
        .set({ resource_ref: `album:${ctx.album.albumId}` })
        .where("id", "=", artifact.derivationId)
        .execute();
      await ctx.db
        .updateTable("file_assets")
        .set({ size_bytes: -1 })
        .where("id", "=", artifact.asset.id)
        .execute();
      expect(await ctx.totals()).toEqual([null, null]);
      await ctx.db
        .updateTable("file_assets")
        .set({ missing_since: nowIso() })
        .where("id", "=", artifact.asset.id)
        .execute();
      expect(await ctx.totals()).toEqual([100, 100]);
    } finally {
      await ctx.cleanup();
    }
  });

  it.each([-1, Number.MAX_SAFE_INTEGER + 1, ...(name === "sqlite" ? [1.5] : [])])(
    "keeps current rendition bytes %s unknown, not zero or a sorting value",
    async (size) => {
      const ctx = await renditionFixture();
      try {
        const asset = await new FileAssetRepository(ctx.db).upsertByPath({
          path: "/fixture/invalid.flac",
          sizeBytes: 100,
        });
        await ctx.db
          .updateTable("file_assets")
          .set({ size_bytes: size })
          .where("id", "=", asset.id)
          .execute();
        const slot = await ctx.insertSlot(ctx.album.editionId);
        await ctx.db
          .insertInto("music_representation_files")
          .values({
            representation_id: slot,
            edition_id: ctx.album.editionId,
            track_id: ctx.album.trackIds[0]!,
            file_asset_id: asset.id,
          })
          .execute();
        expect(await ctx.totals()).toEqual([null, null]);
        const page = await ctx.music.listAlbumsPage({ limit: 1, offset: 0, sort: "size" });
        expect(page.albums[0]?.sizeBytes).toBeNull();
        await ctx.db
          .updateTable("file_assets")
          .set({ missing_since: nowIso() })
          .where("id", "=", asset.id)
          .execute();
        expect(await ctx.totals()).toEqual([0, 0]);
      } finally {
        await ctx.cleanup();
      }
    }
  );

  it("keeps album/artist membership separate and sums different rooted assets", async () => {
    const ctx = await renditionFixture();
    try {
      const second = await ctx.music.addAlbum(ctx.artist, {
        title: "Sibling",
        tracks: [{ disc: 1, track: 1, title: "Sibling" }],
      });
      const otherArtist = await ctx.music.createArtist({ name: "Other artist" });
      const other = await ctx.music.addAlbum(otherArtist, {
        title: "Other",
        tracks: [{ disc: 1, track: 1, title: "Other" }],
      });
      const files = new FileAssetRepository(ctx.db);
      for (const [album, bytes] of [
        [ctx.album, 100],
        [second, 40],
        [other, 999],
      ] as const) {
        const slot = await ctx.insertSlot(album.editionId);
        const asset = await files.upsertByPath({ path: `/fixture/${slot}.flac`, sizeBytes: bytes });
        await ctx.db
          .insertInto("music_representation_files")
          .values({
            representation_id: slot,
            edition_id: album.editionId,
            track_id: album.trackIds[0]!,
            file_asset_id: asset.id,
          })
          .execute();
      }
      expect(await ctx.totals()).toEqual([100, 140]);
      const ascending = await ctx.music.listAlbumsPage({
        limit: 1,
        offset: 0,
        sort: "size",
        order: "asc",
      });
      const descending = await ctx.music.listAlbumsPage({
        limit: 1,
        offset: 0,
        sort: "size",
        order: "desc",
      });
      expect(ascending.albums[0]).toMatchObject({ identityId: second.albumId, sizeBytes: 40 });
      expect(descending.albums[0]).toMatchObject({ identityId: other.albumId, sizeBytes: 999 });
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps an overflowing rendition sum unknown without a SQLite integer overflow", async () => {
    const ctx = await renditionFixture();
    try {
      const slot = await ctx.insertSlot(ctx.album.editionId);
      for (const [index, bytes] of [Number.MAX_SAFE_INTEGER, 1].entries()) {
        const asset = await new FileAssetRepository(ctx.db).upsertByPath({
          path: `/fixture/overflow-${index}.flac`,
          sizeBytes: bytes,
        });
        await ctx.db
          .insertInto("music_representation_files")
          .values({
            representation_id: slot,
            edition_id: ctx.album.editionId,
            track_id: ctx.album.trackIds[index]!,
            file_asset_id: asset.id,
          })
          .execute();
      }
      expect(await ctx.totals()).toEqual([null, null]);
    } finally {
      await ctx.cleanup();
    }
  });

  it.each(["album", "artist"] as const)("counts detached files in the %s total", async (scope) => {
    const ctx = await create();
    try {
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artistId = await music.createArtist({ name: "Retained bytes" });
      const album = await music.addAlbum(artistId, { title: "Detached", tracks: [] });
      const file = await new FileAssetRepository(db).upsertByPath({
        path: "/fixture/retained.flac",
        sizeBytes: 123456,
      });
      await db
        .insertInto("music_file_assignments")
        .values({
          file_asset_id: file.id,
          album_identity_id: album.albumId,
          edition_id: album.editionId,
          revision: "a".repeat(64),
          updated_at: nowIso(),
        })
        .execute();
      const row = await db
        .selectFrom("media_identities")
        .select(musicDiskSizeSql("media_identities.id", scope).as("bytes"))
        .where("id", "=", scope === "album" ? album.albumId : artistId)
        .executeTakeFirstOrThrow();
      expect(Number(row.bytes)).toBe(123456);
      expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("deduplicates retained and mapped membership after reattachment", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artistId = await music.createArtist({ name: "Reattached bytes" });
      const album = await music.addAlbum(artistId, {
        title: "Mapped",
        tracks: [{ disc: 1, track: 1, title: "One" }],
      });
      const file = await new FileAssetRepository(db).upsertByPath({
        path: "/fixture/mapped.flac",
        sizeBytes: 100,
      });
      await music.mapFileToTracks(file.id, album.trackIds);
      await db
        .insertInto("music_file_assignments")
        .values({
          file_asset_id: file.id,
          album_identity_id: album.albumId,
          edition_id: album.editionId,
          revision: "a".repeat(64),
          updated_at: nowIso(),
        })
        .execute();
      for (const [scope, id] of [
        ["album", album.albumId],
        ["artist", artistId],
      ] as const) {
        const row = await db
          .selectFrom("media_identities")
          .select(musicDiskSizeSql("media_identities.id", scope).as("bytes"))
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        expect(Number(row.bytes)).toBe(100);
      }
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps detached totals unknown for invalid sizes and excludes missing assets", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artistId = await music.createArtist({ name: "Unknown bytes" });
      const album = await music.addAlbum(artistId, { title: "Unknown", tracks: [] });
      const files = new FileAssetRepository(db);
      for (const [name, size] of [
        ["known", 100],
        ["unknown", -1],
        ["missing", 999],
      ] as const) {
        const file = await files.upsertByPath({ path: `/fixture/${name}.flac`, sizeBytes: size });
        if (name === "missing")
          await db
            .updateTable("file_assets")
            .set({ missing_since: nowIso() })
            .where("id", "=", file.id)
            .execute();
        await db
          .insertInto("music_file_assignments")
          .values({
            file_asset_id: file.id,
            album_identity_id: album.albumId,
            edition_id: album.editionId,
            revision: "b".repeat(64),
            updated_at: nowIso(),
          })
          .execute();
      }
      const total = () =>
        db
          .selectFrom("media_identities")
          .select(musicDiskSizeSql("media_identities.id").as("bytes"))
          .where("id", "=", album.albumId)
          .executeTakeFirstOrThrow();
      expect((await total()).bytes).toBeNull();
      await db
        .updateTable("file_assets")
        .set({ missing_since: nowIso() })
        .where("path", "=", "/fixture/unknown.flac")
        .execute();
      expect(Number((await total()).bytes)).toBe(100);
    } finally {
      await ctx.cleanup();
    }
  });
});

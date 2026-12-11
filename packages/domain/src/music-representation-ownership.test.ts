import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  MusicRepository,
  FileAssetRepository,
  RootFolderRepository,
  RepresentationProfileRepository,
  withMusicFileWrite,
  withMusicEditionWrite,
} from "@mediarr/domain";
import { testDialects } from "@mediarr/database/testing";
import { Migrator, migrations } from "@mediarr/database";
import { down } from "../../database/src/migrations/0095_music_representation_ownership.js";

describe.each(await testDialects())("prepared Music slot ownership [$name]", ({ create }) => {
  async function fixture(historicalBoundary = false) {
    const ctx = await create();
    const db = ctx.handle.db;
    const migrator = new Migrator({ db, provider: { getMigrations: async () => migrations } });
    if (historicalBoundary) {
      try {
        // Only this disposable fixture is rewound; later migrations reference the ownership tables.
        const { error } = await migrator.migrateTo("0097_music_rendition_imports");
        if (error) throw error;
      } catch (error) {
        await ctx.cleanup();
        throw error;
      }
    }
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Slot artist" });
    const first = await music.addAlbum(artist, {
      title: "First",
      tracks: [{ disc: 1, track: 1, title: "First" }],
    });
    const second = await music.addAlbum(artist, {
      title: "Second",
      tracks: [{ disc: 1, track: 1, title: "Second" }],
    });
    const file = await new FileAssetRepository(db).upsertByPath({
      path: "/disposable/slot.flac",
      sizeBytes: 10,
    });
    const root = await new RootFolderRepository(db).create({
      domain: "music",
      path: "/disposable",
      label: "Slot root",
    });
    const profile = await new RepresentationProfileRepository(db).create({
      name: "Prepared",
      domain: "music",
      slots: [
        {
          key: "flac",
          label: "FLAC",
          qualityProfileId: null,
          rootFolderId: root,
          clientTag: null,
          required: true,
        },
      ],
    });
    const slot = {
      id: randomUUID(),
      edition_id: first.editionId,
      slot_key: "flac",
      profile_id: profile,
      root_folder_id: root,
      audio_target: JSON.stringify({ version: 1, tier: "lossless", codec: "flac" }),
      configuration_revision: "a".repeat(64),
      status: "prepared" as const,
      created_at: new Date().toISOString(),
    };
    return { ...ctx, db, migrator, music, first, second, file, root, profile, slot };
  }

  it("leaves legacy editions, tracks, mappings and receipts unchanged on down/up", async () => {
    const ctx = await fixture(true);
    try {
      await ctx.music.mapFileToTracks(ctx.file.id, ctx.first.trackIds);
      const before = {
        editions: await ctx.db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
        tracks: await ctx.db.selectFrom("tracks").selectAll().orderBy("id").execute(),
        mappings: await ctx.db.selectFrom("track_file_mappings").selectAll().execute(),
      };
      const rollback = await ctx.migrator.migrateTo("0094_album_first_release_date");
      expect(rollback.error).toBeUndefined();
      expect(
        rollback.results?.map(({ migrationName, direction, status }) => ({
          migrationName,
          direction,
          status,
        }))
      ).toEqual(
        [
          "0097_music_rendition_imports",
          "0096_music_add_requests",
          "0095_music_representation_ownership",
        ].map((migrationName) => ({ migrationName, direction: "Down", status: "Success" }))
      );
      const restore = await ctx.migrator.migrateTo("0097_music_rendition_imports");
      expect(restore.error).toBeUndefined();
      expect(
        restore.results?.map(({ migrationName, direction, status }) => ({
          migrationName,
          direction,
          status,
        }))
      ).toEqual(
        [
          "0095_music_representation_ownership",
          "0096_music_add_requests",
          "0097_music_rendition_imports",
        ].map((migrationName) => ({ migrationName, direction: "Up", status: "Success" }))
      );
      expect(await ctx.db.selectFrom("music_representations").selectAll().execute()).toEqual([]);
      expect(await ctx.db.selectFrom("music_representation_files").selectAll().execute()).toEqual(
        []
      );
      expect({
        editions: await ctx.db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
        tracks: await ctx.db.selectFrom("tracks").selectAll().orderBy("id").execute(),
        mappings: await ctx.db.selectFrom("track_file_mappings").selectAll().execute(),
      }).toEqual(before);
    } finally {
      await ctx.cleanup();
    }
  });

  it("refuses a track from a different edition and duplicate per-slot track fulfillment", async () => {
    const ctx = await fixture();
    try {
      await ctx.db.insertInto("music_representations").values(ctx.slot).execute();
      await expect(down(ctx.db as unknown as Parameters<typeof down>[0])).rejects.toThrow(
        /ownership/
      );
      await expect(new RepresentationProfileRepository(ctx.db).remove(ctx.profile)).rejects.toThrow(
        /assigned/
      );
      await expect(new RootFolderRepository(ctx.db).remove(ctx.root)).rejects.toThrow(/referenced/);
      const mapping = {
        representation_id: ctx.slot.id,
        edition_id: ctx.first.editionId,
        track_id: ctx.first.trackIds[0]!,
        file_asset_id: ctx.file.id,
      };
      await expect(
        ctx.db
          .insertInto("music_representation_files")
          .values({ ...mapping, track_id: ctx.second.trackIds[0]! })
          .execute()
      ).rejects.toThrow();
      await ctx.db.insertInto("music_representation_files").values(mapping).execute();
      await expect(
        ctx.db.insertInto("music_representation_files").values(mapping).execute()
      ).rejects.toThrow();
      await expect(
        ctx.db
          .insertInto("music_representation_files")
          .values({
            ...mapping,
            edition_id: ctx.second.editionId,
            track_id: ctx.second.trackIds[0]!,
          })
          .execute()
      ).rejects.toThrow();
      expect(await ctx.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("retains every referenced owner and refuses old file/edition writer callbacks", async () => {
    const ctx = await fixture();
    try {
      await ctx.db.insertInto("music_representations").values(ctx.slot).execute();
      await ctx.db
        .insertInto("music_representation_files")
        .values({
          representation_id: ctx.slot.id,
          edition_id: ctx.first.editionId,
          track_id: ctx.first.trackIds[0]!,
          file_asset_id: ctx.file.id,
        })
        .execute();
      for (const remove of [
        () => ctx.db.deleteFrom("file_assets").where("id", "=", ctx.file.id).execute(),
        () => ctx.db.deleteFrom("tracks").where("id", "=", ctx.first.trackIds[0]!).execute(),
        () => ctx.db.deleteFrom("album_editions").where("id", "=", ctx.first.editionId).execute(),
        () => ctx.db.deleteFrom("root_folders").where("id", "=", ctx.root).execute(),
        () => ctx.db.deleteFrom("representation_profiles").where("id", "=", ctx.profile).execute(),
      ])
        await expect(remove()).rejects.toThrow();
      const edit = vi.fn(async () => "must not run");
      await expect(withMusicFileWrite(ctx.db, ctx.file.id, edit)).rejects.toThrow(
        /representation/i
      );
      await expect(withMusicEditionWrite(ctx.db, ctx.first.editionId, edit)).rejects.toThrow(
        /representation/i
      );
      expect(edit).not.toHaveBeenCalled();
      await expect(withMusicEditionWrite(ctx.db, ctx.second.editionId, edit)).resolves.toBe(
        "must not run"
      );
      await expect(
        ctx.db
          .updateTable("music_representations")
          .set({ status: "filled" as never })
          .where("id", "=", ctx.slot.id)
          .execute()
      ).rejects.toThrow();
    } finally {
      await ctx.cleanup();
    }
  });
});

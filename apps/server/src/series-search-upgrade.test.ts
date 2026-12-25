import { describe, expect, it } from "vitest";
import { Migrator, migrations, migrateToLatest, nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";

describe.each(await testDialects())("Series search upgrade [$name]", ({ create }) => {
  it("upgrades an existing 0089 database without changing retained Music data or migration history", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db;
      const migrator = new Migrator({
        db,
        provider: {
          async getMigrations() {
            return migrations;
          },
        },
      });
      const baseline = await migrator.migrateTo("0089_music_file_assignments");
      expect(baseline.error).toBeUndefined();
      const music = new MusicRepository(db);
      const artistId = await music.createArtist({ name: "Upgrade artist" });
      const album = await music.addAlbum(artistId, { title: "Upgrade album", tracks: [] });
      const file = await new FileAssetRepository(db).upsertByPath({
        path: "/fixture/upgrade.flac",
        sizeBytes: 123,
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
      const inventory = async () => ({
        identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
        albums: await db.selectFrom("album_groups").selectAll().execute(),
        editions: await db.selectFrom("album_editions").selectAll().execute(),
        files: await db.selectFrom("file_assets").selectAll().execute(),
        assignments: await db.selectFrom("music_file_assignments").selectAll().execute(),
      });
      const before = await inventory();
      const history = await db
        .selectFrom("kysely_migration" as never)
        .selectAll()
        .execute();
      await migrateToLatest(db);
      const upgradedInventory = {
        ...before,
        albums: before.albums.map((row) => ({ ...row, first_release_date: null })),
        editions: before.editions.map((row) => ({ ...row, artist_credits: null, media_formats: null })),
      };
      expect(await inventory()).toEqual(upgradedInventory);
      const upgraded = await db
        .selectFrom("kysely_migration" as never)
        .selectAll()
        .execute();
      expect(upgraded).toHaveLength(Object.keys(migrations).length);
      expect(upgraded).toEqual(
        expect.arrayContaining(
          Object.keys(migrations).map((name) => expect.objectContaining({ name }))
        )
      );
      for (const row of history) expect(upgraded).toContainEqual(row);
      expect(await db.selectFrom("series_search_requests").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("series_search_targets").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("staged_derivations").selectAll().execute()).toEqual([]);
      await migrateToLatest(db);
      expect(
        await db
          .selectFrom("kysely_migration" as never)
          .selectAll()
          .execute()
      ).toEqual(upgraded);
      expect(await inventory()).toEqual(upgradedInventory);
    } finally {
      await ctx.cleanup();
    }
  });
});

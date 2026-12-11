import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "./testing.js";
import { migrations, sql, type Db } from "./index.js";

for (const dialect of await testDialects()) {
  describe(dialect.name, () => {
    let ctx: TestDbContext;
    const migration = migrations["0107_music_rendition_desired_assignments"]!;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => ctx.cleanup());

    it("registers the separate table and permits an empty lossless downgrade/re-upgrade", async () => {
      const db = ctx.handle.db;
      await seedRepresentation(db);
      const material = await db.selectFrom("music_representations").selectAll().execute();
      const editions = await db.selectFrom("album_editions").selectAll().execute();
      const before = await sql`select * from music_rendition_desired_assignments`.execute(db);
      await migration.down!(db);
      await migration.up(db);
      expect(await sql`select * from music_rendition_desired_assignments`.execute(db)).toEqual(
        before
      );
      expect(await db.selectFrom("music_representations").selectAll().execute()).toEqual(material);
      expect(await db.selectFrom("album_editions").selectAll().execute()).toEqual(editions);
    });

    async function seedRepresentation(db: Db) {
      const now = "2026-10-19T00:00:00.000Z";
      const artist = randomUUID();
      const album = randomUUID();
      const edition = randomUUID();
      const representation = randomUUID();
      const profile = randomUUID();
      const root = randomUUID();
      await db
        .insertInto("media_identities")
        .values([
          { id: artist, kind: "artist", created_at: now, updated_at: now },
          { id: album, kind: "album", created_at: now, updated_at: now },
        ])
        .execute();
      await db
        .insertInto("artists")
        .values({
          identity_id: artist,
          name: "Artist",
          sort_name: "artist",
          monitored: 1,
          added_at: now,
          updated_at: now,
        })
        .execute();
      await db
        .insertInto("album_groups")
        .values({
          identity_id: album,
          artist_identity_id: artist,
          title: "Album",
          release_year: 2020,
          first_release_date: null,
          album_type: "album",
          monitored: 1,
        })
        .execute();
      await db
        .insertInto("album_editions")
        .values({
          id: edition,
          album_group_identity_id: album,
          name: null,
          is_default: 1,
          disc_count: 1,
          external_release_id: null,
        })
        .execute();
      await db
        .insertInto("root_folders")
        .values({
          id: root,
          domain: "music",
          path: `/music/${root}`,
          label: "Music",
          created_at: now,
        })
        .execute();
      await db
        .insertInto("representation_profiles")
        .values({
          id: profile,
          name: `Profile ${profile}`,
          domain: "music",
          slots: "[]",
          is_default: 0,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await db
        .insertInto("music_representations")
        .values({
          id: representation,
          edition_id: edition,
          slot_key: "lossless",
          profile_id: profile,
          root_folder_id: root,
          audio_target: '{"version":1,"tier":"lossless","codec":"flac"}',
          configuration_revision: "a".repeat(64),
          status: "prepared",
          created_at: now,
        })
        .execute();
      return { album, edition, representation, profile, root, now };
    }

    const desiredRow = (representation_id: string, profile_id: string, root_folder_id: string) => ({
      representation_id,
      profile_id,
      root_folder_id,
      audio_target: '{"version":1,"tier":"lossless","codec":"flac"}',
      revision: 1,
      created_at: "2026-10-19T00:00:00.000Z",
      updated_at: "2026-10-19T00:00:00.000Z",
    });

    it("enforces restrictive references, target bytes and revision bounds, and refuses retained-row loss", async () => {
      const db = ctx.handle.db;
      await expect(
        db
          .insertInto("music_rendition_desired_assignments")
          .values(desiredRow(randomUUID(), randomUUID(), randomUUID()))
          .execute()
      ).rejects.toThrow(/foreign key/i);
      const seeded = await seedRepresentation(db);
      const row = desiredRow(seeded.representation, seeded.profile, seeded.root);
      await db.insertInto("music_rendition_desired_assignments").values(row).execute();
      const retained = await db
        .selectFrom("music_rendition_desired_assignments")
        .selectAll()
        .execute();
      await expect(migration.down!(db)).rejects.toThrow(/backup/);
      expect(
        await db.selectFrom("music_rendition_desired_assignments").selectAll().execute()
      ).toEqual(retained);
      await expect(
        db.deleteFrom("music_representations").where("id", "=", seeded.representation).execute()
      ).rejects.toThrow(/foreign key/i);
      await expect(
        db.deleteFrom("representation_profiles").where("id", "=", seeded.profile).execute()
      ).rejects.toThrow(/foreign key/i);
      await expect(
        db.deleteFrom("root_folders").where("id", "=", seeded.root).execute()
      ).rejects.toThrow(/foreign key/i);
      await expect(
        db
          .updateTable("music_rendition_desired_assignments")
          .set({ audio_target: "x".repeat(257) })
          .execute()
      ).rejects.toThrow(/check/i);
      await expect(
        db.updateTable("music_rendition_desired_assignments").set({ revision: 0 }).execute()
      ).rejects.toThrow(/check/i);
      await db
        .updateTable("music_rendition_desired_assignments")
        .set({ revision: 2_147_483_647 })
        .execute();
      await expect(
        db
          .updateTable("music_rendition_desired_assignments")
          .set({ revision: 2_147_483_648 })
          .execute()
      ).rejects.toThrow(/check|integer/i);
    });

    if (dialect.name === "postgres") {
      it("refuses a borrowed repeatable-read downgrade without dropping the table", async () => {
        const db = ctx.handle.db;
        await db
          .transaction()
          .setIsolationLevel("repeatable read")
          .execute(async (trx) => {
            await expect(migration.down!(trx)).rejects.toThrow(/fresh read-committed/);
            expect(
              (await sql`select * from music_rendition_desired_assignments`.execute(trx)).rows
            ).toEqual([]);
          });
      });
      it("uses a fresh read-committed transaction under a repeatable-read session default", async () => {
        const db = ctx.handle.db;
        await db.connection().execute(async (connection) => {
          await sql`set default_transaction_isolation = 'repeatable read'`.execute(connection);
          try {
            await migration.down!(connection);
            await migration.up(connection);
            expect(
              await sql`select * from music_rendition_desired_assignments`.execute(connection)
            ).toMatchObject({ rows: [] });
          } finally {
            await sql`set default_transaction_isolation = 'read committed'`.execute(connection);
          }
        });
      });

      it("refuses NOWAIT while an independent transaction inserts, then preserves committed rows", async () => {
        const db = ctx.handle.db;
        const seeded = await seedRepresentation(db);
        await db.connection().execute(async (writer) => {
          await writer.transaction().execute(async (trx) => {
            await trx
              .insertInto("music_rendition_desired_assignments")
              .values(desiredRow(seeded.representation, seeded.profile, seeded.root))
              .execute();
            await db.connection().execute(async (downgrader) => {
              await expect(migration.down!(downgrader)).rejects.toMatchObject({ code: "55P03" });
            });
          });
        });
        const retained = await db
          .selectFrom("music_rendition_desired_assignments")
          .selectAll()
          .execute();
        await expect(migration.down!(db)).rejects.toThrow(/backup/);
        expect(
          await db.selectFrom("music_rendition_desired_assignments").selectAll().execute()
        ).toEqual(retained);
      });
    }
  });
}

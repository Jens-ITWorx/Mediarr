import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "./testing.js";
import { migrations, sql, type Db } from "./index.js";

for (const dialect of await testDialects()) {
  describe(dialect.name, () => {
    let ctx: TestDbContext;
    const migration = migrations["0106_audiobook_desired_assignments"]!;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => ctx.cleanup());

    const editionColumns = (db: Db) =>
      dialect.name === "sqlite"
        ? sql`pragma table_info(audiobook_editions)`.execute(db)
        : sql`select column_name, data_type, is_nullable, column_default, ordinal_position
      from information_schema.columns where table_schema = current_schema()
      and table_name = 'audiobook_editions' order by ordinal_position`.execute(db);

    it("registers the new separate table and permits an empty lossless downgrade/re-upgrade", async () => {
      const db = ctx.handle.db;
      const before = await editionColumns(db);
      await migration.down!(db);
      await migration.up(db);
      expect(await editionColumns(db)).toEqual(before);
      expect(await db.selectFrom("audiobook_desired_assignments").selectAll().execute()).toEqual(
        []
      );
    });

    async function seedEdition(db: Db) {
      const id = randomUUID(),
        now = "2026-01-01T00:00:00.000Z";
      await db
        .insertInto("media_identities")
        .values({ id, kind: "audiobook-edition", created_at: now, updated_at: now })
        .execute();
      // Existing Edition parent keys are also text; seed the complete hierarchy through SQL.
      const author = randomUUID(),
        work = randomUUID();
      await db
        .insertInto("media_identities")
        .values([
          { id: author, kind: "author", created_at: now, updated_at: now },
          { id: work, kind: "work", created_at: now, updated_at: now },
        ])
        .execute();
      await db
        .insertInto("authors")
        .values({
          identity_id: author,
          name: "Author",
          sort_name: "author",
          monitored: 1,
          added_at: now,
        })
        .execute();
      await db
        .insertInto("works")
        .values({
          identity_id: work,
          author_identity_id: author,
          title: "Work",
          series_name: null,
          series_position: null,
          first_published_year: null,
          monitored: 1,
        })
        .execute();
      await db
        .insertInto("audiobook_editions")
        .values({
          identity_id: id,
          work_identity_id: work,
          subtitle: null,
          language: null,
          abridged: null,
          publisher: null,
          publication_date: null,
          isbn: null,
          total_duration_seconds: null,
          expected_part_count: null,
          quality_profile_id: null,
          monitored: 1,
          manual_locks: "[]",
          created_at: now,
          updated_at: now,
        })
        .execute();
      return id;
    }
    const desiredRow = (edition_identity_id: string) => ({
      edition_identity_id,
      quality_profile_id: null,
      root_folder_id: null,
      audio_target: null,
      revision: 1,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });

    it("uses restrictive existing text-key FKs and refuses loss of even an explicit-default row", async () => {
      const db = ctx.handle.db;
      await expect(
        db.insertInto("audiobook_desired_assignments").values(desiredRow(randomUUID())).execute()
      ).rejects.toThrow(/foreign key/i);
      const id = await seedEdition(db);
      const invalid = desiredRow(id),
        now = invalid.created_at;
      await db.insertInto("audiobook_desired_assignments").values(invalid).execute();
      const retained = await db.selectFrom("audiobook_desired_assignments").selectAll().execute();
      await expect(migration.down!(db)).rejects.toThrow(/backup/);
      expect(await db.selectFrom("audiobook_desired_assignments").selectAll().execute()).toEqual(
        retained
      );
      await expect(
        db.deleteFrom("audiobook_editions").where("identity_id", "=", id).execute()
      ).rejects.toThrow(/foreign key/i);
      await expect(
        db
          .updateTable("audiobook_desired_assignments")
          .set({ quality_profile_id: randomUUID() })
          .execute()
      ).rejects.toThrow(/foreign key/i);
      await expect(
        db
          .updateTable("audiobook_desired_assignments")
          .set({ root_folder_id: randomUUID() })
          .execute()
      ).rejects.toThrow(/foreign key/i);
      await expect(
        db
          .updateTable("audiobook_desired_assignments")
          .set({ audio_target: "x".repeat(257) })
          .execute()
      ).rejects.toThrow(/check/i);
      await expect(
        db.updateTable("audiobook_desired_assignments").set({ revision: 0 }).execute()
      ).rejects.toThrow(/check/i);
      const profile = randomUUID(),
        root = randomUUID();
      await db
        .insertInto("quality_profiles")
        .values({
          id: profile,
          name: "Referenced",
          items: "[]",
          cutoff: "WEBDL-1080p",
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "{}",
          size_limits: "{}",
          created_at: now,
          updated_at: now,
        })
        .execute();
      await db
        .insertInto("root_folders")
        .values({
          id: root,
          domain: "audiobook",
          path: "/fixture/audio",
          label: "Audio",
          created_at: now,
        })
        .execute();
      await db
        .updateTable("audiobook_desired_assignments")
        .set({ quality_profile_id: profile, root_folder_id: root })
        .execute();
      await expect(
        db.deleteFrom("quality_profiles").where("id", "=", profile).execute()
      ).rejects.toThrow(/foreign key/i);
      await expect(db.deleteFrom("root_folders").where("id", "=", root).execute()).rejects.toThrow(
        /foreign key/i
      );
    });

    if (dialect.name === "postgres") {
      it("starts a fresh read-committed downgrade despite a repeatable-read session default", async () => {
        await ctx.handle.db.connection().execute(async (connection) => {
          await sql`set default_transaction_isolation = 'repeatable read'`.execute(connection);
          try {
            expect(
              (
                await sql<{
                  isolation: string;
                }>`select current_setting('default_transaction_isolation') as isolation`.execute(
                  connection
                )
              ).rows[0]?.isolation
            ).toBe("repeatable read");
            await migration.down!(connection);
            expect(
              (
                await sql<{
                  gone: boolean;
                }>`select to_regclass('audiobook_desired_assignments') is null as gone`.execute(
                  connection
                )
              ).rows[0]?.gone
            ).toBe(true);
            await migration.up(connection);
            expect(
              await connection.selectFrom("audiobook_desired_assignments").selectAll().execute()
            ).toEqual([]);
          } finally {
            await sql`set default_transaction_isolation = 'read committed'`.execute(connection);
          }
        });
      });

      it("refuses NOWAIT while an independent writer owns an uncommitted retained row, then refuses committed loss", async () => {
        const db = ctx.handle.db;
        const id = await seedEdition(db);
        await db.connection().execute(async (writer) => {
          await writer.transaction().execute(async (trx) => {
            await trx.insertInto("audiobook_desired_assignments").values(desiredRow(id)).execute();
            const writerPid = (
              await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)
            ).rows[0]!.pid;
            await db.connection().execute(async (downgrader) => {
              const pid = (
                await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(downgrader)
              ).rows[0]!.pid;
              expect(pid).not.toBe(writerPid);
              await expect(migration.down!(downgrader)).rejects.toMatchObject({ code: "55P03" });
            });
            expect(
              await trx.selectFrom("audiobook_desired_assignments").selectAll().execute()
            ).toEqual([desiredRow(id)]);
          });
        });
        await expect(migration.down!(db)).rejects.toThrow(/backup/);
        expect(await db.selectFrom("audiobook_desired_assignments").selectAll().execute()).toEqual([
          desiredRow(id),
        ]);
      });

      it.each(["repeatable read", "serializable"] as const)(
        "refuses stale %s downgrade before losing a concurrently retained row",
        async (isolation) => {
          const db = ctx.handle.db;
          const id = await seedEdition(db);
          await db
            .transaction()
            .setIsolationLevel(isolation)
            .execute(async (trx) => {
              expect(
                await trx.selectFrom("audiobook_desired_assignments").selectAll().execute()
              ).toEqual([]);
              await db.insertInto("audiobook_desired_assignments").values(desiredRow(id)).execute();
              await expect(migration.down!(trx)).rejects.toThrow(/fresh read-committed/);
              expect(
                await trx.selectFrom("audiobook_desired_assignments").selectAll().execute()
              ).toEqual([]);
            });
          expect(
            await db.selectFrom("audiobook_desired_assignments").selectAll().execute()
          ).toEqual([desiredRow(id)]);
        }
      );
    }
  });
}

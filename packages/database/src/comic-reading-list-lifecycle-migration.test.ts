import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { migrations, nowIso } from "./index.js";
import { testDialects } from "./testing.js";

for (const dialect of await testDialects()) {
  it(`adds reversible Comic archive state and refuses retained archive loss [${dialect.name}]`, async () => {
    const { handle, cleanup } = await dialect.create();
    try {
      const db = handle.db;
      const migration = migrations["0105_comic_reading_list_lifecycle"];
      expect(migration).toBeDefined();
      if (!migration) return;
      await migration.down!(db);

      const id = randomUUID();
      const now = nowIso();
      await db
        .insertInto("comic_reading_lists")
        .values({
          id,
          name: "Retained Comic list",
          description: null,
          source: "manual",
          created_at: now,
          updated_at: now,
        })
        .execute();
      const before = await db
        .selectFrom("comic_reading_lists")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();

      await migration.up(db);
      expect(
        await sql<{
          archived_at: string | null;
        }>`select archived_at from comic_reading_lists where id = ${id}`.execute(db)
      ).toMatchObject({ rows: [{ archived_at: null }] });
      await sql`update comic_reading_lists set archived_at = ${now} where id = ${id}`.execute(db);

      await expect(migration.down?.(db)).rejects.toThrow(/archive|backup/i);
      expect(
        await sql<{
          archived_at: string | null;
        }>`select archived_at from comic_reading_lists where id = ${id}`.execute(db)
      ).toMatchObject({ rows: [{ archived_at: now }] });

      await sql`update comic_reading_lists set archived_at = null where id = ${id}`.execute(db);
      await migration.down?.(db);
      expect(
        await db
          .selectFrom("comic_reading_lists")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirst()
      ).toEqual(before);
      await migration.up(db);
      expect(
        await sql<{
          archived_at: string | null;
        }>`select archived_at from comic_reading_lists where id = ${id}`.execute(db)
      ).toMatchObject({ rows: [{ archived_at: null }] });
    } finally {
      await cleanup();
    }
  });
  if (dialect.name === "postgres")
    it("refuses stale downgrade after a concurrent Comic archive", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const id = randomUUID(),
        stamp = nowIso();
      try {
        await db
          .insertInto("comic_reading_lists")
          .values({
            id,
            name: "Concurrent archive",
            description: null,
            source: "manual",
            created_at: stamp,
            updated_at: stamp,
          })
          .execute();
        await db
          .transaction()
          .setIsolationLevel("repeatable read")
          .execute(async (trx) => {
            await trx
              .selectFrom("comic_reading_lists")
              .select("archived_at")
              .where("id", "=", id)
              .execute();
            await db
              .updateTable("comic_reading_lists")
              .set({ archived_at: stamp })
              .where("id", "=", id)
              .execute();
            await expect(
              migrations["0105_comic_reading_list_lifecycle"]!.down!(trx)
            ).rejects.toThrow(/fresh read-committed/i);
          });
        expect(
          (
            await db
              .selectFrom("comic_reading_lists")
              .select("archived_at")
              .where("id", "=", id)
              .executeTakeFirstOrThrow()
          ).archived_at
        ).toBe(stamp);
      } finally {
        await ctx.cleanup();
      }
    });
}

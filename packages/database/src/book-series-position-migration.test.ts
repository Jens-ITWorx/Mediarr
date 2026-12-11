import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { expect, it } from "vitest";
import { migrations, nowIso, sql } from "./index.js";
import { testDialects } from "./testing.js";

for (const dialect of await testDialects()) {
  it(`preserves Book series wire values and permits binary64 positions [${dialect.name}]`, async () => {
    const ctx = await dialect.create();
    try {
      const db = ctx.handle.db;
      const migration = migrations["0101_book_series_position_precision"];
      expect(migration).toBeDefined();
      const author = randomUUID(),
        work = randomUUID(),
        now = nowIso();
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
      if (dialect.name === "postgres")
        await sql`alter table works alter column series_position type real`.execute(db);
      await db
        .insertInto("works")
        .values({
          identity_id: work,
          author_identity_id: author,
          title: "Work",
          series_name: "Legacy",
          series_position: 1.23456789,
          monitored: 1,
        })
        .execute();
      const before = await db.selectFrom("works").selectAll().execute();
      const identities = await db
        .selectFrom("media_identities")
        .selectAll()
        .orderBy("id")
        .execute();
      await migration!.up(db as unknown as Kysely<unknown>);
      await migration!.up(db as unknown as Kysely<unknown>);
      expect(await db.selectFrom("works").selectAll().execute()).toEqual(before);
      expect(await db.selectFrom("media_identities").selectAll().orderBy("id").execute()).toEqual(
        identities
      );
      for (const value of [0, 0.1, 1.23456789, 1e100]) {
        await db
          .updateTable("works")
          .set({ series_position: value })
          .where("identity_id", "=", work)
          .execute();
        expect(
          (await db.selectFrom("works").select("series_position").executeTakeFirstOrThrow())
            .series_position
        ).toBe(value);
      }
      if (dialect.name === "postgres") {
        expect(
          (
            await sql<{ data_type: string }>`select data_type from information_schema.columns
          where table_schema = current_schema() and table_name = 'works' and column_name = 'series_position'`.execute(
              db
            )
          ).rows
        ).toEqual([{ data_type: "double precision" }]);
        await expect(migration!.down!(db as unknown as Kysely<unknown>)).rejects.toThrow(/backup/i);
        expect(
          (await db.selectFrom("works").select("series_position").executeTakeFirstOrThrow())
            .series_position
        ).toBe(1e100);
      }
      await db
        .updateTable("works")
        .set({ series_position: null })
        .where("identity_id", "=", work)
        .execute();
      await migration!.down!(db as unknown as Kysely<unknown>);
      await migration!.up(db as unknown as Kysely<unknown>);
      expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });
}

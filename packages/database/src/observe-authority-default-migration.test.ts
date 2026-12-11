import { describe, expect, it } from "vitest";
import { sql } from "kysely";
import { migrateToLatest, migrations } from "./migrate.js";
import { testDialects } from "./testing.js";

const key = "runtime.denyAllSideEffects";
const migration = migrations["0319_observe_authority_default"]!;

describe.each(await testDialects())("Observe authority default migration [$name]", ({ create }) => {
  it("initializes the canonical normal default and backfills only an absent legacy flag", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db;
      const flag = () => db.selectFrom("app_settings").selectAll().where("key", "=", key).executeTakeFirst();
      expect(await flag()).toMatchObject({ value: "0" });
      expect(await db.selectFrom("app_settings").select("value").where("key", "=", "runtime.mode").executeTakeFirst()).toEqual({ value: "normal" });
      await db.deleteFrom("app_settings").where("key", "=", key).execute();
      await migration.up(db);
      expect(await flag()).toMatchObject({ value: "0" });
      for (const value of ["1", "0", "unknown", ""]) {
        await db.updateTable("app_settings").set({ value, updated_at: "2026-01-01T00:00:00.000Z" }).where("key", "=", key).execute();
        const before = await flag();
        await migration.up(db);
        await migration.down!(db);
        expect(await flag()).toEqual(before);
      }
    } finally { await ctx.cleanup(); }
  });

  it("does not recreate a deleted authority flag on later migrate-to-latest", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db;
      await db.deleteFrom("app_settings").where("key", "=", key).execute();
      await migrateToLatest(db);
      expect(await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst()).toBeUndefined();
    } finally { await ctx.cleanup(); }
  });

  it("preserves a null value in a nullable legacy settings shape", async () => {
    const ctx = await create();
    try {
      await ctx.handle.db.transaction().execute(async trx => {
        // A temporary legacy table shadows canonical NOT NULL app_settings on this connection.
        // The production schema is never weakened to fabricate a nullable setting.
        await sql`create temporary table app_settings (key text primary key, value text, updated_at text not null)`.execute(trx);
        await sql`insert into app_settings (key, value, updated_at) values (${key}, null, 'legacy')`.execute(trx);
        await migration.up(trx);
        await migration.down!(trx);
        expect((await sql<{ value: string | null; updated_at: string }>`select value, updated_at from app_settings where key = ${key}`.execute(trx)).rows)
          .toEqual([{ value: null, updated_at: "legacy" }]);
      });
    } finally { await ctx.cleanup(); }
  });
});

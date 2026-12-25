import { sql } from "kysely";
import { expect, it } from "vitest";
import { migrateToLatest, migrations, Migrator } from "./migrate.js";
import { testDialects } from "./testing.js";

for (const dialect of await testDialects()) {
  it(`keeps migration order across a backwards clock step and rejects reordered history [${dialect.name}]`, async () => {
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    try {
      const migrator = new Migrator({ db, provider: { getMigrations: async () => migrations } });
      const down = await migrator.migrateDown();
      expect(down.error).toBeUndefined();
      const names = Object.keys(migrations).sort();
      const last = names.at(-1)!;
      const previous = names.at(-2)!;
      const ahead = new Date(Date.now() + 86_400_000).toISOString();
      await sql`update kysely_migration set "timestamp" = ${ahead} where name = ${previous}`.execute(db);

      await migrateToLatest(db);
      const ledger = async () =>
        (await sql<{ name: string; timestamp: string }>`select name, "timestamp" from kysely_migration
          order by name desc limit 2`.execute(db)).rows;
      expect(await ledger()).toEqual([{ name: last, timestamp: ahead }, { name: previous, timestamp: ahead }]);
      await migrateToLatest(db);

      // An existing inversion must still block startup. Do not repair or reorder old rows.
      await sql`update kysely_migration set "timestamp" = '2000-01-01T00:00:00.000Z' where name = ${last}`.execute(db);
      const corrupt = await ledger();
      await expect(migrateToLatest(db)).rejects.toThrow(/corrupted migrations/);
      expect(await ledger()).toEqual(corrupt);
    } finally {
      await ctx.cleanup();
    }
  });
}

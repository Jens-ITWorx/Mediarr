import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql, type Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { createSqliteDb } from "./connect.js";
import { Migrator, type Migration } from "./migrate.js";

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");

async function tables(db: Kysely<unknown>): Promise<string[]> {
  const rows = await sql<{ name: string }>`
    select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name
  `.execute(db);
  return rows.rows.map((row) => row.name);
}

describe("SQLite migrations run in one transaction", () => {
  it("rolls back every pending migration and its ledger row when one fails halfway", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-tx-migrate-"));
    const handle = createSqliteDb(path.join(dir, "test.db"));
    const db = handle.db as unknown as Kysely<unknown>;
    let failSecond = true;
    const set: Record<string, Migration> = {
      "0001_first": {
        up: async (trx) => {
          await trx.schema.createTable("first_table").addColumn("id", "integer").execute();
        },
      },
      "0002_second": {
        up: async (trx) => {
          await trx.schema.alterTable("first_table").addColumn("half", "text").execute();
          if (failSecond) throw new Error("boom halfway");
          await trx.schema.createTable("second_table").addColumn("id", "integer").execute();
        },
      },
    };
    const migrator = new Migrator({ db, provider: { getMigrations: async () => set } });
    try {
      const failed = await migrator.migrateToLatest();
      expect(failed.error).toBeInstanceOf(Error);
      // Neither the first migration nor the half-applied column survives, and nothing is recorded.
      expect(await tables(db)).not.toContain("first_table");
      const ledger = await sql<{ n: number }>`select count(*) as n from kysely_migration`.execute(
        db
      );
      expect(Number(ledger.rows[0]?.n)).toBe(0);

      // The next start re-runs the same set cleanly instead of failing on "duplicate column".
      failSecond = false;
      const retried = await migrator.migrateToLatest();
      expect(retried.error).toBeUndefined();
      expect(await tables(db)).toEqual(expect.arrayContaining(["first_table", "second_table"]));
    } finally {
      await handle.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps migrations free of statements a transaction would change or refuse", () => {
    const offenders: string[] = [];
    for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".ts"))) {
      const source = readFileSync(path.join(migrationsDir, file), "utf8");
      // PRAGMA foreign_keys is a no-op inside a transaction; VACUUM fails inside one.
      if (/\b(pragma|vacuum)\b/i.test(source)) offenders.push(`${file}: PRAGMA/VACUUM`);
      // A nested transaction must be guarded, because the migrator already runs inside one.
      if (source.includes(".transaction()") && !source.includes("isTransaction"))
        offenders.push(`${file}: unguarded db.transaction()`);
    }
    expect(offenders).toEqual([]);
  });
});

import { describe, expect, it, vi } from "vitest";
import { createPostgresDb, sql } from "@mediarr/database";
import type * as Database from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { withMigrationConnection } from "./services/upgrade.js";

/**
 * Audit 2026-12-24: on PostgreSQL the start-up migrations ran on the request pool, whose statements
 * are bounded at 30 s; a migration that rewrites or indexes a large table failed, rolled back and
 * failed again on every restart. Migrations now run on their own connection without that bound.
 */
const pools = vi.hoisted(() => [] as { url: string; options: unknown }[]);
vi.mock("@mediarr/database", async (importOriginal) => {
  const actual = await importOriginal<typeof Database>();
  return {
    ...actual,
    createPostgresDb: (url: string, options?: Parameters<typeof actual.createPostgresDb>[1]) => {
      pools.push({ url, options });
      return actual.createPostgresDb(url, options);
    },
  };
});

const url = process.env["TEST_POSTGRES_URL"];
const unreachable = "postgres://mediarr@127.0.0.1:1/never";
const postgresConfig = (target: string) =>
  ({ database: { driver: "postgres", url: { reveal: () => target } } }) as never;

describe("the connection schema migrations run on", () => {
  it("is the normal handle on SQLite (no statement timeout there)", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const used = await withMigrationConnection(
        ctx.handle,
        { database: { driver: "sqlite", sqlitePath: ":memory:" } } as never,
        async (db) => db
      );
      expect(used).toBe(ctx.handle.db);
    } finally {
      await ctx.cleanup();
    }
  });

  it("is a separate PostgreSQL pool without statement timeouts", async () => {
    const request = createPostgresDb(unreachable, { max: 1 });
    try {
      pools.length = 0;
      const used = await withMigrationConnection(request, postgresConfig(unreachable), async (db) => db);
      expect(used).not.toBe(request.db);
      expect(pools).toEqual([{ url: unreachable, options: expect.objectContaining({ unboundedStatements: true }) }]);
    } finally {
      await request.destroy();
    }
  });

  it.skipIf(!url)("has no statement timeout on a real PostgreSQL, unlike the request pool", async () => {
    const bounded = createPostgresDb(url!, { max: 1, statementTimeoutMs: 200, queryTimeoutMs: 2_000 });
    try {
      await expect(sql`select pg_sleep(0.5)`.execute(bounded.db)).rejects.toThrow(/statement timeout/i);
      const timeout = await withMigrationConnection(bounded, postgresConfig(url!), async (db) => {
        await sql`select pg_sleep(0.5)`.execute(db);
        return (await sql<{ statement_timeout: string }>`show statement_timeout`.execute(db)).rows[0]!.statement_timeout;
      });
      expect(timeout).toBe("0");
    } finally {
      await bounded.destroy();
    }
  });
});

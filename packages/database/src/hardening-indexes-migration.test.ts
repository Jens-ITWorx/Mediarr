import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { isPostgresDb, sql, type Db } from "./index.js";
import { down, up } from "./migrations/0134_hardening_indexes.js";
import { testDialects } from "./testing.js";

const EXPECTED = [
  "jobs_queued_at_idx",
  "jobs_status_finished_at_idx",
  "jobs_type_resource_queued_idx",
  "grabs_status_idx",
  "grabs_resource_status_idx",
  "grabs_grabbed_at_idx",
  "grabs_release_title_idx",
  "search_attempts_started_at_idx",
  "decision_snapshots_decided_at_idx",
  "music_add_requests_current_job_idx",
  "resource_leases_live_expires_idx",
];

async function indexNames(db: Db): Promise<string[]> {
  const rows = isPostgresDb(db)
    ? await sql<{
        name: string;
      }>`select indexname as name from pg_indexes where schemaname = current_schema()`.execute(db)
    : await sql<{ name: string }>`select name from sqlite_master where type = 'index'`.execute(db);
  return rows.rows.map((row) => row.name);
}

describe.each(await testDialects())("Hardening indexes migration 0132 [$name]", ({ create }) => {
  it("creates every audit D8/A12/A13 index, and down/up round-trips idempotently", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      expect(await indexNames(db)).toEqual(expect.arrayContaining(EXPECTED));
      const schema = db as unknown as Kysely<unknown>;
      await down(schema);
      const afterDown = await indexNames(db);
      for (const name of EXPECTED) expect(afterDown).not.toContain(name);
      await up(schema);
      await up(schema); // ifNotExists: re-running is harmless
      expect(await indexNames(db)).toEqual(expect.arrayContaining(EXPECTED));
    } finally {
      await cleanup();
    }
  });

  it("the live-lease index is partial (unreleased rows only)", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const definition = isPostgresDb(db)
        ? (
            await sql<{
              def: string;
            }>`select indexdef as def from pg_indexes where indexname = 'resource_leases_live_expires_idx'`.execute(
              db
            )
          ).rows[0]?.def
        : (
            await sql<{
              def: string;
            }>`select sql as def from sqlite_master where name = 'resource_leases_live_expires_idx'`.execute(
              db
            )
          ).rows[0]?.def;
      expect(definition?.toLowerCase()).toMatch(/where\s*\(?\s*released_at is null/);
    } finally {
      await cleanup();
    }
  });
});

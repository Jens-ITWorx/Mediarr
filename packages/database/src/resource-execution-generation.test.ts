import { describe, expect, it } from "vitest";
import type { Kysely } from "kysely";
import { nowIso, sql } from "./index.js";
import { down, up } from "./migrations/0079_resource_execution_generation.js";
import { testDialects } from "./testing.js";

describe.each(await testDialects())(
  "resource execution generation migration [$name]",
  ({ create }) => {
    it("preserves legacy leases without guessing their generation and supports rollback", async () => {
      const { handle, cleanup } = await create();
      try {
        const migrationDb = handle.db as unknown as Kysely<unknown>;
        await down(migrationDb);
        const now = nowIso();
        await sql`insert into resource_leases (
        id, job_id, workload, resource_class, keys, acquired_at, heartbeat_at, expires_at, released_at
      ) values ('legacy', 'legacy-job', 'archival', 'net', '[]', ${now}, ${now}, ${now}, null)`.execute(
          handle.db
        );
        await up(migrationDb);
        const row = await handle.db
          .selectFrom("resource_leases")
          .selectAll()
          .executeTakeFirstOrThrow();
        expect(row).toMatchObject({
          id: "legacy",
          job_id: "legacy-job",
          execution_generation: null,
          acquired_at: now,
          heartbeat_at: now,
          expires_at: now,
          released_at: null,
        });
        await handle.db
          .updateTable("resource_leases")
          .set({ execution_generation: 7 })
          .where("id", "=", "legacy")
          .execute();
        await down(migrationDb);
        expect(
          (await sql<{ id: string }>`select id from resource_leases`.execute(handle.db)).rows
        ).toEqual([{ id: "legacy" }]);
        await expect(
          handle.db.selectFrom("resource_leases").select("execution_generation").execute()
        ).rejects.toThrow();
      } finally {
        await cleanup();
      }
    });
  }
);

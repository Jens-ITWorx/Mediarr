import { describe, expect, it } from "vitest";
import { isPostgresDb, sql } from "./index.js";
import { testDialects } from "./testing.js";
import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { down, up } from "./migrations/0091_music_receipt_chain_indexes.js";

describe.each(await testDialects())("Music receipt-chain indexes [$name]", ({ create }) => {
  it("indexes both histories by the stable FileAsset before bounded receipt traversal", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const indexes = isPostgresDb(db)
        ? await sql<{
            name: string;
          }>`select indexname as name from pg_indexes where schemaname = current_schema()`.execute(
            db
          )
        : await sql<{ name: string }>`select name from sqlite_master where type = 'index'`.execute(
            db
          );
      expect(indexes.rows.map((row) => row.name)).toEqual(
        expect.arrayContaining(["music_import_fulfillments_file", "rename_operations_file_plan"])
      );
    } finally {
      await cleanup();
    }
  });
  it("preserves historical payloads, receipts and active phases when adding or removing only indexes", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const schema = db as unknown as Kysely<unknown>;
      await down(schema);
      const planId = randomUUID();
      const fileId = randomUUID();
      const stamp = new Date().toISOString();
      await db
        .insertInto("import_plans")
        .values({
          id: planId,
          correlation_id: planId,
          plan: '{"historical":"unchanged"}',
          status: "completed",
          op_count: 0,
          error: null,
          created_at: stamp,
          updated_at: stamp,
          completed_at: stamp,
        })
        .execute();
      await db
        .insertInto("music_import_fulfillments")
        .values({
          plan_id: planId,
          transfer_id: randomUUID(),
          edition_id: randomUUID(),
          track_id: randomUUID(),
          file_asset_id: fileId,
          payload: '{"immutable":"import"}',
          status: "completed",
          created_at: stamp,
          completed_at: stamp,
        })
        .execute();
      await db
        .insertInto("rename_operations")
        .values({
          plan_id: planId,
          resource_ref: `album:${randomUUID()}`,
          file_asset_id: fileId,
          active_file_asset_id: fileId,
          payload: '{"immutable":"rename"}',
          status: "metadata_pending",
          actor_id: null,
          error: null,
          created_at: stamp,
          updated_at: stamp,
        })
        .execute();
      const snapshot = async () => ({
        imports: await db.selectFrom("music_import_fulfillments").selectAll().execute(),
        renames: await db.selectFrom("rename_operations").selectAll().execute(),
        journals: await db.selectFrom("import_plans").selectAll().execute(),
        migrations: await sql`select * from kysely_migration order by name`.execute(db),
      });
      const before = await snapshot();
      await up(schema);
      expect(await snapshot()).toEqual(before);
      await down(schema);
      expect(await snapshot()).toEqual(before);
      await up(schema);
    } finally {
      await cleanup();
    }
  });
});

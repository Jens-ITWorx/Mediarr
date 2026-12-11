import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "./index.js";
import { down, up } from "./migrations/0087_music_import_fulfillments.js";
import {
  down as downRenditions,
  up as upRenditions,
} from "./migrations/0097_music_rendition_imports.js";
import { testDialects } from "./testing.js";

async function seedJournal(db: Db) {
  const id = randomUUID();
  const now = nowIso();
  await db
    .insertInto("import_plans")
    .values({
      id,
      status: "planned",
      plan: "{}",
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
      completed_at: null,
      error: null,
      op_count: 0,
    })
    .execute();
  return id;
}

describe.each(await testDialects())("Music fulfillment migration [$name]", ({ create }) => {
  it("does not infer legacy intents or alter existing journals on down/up", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      await seedJournal(db);
      const before = await db.selectFrom("import_plans").selectAll().execute();
      await downRenditions(db as unknown as Kysely<unknown>);
      await down(db as unknown as Kysely<unknown>);
      await up(db as unknown as Kysely<unknown>);
      await upRenditions(db as unknown as Kysely<unknown>);
      expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual(before);
      expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it.each(["pending", "completed"] as const)(
    "retains %s intent and its unique journal independently of catalog history",
    async (status) => {
      const { handle, cleanup } = await create();
      try {
        const db = handle.db;
        const id = await seedJournal(db);
        const row = {
          plan_id: id,
          transfer_id: randomUUID(),
          edition_id: randomUUID(),
          track_id: randomUUID(),
          payload: "{}",
          status,
          file_asset_id: null,
          created_at: nowIso(),
          completed_at: status === "completed" ? nowIso() : null,
        };
        await db.insertInto("music_import_fulfillments").values(row).execute();
        await expect(
          db.insertInto("music_import_fulfillments").values(row).execute()
        ).rejects.toThrow();
        await expect(
          db.deleteFrom("import_plans").where("id", "=", id).execute()
        ).rejects.toThrow();
        expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual([
          { ...row, execution_token: null, execution_owner: null, execution_phase: null },
        ]);
      } finally {
        await cleanup();
      }
    }
  );
});

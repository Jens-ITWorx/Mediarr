import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { down, up } from "./migrations/0088_music_import_execution_claims.js";
import { testDialects } from "./testing.js";

describe.each(await testDialects())("Music execution claim migration [$name]", ({ create }) => {
  it.each(["pending", "completed"] as const)(
    "preserves legacy %s evidence without assigning execution",
    async (status) => {
      const { handle, cleanup } = await create();
      try {
        const db = handle.db;
        const schema = db as unknown as Kysely<unknown>;
        await down(schema);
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
        const legacy = {
          plan_id: id,
          transfer_id: randomUUID(),
          edition_id: randomUUID(),
          track_id: randomUUID(),
          payload: '{"legacy":true}',
          status,
          file_asset_id: null,
          created_at: now,
          completed_at: status === "completed" ? now : null,
        };
        await db.insertInto("music_import_fulfillments").values(legacy).execute();
        const journals = await db.selectFrom("import_plans").selectAll().execute();
        await up(schema);
        expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual([
          { ...legacy, execution_token: null, execution_owner: null, execution_phase: null },
        ]);
        await db
          .updateTable("music_import_fulfillments")
          .set({
            execution_token: randomUUID(),
            execution_owner: "fixture-job",
            execution_phase: "physical",
          })
          .execute();
        await down(schema);
        expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual([
          legacy,
        ]);
        await up(schema);
        expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual(journals);
      } finally {
        await cleanup();
      }
    }
  );
});

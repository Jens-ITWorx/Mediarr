import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "./index.js";
import { down, up } from "./migrations/0081_audiobook_import_fulfillment.js";
import { testDialects } from "./testing.js";

async function seedJournal(db: Db) {
  const planId = randomUUID();
  const operationId = randomUUID();
  const now = nowIso();
  await db
    .insertInto("import_plans")
    .values({
      id: planId,
      status: "planned",
      plan: JSON.stringify({ id: planId, files: [], collisions: [] }),
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
      completed_at: null,
      error: null,
      op_count: 1,
    })
    .execute();
  await db
    .insertInto("file_operations")
    .values({
      id: operationId,
      plan_id: planId,
      step_index: 0,
      kind: "verify",
      source_path: null,
      target_path: "/synthetic/legacy-target.m4b",
      expected: JSON.stringify({ synthetic: true }),
      state: "pending",
      attempt: 0,
      started_at: null,
      finished_at: null,
      error: null,
    })
    .execute();
  return { planId };
}

describe.each(await testDialects())("Audiobook fulfillment migration [$name]", ({ create }) => {
  it("adds no guessed intents and preserves legacy journal rows across down/up", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const migration = db as unknown as Kysely<unknown>;
      const { planId } = await seedJournal(db);
      const plansBefore = await db.selectFrom("import_plans").selectAll().execute();
      const operationsBefore = await db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", planId)
        .execute();

      await down(migration);
      expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual(plansBefore);
      expect(
        await db.selectFrom("file_operations").selectAll().where("plan_id", "=", planId).execute()
      ).toEqual(operationsBefore);

      await up(migration);
      expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual(plansBefore);
      expect(
        await db.selectFrom("file_operations").selectAll().where("plan_id", "=", planId).execute()
      ).toEqual(operationsBefore);
      expect(await db.selectFrom("audiobook_import_fulfillments").selectAll().execute()).toEqual(
        []
      );
    } finally {
      await cleanup();
    }
  });

  it.each(["pending", "completed"] as const)(
    "%s intent is unique per plan and prevents deleting its journal",
    async (status) => {
      const { handle, cleanup } = await create();
      try {
        const db = handle.db;
        const { planId } = await seedJournal(db);
        const now = nowIso();
        const intent = {
          plan_id: planId,
          edition_identity_id: randomUUID(),
          payload: JSON.stringify({ synthetic: true }),
          status,
          representation_id: status === "completed" ? randomUUID() : null,
          created_at: now,
          completed_at: status === "completed" ? now : null,
        };
        await db.insertInto("audiobook_import_fulfillments").values(intent).execute();

        await expect(
          db.insertInto("audiobook_import_fulfillments").values(intent).execute()
        ).rejects.toThrow();
        await expect(
          db.deleteFrom("import_plans").where("id", "=", planId).execute()
        ).rejects.toThrow();

        expect(
          await db.selectFrom("import_plans").select("id").where("id", "=", planId).execute()
        ).toEqual([{ id: planId }]);
        expect(
          await db
            .selectFrom("file_operations")
            .select("plan_id")
            .where("plan_id", "=", planId)
            .execute()
        ).toEqual([{ plan_id: planId }]);
        expect(
          await db
            .selectFrom("audiobook_import_fulfillments")
            .select(["plan_id", "status"])
            .where("plan_id", "=", planId)
            .execute()
        ).toEqual([{ plan_id: planId, status }]);
      } finally {
        await cleanup();
      }
    }
  );
});

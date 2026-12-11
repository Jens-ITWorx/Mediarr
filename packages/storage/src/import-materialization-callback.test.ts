import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { ImportExecutor, planImport } from "./index.js";
import { testWriteAuthorizer } from "./testing.js";

async function syntheticPlan(tmp: string) {
  const sourcePath = path.join(tmp, "synthetic-source.m4b");
  writeFileSync(sourcePath, Buffer.from("synthetic audiobook payload"));
  return planImport({
    files: [
      {
        sourcePath,
        targetPath: path.join(tmp, "library", "Synthetic Book", "Synthetic Book.m4b"),
        role: "media",
      },
    ],
    policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
  });
}

function intentFor(planId: string) {
  return {
    plan_id: planId,
    edition_identity_id: randomUUID(),
    payload: JSON.stringify({ synthetic: true }),
    status: "pending" as const,
    representation_id: null,
    created_at: nowIso(),
    completed_at: null,
  };
}

describe.each(await testDialects())(
  "import plan materialization callback [$name]",
  ({ create }) => {
    it("commits journal rows and its intent together, with idempotent repeat creation", async () => {
      const { handle, cleanup } = await create();
      const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-materialize-intent-"));
      try {
        const db = handle.db;
        const plan = await syntheticPlan(tmp);
        const executor = new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() });
        let callbackCalls = 0;

        await executor.createPlan(plan, async (trx) => {
          callbackCalls++;
          expect(
            await trx.selectFrom("import_plans").select("id").where("id", "=", plan.id).execute()
          ).toEqual([{ id: plan.id }]);
          const operations = await trx
            .selectFrom("file_operations")
            .select("id")
            .where("plan_id", "=", plan.id)
            .execute();
          expect(operations.length).toBeGreaterThan(0);
          await trx
            .insertInto("audiobook_import_fulfillments")
            .values(intentFor(plan.id))
            .execute();
        });

        const plans = await db
          .selectFrom("import_plans")
          .selectAll()
          .where("id", "=", plan.id)
          .execute();
        const operations = await db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", plan.id)
          .orderBy("step_index")
          .execute();
        const intents = await db
          .selectFrom("audiobook_import_fulfillments")
          .selectAll()
          .where("plan_id", "=", plan.id)
          .execute();
        expect(plans).toHaveLength(1);
        expect(operations.length).toBeGreaterThan(0);
        expect(intents).toHaveLength(1);

        await executor.createPlan(plan, async () => {
          callbackCalls++;
          throw new Error("existing plan must not rematerialize its callback");
        });

        expect(callbackCalls).toBe(1);
        expect(
          await db.selectFrom("import_plans").selectAll().where("id", "=", plan.id).execute()
        ).toEqual(plans);
        expect(
          await db
            .selectFrom("file_operations")
            .selectAll()
            .where("plan_id", "=", plan.id)
            .orderBy("step_index")
            .execute()
        ).toEqual(operations);
        expect(
          await db
            .selectFrom("audiobook_import_fulfillments")
            .selectAll()
            .where("plan_id", "=", plan.id)
            .execute()
        ).toEqual(intents);
      } finally {
        await cleanup();
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("rolls the plan, all journal operations, and a callback intent back on callback failure", async () => {
      const { handle, cleanup } = await create();
      const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-materialize-rollback-"));
      try {
        const db = handle.db;
        const plan = await syntheticPlan(tmp);
        const executor = new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() });

        await expect(
          executor.createPlan(plan, async (trx) => {
            await trx
              .insertInto("audiobook_import_fulfillments")
              .values(intentFor(plan.id))
              .execute();
            throw new Error("synthetic fulfillment intent failure");
          })
        ).rejects.toThrow("synthetic fulfillment intent failure");

        expect(
          await db.selectFrom("import_plans").selectAll().where("id", "=", plan.id).execute()
        ).toEqual([]);
        expect(
          await db
            .selectFrom("file_operations")
            .selectAll()
            .where("plan_id", "=", plan.id)
            .execute()
        ).toEqual([]);
        expect(
          await db
            .selectFrom("audiobook_import_fulfillments")
            .selectAll()
            .where("plan_id", "=", plan.id)
            .execute()
        ).toEqual([]);
      } finally {
        await cleanup();
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
);

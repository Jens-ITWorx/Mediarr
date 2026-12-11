import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  ConfigConflictError,
  ConfigStudio,
  lockCustomFormats,
  recordCustomFormatRevision,
} from "./configstudio.js";

const desired = (pattern: string) => [
  { name: "Penalty", spec: { conditions: [{ type: "title" as const, patterns: [pattern] }] } },
];
for (const dialect of await testDialects())
  describe(`format transactions [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("serializes concurrent full documents and rejects the stale writer", async () => {
      const studio = new ConfigStudio(ctx.handle.db);
      await studio.apply(desired("old"), { source: "manual" }, 0);
      const results = await Promise.allSettled([
        studio.apply(desired("first"), { source: "manual" }, 1),
        studio.apply(desired("second"), { source: "manual" }, 1),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(failure.reason).toBeInstanceOf(ConfigConflictError);
      expect(await studio.history()).toHaveLength(2);
    });

    it("preserves IDs and refuses referenced deletion including rollback", async () => {
      const db = ctx.handle.db;
      const studio = new ConfigStudio(db);
      await studio.apply([], { source: "manual" }, 0);
      await studio.apply(desired("old"), { source: "manual" }, 1);
      const before = await db.selectFrom("custom_formats").selectAll().executeTakeFirstOrThrow();
      const now = nowIso();
      await db
        .insertInto("quality_profiles")
        .values({
          id: "profile",
          name: "Protected",
          items: "[]",
          cutoff: "SD",
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: JSON.stringify({ [before.id]: -100 }),
          size_limits: "{}",
          created_at: now,
          updated_at: now,
        })
        .execute();
      await studio.apply(desired("new"), { source: "manual" }, 2);
      expect((await db.selectFrom("custom_formats").selectAll().executeTakeFirstOrThrow()).id).toBe(
        before.id
      );
      await expect(studio.rollback(1, 3)).rejects.toThrow("references");
      expect(await studio.history()).toHaveLength(3);
      expect(
        (await db.selectFrom("custom_formats").selectAll().executeTakeFirstOrThrow()).spec
      ).toContain("new");
    });

    it("external import revision invalidates draft and transaction failure rolls back both rows and history", async () => {
      const db = ctx.handle.db;
      const studio = new ConfigStudio(db);
      await studio.apply(desired("initial"), { source: "manual" }, 0);
      await db.transaction().execute(async (trx) => {
        await lockCustomFormats(trx);
        await trx
          .updateTable("custom_formats")
          .set({ spec: JSON.stringify(desired("imported")[0]!.spec) })
          .execute();
        await recordCustomFormatRevision(trx, { source: "import" });
      });
      await expect(studio.apply(desired("stale"), { source: "manual" }, 1)).rejects.toBeInstanceOf(
        ConfigConflictError
      );
      await expect(
        db.transaction().execute(async (trx) => {
          await lockCustomFormats(trx);
          await trx.deleteFrom("custom_formats").execute();
          await recordCustomFormatRevision(trx, { source: "import" });
          throw new Error("fixture failure");
        })
      ).rejects.toThrow("fixture failure");
      expect(await studio.history()).toHaveLength(2);
      expect(
        (await db.selectFrom("custom_formats").selectAll().executeTakeFirstOrThrow()).spec
      ).toContain("imported");
    });
  });

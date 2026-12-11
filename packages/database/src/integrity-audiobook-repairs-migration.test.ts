import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { testDialects } from "./testing.js";
import { up, down } from "./migrations/0147_integrity_audiobook_repairs.js";

describe.each(await testDialects())(
  "Audiobook integrity recovery migration [$name]",
  ({ create }) => {
    it("retains exact journal ownership after inventory removal and refuses a lossy downgrade", async () => {
      const ctx = await create();
      const db = ctx.handle.db;
      try {
        const row = {
          plan_id: randomUUID(),
          deletion_plan_id: randomUUID(),
          part_id: randomUUID(),
          file_asset_id: randomUUID(),
          gap_completed_at: null,
          gap_representation_updated_at: null,
          canonical_json: JSON.stringify({ title: "owned fixture" }),
          created_at: nowIso(),
        };
        await db.insertInto("integrity_audiobook_repairs").values(row).execute();
        await expect(
          db
            .insertInto("integrity_audiobook_repairs")
            .values({ ...row, plan_id: randomUUID() })
            .execute()
        ).rejects.toThrow();
        await expect(down(db)).rejects.toThrow(
          "Cannot discard Audiobook integrity recovery evidence"
        );
        expect(await db.selectFrom("integrity_audiobook_repairs").selectAll().execute()).toEqual([
          row,
        ]);
        // Remove only the test-owned receipt to exercise an empty schema rollback/reapply.
        await db
          .deleteFrom("integrity_audiobook_repairs")
          .where("plan_id", "=", row.plan_id)
          .execute();
        await down(db);
        await up(db);
        expect(await db.selectFrom("integrity_audiobook_repairs").selectAll().execute()).toEqual(
          []
        );
      } finally {
        await ctx.cleanup();
      }
    });
  }
);

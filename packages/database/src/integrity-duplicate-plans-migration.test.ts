import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { down as downIntegrityDuplicatePlans } from "./migrations/0075_integrity_duplicate_plans.js";
import { testDialects } from "./testing.js";

describe.each(await testDialects())("integrity duplicate plans migration [$name]", ({ create }) => {
  it("persists server-only review evidence and removes the dedicated table cleanly", async () => {
    const { handle, cleanup } = await create();
    try {
      const now = nowIso();
      const id = randomUUID();
      await handle.db
        .insertInto("integrity_duplicate_plans")
        .values({
          id,
          status: "review_required",
          plan_hash: "a".repeat(64),
          plan: '{"version":1,"mode":"dry-run"}',
          created_by: randomUUID(),
          created_at: now,
          updated_at: now,
          reviewed_by: null,
          reviewed_at: null,
          last_revalidated_at: null,
          revalidation: null,
        })
        .execute();
      const row = await handle.db
        .selectFrom("integrity_duplicate_plans")
        .select(["status", "plan_hash", "reviewed_at"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({
        status: "review_required",
        plan_hash: "a".repeat(64),
        reviewed_at: null,
      });

      await downIntegrityDuplicatePlans(handle.db);
      await expect(
        handle.db.selectFrom("integrity_duplicate_plans").select("id").execute()
      ).rejects.toThrow();
    } finally {
      await cleanup();
    }
  });
});

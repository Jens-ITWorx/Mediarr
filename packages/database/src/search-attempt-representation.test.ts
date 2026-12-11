import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { down as downSearchAttemptRepresentation } from "./migrations/0072_search_attempt_representation.js";
import { testDialects } from "./testing.js";

describe.each(await testDialects())("search attempt representation scope [$name]", ({ create }) => {
  it("stores a canonical slot and rolls the migration back cleanly", async () => {
    const { handle, cleanup } = await create();
    try {
      const now = nowIso();
      await handle.db
        .insertInto("search_attempts")
        .values({
          id: randomUUID(),
          intent: "{}",
          intent_hash: "scope",
          trigger: "campaign",
          resource_ref: "movie:scope",
          representation_slot: "uhd",
          plan: "[]",
          dispatched_count: 0,
          skipped_count: 0,
          result_count: 0,
          group_count: 0,
          duration_ms: 0,
          outcome: "completed",
          started_at: now,
          correlation_id: randomUUID(),
        })
        .execute();
      const row = await handle.db
        .selectFrom("search_attempts")
        .select("representation_slot")
        .where("resource_ref", "=", "movie:scope")
        .executeTakeFirstOrThrow();
      expect(row.representation_slot).toBe("uhd");

      await downSearchAttemptRepresentation(handle.db);
    } finally {
      await cleanup();
    }
  });
});

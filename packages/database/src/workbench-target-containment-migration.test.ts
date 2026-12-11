import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { down, up } from "./migrations/0058_workbench_target_containment.js";
import { testDialects } from "./testing.js";

const dialects = await testDialects();

describe.each(dialects)("Workbench target containment migration [$name]", ({ create }) => {
  it("stales legacy nonterminal plans that have no target identity evidence", async () => {
    const { handle, cleanup } = await create();
    try {
      await down(handle.db);
      const now = nowIso();
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      await handle.db
        .insertInto("workbench_plans")
        .values(
          ids.map((id, index) => ({
            id,
            plan_hash: "legacy",
            status: (["reviewed", "executing", "executed"] as const)[index]!,
            origin: "manual",
            origin_ref: null,
            operation_count: 0,
            total_storage_delta_bytes: 0,
            safe_mode_at_review: 0,
            conflicts: null,
            created_by: null,
            created_at: now,
            updated_at: now,
            executed_at: null,
            job_id: null,
          }))
        )
        .execute();

      await up(handle.db);
      const rows = await handle.db
        .selectFrom("workbench_plans")
        .select(["id", "status", "conflicts"])
        .where("id", "in", ids)
        .execute();
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(ids[0]!)?.status).toBe("stale");
      expect(byId.get(ids[1]!)?.status).toBe("stale");
      expect(byId.get(ids[0]!)?.conflicts).toContain("target containment evidence");
      expect(byId.get(ids[2]!)?.status).toBe("executed");
    } finally {
      await cleanup();
    }
  });
});

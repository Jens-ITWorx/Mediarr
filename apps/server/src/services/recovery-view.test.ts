import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { RecoveryViewService } from "./recovery-view.js";

let ctx: TestDbContext;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function strike(id: string, category: string | null, strikes: number): Promise<void> {
  await ctx.handle.db
    .insertInto("release_strikes")
    .values({
      id,
      fingerprint: `fp-${id}`,
      resource_ref: "movie:m1",
      release_title: `Release.${id}`,
      indexer_id: null,
      strikes,
      last_reason: "download stalled",
      last_category: category,
      evidence: null,
      blocked: 0,
      blocked_at: null,
      first_seen_at: "2026-11-06T10:00:00.000Z",
      last_seen_at: "2026-11-06T11:00:00.000Z",
    })
    .execute();
}

describe("download problems carry their strike limit (OP073)", () => {
  it("states at which strike the exact release is blocked", async () => {
    await strike("a", "stalled", 2);
    await strike("b", "import-failed", 1);
    await strike("c", null, 1);
    const problems = await new RecoveryViewService(ctx.handle.db).problems();
    const limit = (id: string) => problems.find((p) => p.fingerprint === `fp-${id}`)?.strikeLimit;
    expect(limit("a")).toBe(3);
    expect(limit("b")).toBe(2);
    // no stored category: the reason ("download stalled") classifies it
    expect(limit("c")).toBe(3);
  });
});

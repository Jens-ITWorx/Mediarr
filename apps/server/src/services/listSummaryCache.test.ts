import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { cachedListSummary } from "./listSummaryCache.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const write = (key: string) =>
  ctx.handle.db
    .insertInto("app_settings")
    .values({ key, value: "1", updated_at: new Date().toISOString() })
    .execute();

it("reuses a summary until anything is written over the connection", async () => {
  const db = ctx.handle.db;
  const owner = {};
  const compute = vi.fn(async () => ({ monitored: compute.mock.calls.length }));
  expect(await cachedListSummary(owner, db, "a", compute)).toEqual({ monitored: 1 });
  expect(await cachedListSummary(owner, db, "a", compute)).toEqual({ monitored: 1 });
  expect(compute).toHaveBeenCalledTimes(1);

  await write("summary-cache-test");
  expect(await cachedListSummary(owner, db, "a", compute)).toEqual({ monitored: 2 });
  expect(compute).toHaveBeenCalledTimes(2);

  // Inside a transaction on the same connection the same count applies.
  await db.transaction().execute(async (trx) => {
    expect(await cachedListSummary(owner, trx, "a", compute)).toEqual({ monitored: 2 });
  });
  expect(compute).toHaveBeenCalledTimes(2);
});

it("keeps request shapes and databases apart and expires entries", async () => {
  const db = ctx.handle.db;
  const owner = {};
  let n = 0;
  const compute = async () => ++n;
  expect(await cachedListSummary(owner, db, "q=a", compute, 1_000)).toBe(1);
  expect(await cachedListSummary(owner, db, "q=b", compute, 1_000)).toBe(2);
  expect(await cachedListSummary(owner, db, "q=a", compute, 1_000)).toBe(1);
  expect(await cachedListSummary({}, db, "q=a", compute, 1_000)).toBe(3);
  // 30 s later the entry is recomputed even without a write.
  expect(await cachedListSummary(owner, db, "q=a", compute, 31_001)).toBe(4);
});

it("does not keep a failed computation", async () => {
  const db = ctx.handle.db;
  const owner = {};
  await expect(
    cachedListSummary(owner, db, "a", async () => Promise.reject(new Error("boom")))
  ).rejects.toThrow("boom");
  expect(await cachedListSummary(owner, db, "a", async () => "ok")).toBe("ok");
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { REMOVED_TITLE_REF, lookupRemovedTitle } from "./routes/removedTitles.js";

let dbCtx: TestDbContext;
const MOVIE = "44444444-4444-4444-8444-444444444444";
const ADULT = "55555555-5555-4555-8555-555555555555";

beforeAll(async () => {
  dbCtx = await createSqliteTestDb();
  const db = dbCtx.handle.db;
  await db
    .insertInto("users")
    .values({ id: "u1", username: "jens", password_hash: "x", role: "admin", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", disabled_at: null })
    .execute();
  await db
    .insertInto("deletion_tombstones")
    .values([
      { id: "t-old", resource_ref: `movie:${MOVIE}`, identity_id: MOVIE, title: "Dune", year: 2021, reason: "manually_deleted", detail: null, blocks_reacquire: 1, created_at: "2026-10-01T09:00:00.000Z", created_by: null, cleared_at: "2026-10-02T09:00:00.000Z" },
      { id: "t-new", resource_ref: `movie:${MOVIE}#slot`, identity_id: MOVIE, title: "Dune", year: 2021, reason: "operator_deleted", detail: null, blocks_reacquire: 1, created_at: "2026-11-03T09:00:00.000Z", created_by: "u1", cleared_at: null },
      { id: "t-adult", resource_ref: `adult-scene:${ADULT}`, identity_id: ADULT, title: "Private", year: null, reason: "operator_deleted", detail: null, blocks_reacquire: 1, created_at: "2026-11-03T09:00:00.000Z", created_by: "u1", cleared_at: null },
    ])
    .execute();
});

afterAll(async () => {
  await dbCtx.cleanup();
});

describe("SN062 removed title lookup", () => {
  it("names the newest removal with the person who did it", async () => {
    expect(await lookupRemovedTitle(dbCtx.handle.db, `movie:${MOVIE}`)).toEqual({
      ref: `movie:${MOVIE}`,
      removed: { title: "Dune", year: 2021, reason: "operator_deleted", at: "2026-11-03T09:00:00.000Z", by: "jens", blocksReacquire: true },
    });
  });

  it("says nothing was recorded instead of guessing", async () => {
    expect((await lookupRemovedTitle(dbCtx.handle.db, "series:66666666-6666-4666-8666-666666666666")).removed).toBeNull();
  });

  it("never answers private kinds, also not through a shared identity", async () => {
    expect(REMOVED_TITLE_REF.test(`adult-scene:${ADULT}`)).toBe(false);
    expect((await lookupRemovedTitle(dbCtx.handle.db, `movie:${ADULT}`)).removed).toBeNull();
  });
});

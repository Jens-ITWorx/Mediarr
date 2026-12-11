import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { ListSyncEngine, type RemoteListItem } from "@mediarr/metadata";
import { applyListRemovals, listRemovedItems } from "./services/listRemovals.js";

let ctx: TestDbContext;
let remote: RemoteListItem[];
let engine: ListSyncEngine;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  engine = new ListSyncEngine(ctx.handle.db);
  engine.register({ kind: "fixture", fetchItems: async () => remote });
});
afterEach(async () => {
  await ctx.cleanup();
});

async function setup(onRemoval: string) {
  const db = ctx.handle.db;
  const sourceId = await engine.createSource({ name: "Watchlist", kind: "fixture", domain: "movie" });
  await db.updateTable("list_sources").set({ on_removal: onRemoval }).where("id", "=", sourceId).execute();
  const movies = new MovieRepository(db);
  const a = await movies.create({ title: "Alpha", year: 2001 });
  const b = await movies.create({ title: "Beta", year: 2002 });
  remote = [
    { externalKey: "a", title: "Alpha", year: 2001 },
    { externalKey: "b", title: "Beta", year: 2002 },
    { externalKey: "c", title: "Gamma" },
  ];
  await engine.sync(sourceId);
  await engine.resolveItem(sourceId, "a", a);
  await engine.resolveItem(sourceId, "b", b);
  return { sourceId, a, b };
}

const monitored = async (id: string) =>
  Number(
    (await ctx.handle.db.selectFrom("movies").select("monitored").where("identity_id", "=", id).executeTakeFirstOrThrow())
      .monitored
  );

it("ST063: unmonitor stops monitoring once, never deletes, and skips titles another list still holds", async () => {
  const db = ctx.handle.db;
  const { sourceId, a, b } = await setup("unmonitor");
  // another list still carries Beta
  const other = await engine.createSource({ name: "Other", kind: "fixture", domain: "movie" });
  remote = [{ externalKey: "b", title: "Beta", year: 2002 }];
  await engine.sync(other);
  await engine.resolveItem(other, "b", b);
  // Alpha, Beta and Gamma leave the first list
  remote = [];
  await engine.sync(sourceId);
  const result = await applyListRemovals(db, sourceId);
  expect(result.items.map((item) => [item.title, item.outcome])).toEqual([
    ["Alpha", "unmonitored"],
    ["Beta", "on_other_list"],
    ["Gamma", "not_in_library"],
  ]);
  expect(await monitored(a)).toBe(0);
  expect(await monitored(b)).toBe(1);
  expect(await db.selectFrom("movies").select("identity_id").execute()).toHaveLength(2);
  // applied exactly once
  expect((await applyListRemovals(db, sourceId)).items).toEqual([]);
  // a returning title starts clean
  remote = [{ externalKey: "a", title: "Alpha", year: 2001 }];
  await engine.sync(sourceId);
  const removed = await listRemovedItems(db, sourceId);
  expect(removed.map((item) => item.title).sort()).toEqual(["Beta", "Gamma"]);
  remote = [];
  await engine.sync(sourceId);
  expect((await applyListRemovals(db, sourceId)).items.map((item) => item.outcome)).toEqual([
    "already_unmonitored",
  ]);
});

it("ST063: review flags without touching the library and nothing only records the removal", async () => {
  const db = ctx.handle.db;
  const review = await setup("review");
  remote = [];
  await engine.sync(review.sourceId);
  const flagged = await applyListRemovals(db, review.sourceId);
  expect(flagged.flagged.map((item) => item.title)).toEqual(["Alpha", "Beta"]);
  expect(await monitored(review.a)).toBe(1);

  await db.updateTable("list_sources").set({ on_removal: "nothing" }).where("id", "=", review.sourceId).execute();
  remote = [{ externalKey: "a", title: "Alpha", year: 2001 }];
  await engine.sync(review.sourceId);
  remote = [];
  await engine.sync(review.sourceId);
  const kept = await applyListRemovals(db, review.sourceId);
  expect(kept.items.map((item) => [item.title, item.outcome])).toEqual([["Alpha", "kept"]]);
  expect(await monitored(review.a)).toBe(1);
});

import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MediaCollectionRepository, MovieRepository } from "@mediarr/domain";
import { movieCollectionMemberships } from "./movieCollectionMembership.js";

/** FS113 — the movie hero names its collection and its place in it. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

it("names each collection with the movie's place in its order", async () => {
  const movies = new MovieRepository(ctx.handle.db);
  const eleven = await movies.create({ title: "Ocean's Eleven", year: 2001 });
  const twelve = await movies.create({ title: "Ocean's Twelve", year: 2004 });
  const thirteen = await movies.create({ title: "Ocean's Thirteen", year: 2007 });
  const collections = new MediaCollectionRepository(ctx.handle.db);
  const id = await collections.create({
    domain: "movie",
    title: "Ocean's Collection",
    members: [
      { resourceRef: `movie:${eleven}`, memberIdentityId: eleven, title: "Ocean's Eleven", year: 2001 },
      { resourceRef: `movie:${twelve}`, memberIdentityId: twelve, title: "Ocean's Twelve", year: 2004 },
      { resourceRef: `movie:${thirteen}`, memberIdentityId: thirteen, title: "Ocean's Thirteen", year: 2007 },
    ],
  });
  expect(await movieCollectionMemberships(ctx.handle.db, twelve)).toEqual([
    { id, title: "Ocean's Collection", position: 2, total: 3 },
  ]);
  const loner = await movies.create({ title: "Heat", year: 1995 });
  expect(await movieCollectionMemberships(ctx.handle.db, loner)).toEqual([]);
});

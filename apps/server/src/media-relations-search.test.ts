import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, MusicRepository } from "@mediarr/domain";
import { relatedForRefs } from "./services/mediaRelations.js";

let ctx: TestDbContext;
let workId: string;
let artistId: string;

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const books = new BookRepository(db);
  workId = await books.addWork(await books.createAuthor({ name: "Frank Herbert" }), { title: "Dune" });
  artistId = await new MusicRepository(db).createArtist({ name: "Hans Zimmer" });
  await db
    .insertInto("media_relations")
    .values([
      { id: "r1", from_ref: `book-work:${workId}`, to_ref: `artist:${artistId}`, kind: "soundtrack", created_by: null, created_at: "2026-11-01T00:00:00.000Z" },
      // the other side was removed: the link stays dormant and is never offered
      { id: "r2", from_ref: `book-work:${workId}`, to_ref: "movie:99999999-9999-4999-8999-999999999999", kind: "adaptation", created_by: null, created_at: "2026-11-02T00:00:00.000Z" },
    ])
    .execute();
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("SN109 related media for search hits", () => {
  it("names linked items in both directions and leaves removed ones out", async () => {
    const related = await relatedForRefs(ctx.handle.db, [`book-work:${workId}`, `artist:${artistId}`]);
    expect(related.get(`book-work:${workId}`)).toEqual([
      { ref: `artist:${artistId}`, domain: "Artist", title: "Hans Zimmer", route: `/music/artists/${artistId}` },
    ]);
    expect(related.get(`artist:${artistId}`)?.map((item) => item.title)).toEqual(["Dune"]);
  });

  it("ignores references links cannot point at", async () => {
    expect((await relatedForRefs(ctx.handle.db, ["adult-scene:x", "nonsense"])).size).toBe(0);
  });
});

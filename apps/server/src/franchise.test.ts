import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, MusicRepository } from "@mediarr/domain";
import { franchiseFor } from "./services/franchise.js";

let ctx: TestDbContext;
let workA: string;
let workB: string;
let artist: string;
let lonely: string;

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const books = new BookRepository(db);
  const author = await books.createAuthor({ name: "Frank Herbert" });
  workA = await books.addWork(author, { title: "Dune" });
  workB = await books.addWork(author, { title: "Dune Messiah" });
  lonely = await books.addWork(author, { title: "The Dosadi Experiment" });
  artist = await new MusicRepository(db).createArtist({ name: "Hans Zimmer" });
  await db
    .insertInto("media_relations")
    .values([
      { id: "r1", from_ref: `book-work:${workA}`, to_ref: `book-work:${workB}`, kind: "sequel", created_by: null, created_at: "2026-11-01T00:00:00.000Z" },
      // reached only through Dune Messiah: two steps away from Dune
      { id: "r2", from_ref: `book-work:${workB}`, to_ref: `artist:${artist}`, kind: "soundtrack", created_by: null, created_at: "2026-11-02T00:00:00.000Z" },
      { id: "r3", from_ref: `book-work:${workA}`, to_ref: "movie:99999999-9999-4999-8999-999999999999", kind: "adaptation", created_by: null, created_at: "2026-11-03T00:00:00.000Z" },
    ])
    .execute();
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("SN108 franchise across media", () => {
  it("follows links in both directions over several steps and skips removed titles", async () => {
    const franchise = await franchiseFor(ctx.handle.db, `artist:${artist}`, false);
    expect(franchise.items.map((item) => item.title).sort()).toEqual(["Dune", "Dune Messiah", "Hans Zimmer"]);
    expect(franchise.truncated).toBe(false);
    expect(franchise.collections).toEqual([]);
  });

  it("a title without links is a franchise of one; an unknown reference is empty", async () => {
    expect((await franchiseFor(ctx.handle.db, `book-work:${lonely}`, false)).items.map((item) => item.title)).toEqual(["The Dosadi Experiment"]);
    expect((await franchiseFor(ctx.handle.db, "adult-scene:1", false)).items).toEqual([]);
  });
});

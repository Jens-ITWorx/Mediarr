import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, IdentityRepository, MusicRepository } from "@mediarr/domain";
import { likePattern, mergePeople, personProfile, searchPeople } from "./routes/people.js";

let ctx: TestDbContext;
let workId: string;
let editionId: string;

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const books = new BookRepository(db);
  const author = await books.createAuthor({ name: "Frank Herbert" });
  workId = await books.addWork(author, { title: "Dune" });
  editionId = await new IdentityRepository(db).create("audiobook-edition");
  const now = nowIso();
  await db
    .insertInto("audiobook_editions")
    .values({
      identity_id: editionId,
      work_identity_id: workId,
      subtitle: null,
      language: null,
      abridged: null,
      publisher: null,
      publication_date: null,
      isbn: null,
      total_duration_seconds: null,
      expected_part_count: 1,
      quality_profile_id: null,
      monitored: 1,
      manual_locks: "[]",
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto("audiobook_narrators")
    .values({ edition_identity_id: editionId, position: 0, name: "Scott Brick", sort_name: "Brick, Scott" })
    .execute();
  await new MusicRepository(db).createArtist({ name: "Hans Zimmer" });
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("SN047 people search", () => {
  it("finds authors, narrators and artists by part of their name", async () => {
    expect((await searchPeople(ctx.handle.db, "herb")).people).toEqual([{ name: "Frank Herbert", roles: ["author"] }]);
    expect((await searchPeople(ctx.handle.db, "brick")).people).toEqual([{ name: "Scott Brick", roles: ["narrator"] }]);
    expect((await searchPeople(ctx.handle.db, "zimm")).people).toEqual([{ name: "Hans Zimmer", roles: ["artist"] }]);
  });

  it("treats typed wildcards literally", async () => {
    expect(likePattern("50%_x")).toBe("%50\\%\\_x%");
    expect((await searchPeople(ctx.handle.db, "%%")).people).toEqual([]);
  });

  it("merges one name across roles and ranks exact and word-start matches first", () => {
    expect(
      mergePeople(
        [
          { name: "Anna Smith", role: "author" },
          { name: "smith", role: "artist" },
          { name: "Smith", role: "narrator" },
          { name: "Blacksmith", role: "author" },
        ],
        "smith"
      )
    ).toEqual([
      { name: "smith", roles: ["artist", "narrator"] },
      { name: "Anna Smith", roles: ["author"] },
      { name: "Blacksmith", roles: ["author"] },
    ]);
  });
});

describe("SN110 person page", () => {
  it("lists the books and audiobooks a person wrote or narrated", async () => {
    const author = await personProfile(ctx.handle.db, "frank herbert");
    expect(author.books).toEqual([{ id: workId, title: "Dune", year: null }]);
    expect(author.audiobooks).toEqual([{ id: editionId, title: "Dune", role: "author" }]);
    const narrator = await personProfile(ctx.handle.db, "Scott Brick");
    expect(narrator.books).toEqual([]);
    expect(narrator.audiobooks).toEqual([{ id: editionId, title: "Dune", role: "narrator" }]);
    expect((await personProfile(ctx.handle.db, "Hans Zimmer")).artists).toHaveLength(1);
  });
});

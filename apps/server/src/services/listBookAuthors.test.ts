import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, IdentityRepository } from "@mediarr/domain";
import { createListBookAuthorResolver, type ListBookWorkCandidate } from "./listBookAuthors.js";
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});
const item = { externalKey: "book", title: "Dune", year: 1965 };
const hit: ListBookWorkCandidate = {
  olid: "OL123W",
  title: "Dune",
  firstPublishYear: 1965,
  authors: ["Frank Herbert"],
};
describe("exact provider-backed list author resolution", () => {
  it("creates a genuine provider-named author once and stores evidence", async () => {
    const resolve = createListBookAuthorResolver(ctx.handle.db, async () => [
      { ...hit, title: "  Ｄｕｎｅ  " },
    ]);
    const first = await resolve(item);
    expect(first).not.toBeNull();
    expect(await resolve(item)).toBe(first);
    const authors = await ctx.handle.db.selectFrom("authors").selectAll().execute();
    expect(authors).toHaveLength(1);
    expect(authors[0]!.name).toBe("Frank Herbert");
    expect(authors[0]!.monitored).toBe(0);
    expect(
      await ctx.handle.db
        .selectFrom("metadata_fields")
        .selectAll()
        .where("identity_id", "=", first!)
        .execute()
    ).toHaveLength(1);
  });
  it("rejects yearless requests before making any provider call", async () => {
    let calls = 0;
    const resolve = createListBookAuthorResolver(ctx.handle.db, async () => {
      calls++;
      return [hit];
    });
    expect(await resolve({ externalKey: "book", title: "Dune" })).toBeNull();
    expect(calls).toBe(0);
  });
  it("rejects ambiguous, truncated, wrong-year and multi-author evidence", async () => {
    for (const hits of [
      [hit, { ...hit, olid: "OL124W" }],
      Array.from({ length: 25 }, () => hit),
      [{ ...hit, firstPublishYear: 1966 }],
      [{ ...hit, authors: ["Author A", "Author B"] }],
      [{ ...hit, title: "Children of Dune" }],
    ]) {
      expect(await createListBookAuthorResolver(ctx.handle.db, async () => hits)(item)).toBeNull();
    }
    expect(await ctx.handle.db.selectFrom("authors").selectAll().execute()).toHaveLength(0);
  });
  it("refuses an existing provider Work alias whose title/year differs", async () => {
    const repo = new BookRepository(ctx.handle.db);
    const author = await repo.createAuthor({ name: "Frank Herbert" });
    const work = await repo.addWork(author, { title: "Different work", firstPublishedYear: 1965 });
    await new IdentityRepository(ctx.handle.db).setExternalAlias(work, {
      provider: "openlibrary",
      namespace: "work",
      value: hit.olid,
    });
    expect(await createListBookAuthorResolver(ctx.handle.db, async () => [hit])(item)).toBeNull();
  });
});

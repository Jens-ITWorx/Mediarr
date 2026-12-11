import { beforeEach, afterEach, describe, it, expect } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { createListBookAuthorResolver } from "./listBookAuthors.js";

let context: TestDbContext;
beforeEach(async () => {
  context = await createSqliteTestDb();
});
afterEach(async () => {
  await context.cleanup();
});
const item = { externalKey: "dune", title: "Dune", year: 1965 };
const hit = { olid: "OL123W", title: "Dune", firstPublishYear: 1965, authors: ["Frank Herbert"] };

describe("list author identity uses display identity independently of sorting", () => {
  it("never binds provider evidence to a different author's matching sort key", async () => {
    const unrelatedId = await new BookRepository(context.handle.db).createAuthor({
      name: "Unrelated Author",
      sortName: "Frank Herbert",
    });
    const resolved = await createListBookAuthorResolver(context.handle.db, async () => [hit])(item);
    expect(resolved).not.toBeNull();
    expect(resolved).not.toBe(unrelatedId);
    expect(
      await context.handle.db
        .selectFrom("authors")
        .select("name")
        .where("identity_id", "=", resolved!)
        .executeTakeFirstOrThrow()
    ).toEqual({ name: "Frank Herbert" });
  });
  it("reuses an existing author with a reversed family-name sort key", async () => {
    const id = await new BookRepository(context.handle.db).createAuthor({
      name: "Frank Herbert",
      sortName: "Herbert, Frank",
    });
    const resolver = createListBookAuthorResolver(context.handle.db, async () => [hit]);
    expect(await resolver(item)).toBe(id);
    expect(await context.handle.db.selectFrom("authors").selectAll().execute()).toHaveLength(1);
  });
  it("does not choose between duplicate display names with different sort keys", async () => {
    const repo = new BookRepository(context.handle.db);
    await repo.createAuthor({ name: "Frank Herbert", sortName: "Herbert, Frank (first)" });
    await repo.createAuthor({ name: "Frank Herbert", sortName: "Herbert, Frank (second)" });
    expect(
      await createListBookAuthorResolver(context.handle.db, async () => [hit])(item)
    ).toBeNull();
    expect(await context.handle.db.selectFrom("authors").selectAll().execute()).toHaveLength(2);
  });
});

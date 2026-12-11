import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookMonitoringService } from "@mediarr/books";
import type { Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import {
  assertBookIsbnIntentScope,
  BookIsbnIntentAdmissionError,
  captureBookIsbnIntent,
  withBookIsbnIntentAdmission,
  type BookIsbnIntentWitness,
} from "./book-isbn-intent-admission.js";

const ISBN = "9780306406157";

async function snapshot(db: Db) {
  return {
    identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
    authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
    works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
    editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
    targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
    guard: await db.selectFrom("book_isbn_write_guard").selectAll().execute(),
  };
}

describe.each(await testDialects())("Book intent witness scope [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let other: TestDbContext | undefined;
  let db: Db;
  let editionId: string;
  let resourceRef: string;
  let targetId: string;
  let witness: BookIsbnIntentWitness;

  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    const books = new BookRepository(db);
    const authorId = await books.createAuthor({ name: "Synthetic scope author" });
    const workId = await books.addWork(authorId, { title: "Synthetic scope work" });
    editionId = await books.addEdition(workId, { kind: "ebook", isbn: ISBN });
    const targets = await new BookMonitoringService(db).setTargets(workId, [
      { format: "epub", editionId },
    ]);
    targetId = targets[0]!.id;
    resourceRef = `book-edition:${editionId}`;
    const captured = await captureBookIsbnIntent(db, resourceRef, "epub", targetId, true);
    if (!captured) throw new Error("Fixture did not produce a valid Book intent");
    witness = captured;
  });

  afterEach(async () => {
    await other?.cleanup();
    other = undefined;
    await ctx.cleanup();
  });

  it("refuses structurally identical but unissued evidence before its callback", async () => {
    const before = await snapshot(db);
    const forged = { ...witness, intent: { ...witness.intent } };
    const callback = vi.fn(async () => "must not run");
    await expect(withBookIsbnIntentAdmission(db, forged, callback)).rejects.toBeInstanceOf(
      BookIsbnIntentAdmissionError
    );
    expect(callback).not.toHaveBeenCalled();
    expect(await snapshot(db)).toEqual(before);
  });

  it("refuses cross-database issuer reuse even with identical canonical intent", async () => {
    other = await create();
    const second = other.handle.db;
    const original = await snapshot(db);
    await second.insertInto("media_identities").values(original.identities).execute();
    await second.insertInto("authors").values(original.authors).execute();
    await second.insertInto("works").values(original.works).execute();
    await second.insertInto("book_editions").values(original.editions).execute();
    await second.insertInto("book_format_targets").values(original.targets).execute();
    expect(
      await new BookMonitoringService(second).acquisitionIntent(resourceRef, "epub", targetId, true)
    ).toEqual(witness.intent);
    const before = await snapshot(second);
    const callback = vi.fn(async () => "must not run");
    expect(() => assertBookIsbnIntentScope(second, witness, resourceRef, "epub")).toThrow(
      BookIsbnIntentAdmissionError
    );
    await expect(withBookIsbnIntentAdmission(second, witness, callback)).rejects.toBeInstanceOf(
      BookIsbnIntentAdmissionError
    );
    expect(callback).not.toHaveBeenCalled();
    expect(await snapshot(second)).toEqual(before);
    expect(await snapshot(db)).toEqual(original);
  });

  it.each([
    ["resource", "book-work:unrelated", "epub"],
    ["format", null, "pdf"],
  ])("refuses a %s mismatch without changing evidence", async (_label, resource, format) => {
    const before = await snapshot(db);
    expect(() => assertBookIsbnIntentScope(db, witness, resource ?? resourceRef, format)).toThrow(
      BookIsbnIntentAdmissionError
    );
    expect(await snapshot(db)).toEqual(before);
  });

  it.each([
    ["different ISBN", "9780765326355"],
    ["equivalent ISBN-10 spelling", "0306406152"],
  ])("refuses a stale raw snapshot after %s at the same scope", async (_label, isbn) => {
    await db.updateTable("book_editions").set({ isbn }).where("id", "=", editionId).execute();
    expect(() => assertBookIsbnIntentScope(db, witness, resourceRef, "epub")).not.toThrow();
    const before = await snapshot(db);
    const callback = vi.fn(async () => "must not run");
    await expect(withBookIsbnIntentAdmission(db, witness, callback)).rejects.toBeInstanceOf(
      BookIsbnIntentAdmissionError
    );
    expect(callback).not.toHaveBeenCalled();
    expect(await snapshot(db)).toEqual(before);
  });

  it("commits a valid callback and returns its exact result without changing the captured intent", async () => {
    const result = { authorId: "", marker: "committed" };
    const callback = vi.fn(async (trx: Db) => {
      expect(trx.isTransaction).toBe(true);
      expect(trx).not.toBe(db);
      expect(await trx.selectFrom("book_isbn_write_guard").select("id").execute()).toEqual([
        { id: 1 },
      ]);
      result.authorId = await new BookRepository(trx).createAuthor({
        name: "Committed callback author",
      });
      return result;
    });
    expect(await withBookIsbnIntentAdmission(db, witness, callback)).toBe(result);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(
      await db
        .selectFrom("authors")
        .select("name")
        .where("identity_id", "=", result.authorId)
        .executeTakeFirstOrThrow()
    ).toEqual({ name: "Committed callback author" });
    expect(
      await new BookMonitoringService(db).acquisitionIntent(resourceRef, "epub", targetId, true)
    ).toEqual(witness.intent);
  });

  it("rolls back all provisional callback SQL and propagates its original exception", async () => {
    const before = await snapshot(db);
    const failure = new Error("synthetic callback failure");
    const callback = vi.fn(async (trx: Db) => {
      await new BookRepository(trx).createAuthor({ name: "Rolled back callback author" });
      throw failure;
    });
    await expect(withBookIsbnIntentAdmission(db, witness, callback)).rejects.toBe(failure);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(await snapshot(db)).toEqual(before);
  });
});

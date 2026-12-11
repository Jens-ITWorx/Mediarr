import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { createSqliteDb, sql, type Db, type DbHandle } from "@mediarr/database";
import { BookRepository } from "@mediarr/domain";
import { AudiobookRepository } from "./repository.js";

describe.each(await testDialects())("material Edition ISBN writers [$name]", ({ create, name }) => {
  let ctx: TestDbContext;
  let books: BookRepository;
  let audio: AudiobookRepository;
  let workId: string;
  let second: DbHandle | undefined;

  beforeEach(async () => {
    ctx = await create();
    books = new BookRepository(ctx.handle.db);
    audio = new AudiobookRepository(ctx.handle.db);
    const authorId = await books.createAuthor({ name: "ISBN writer fixture author" });
    workId = await books.addWork(authorId, { title: "ISBN writer fixture Work" });
  });
  afterEach(async () => {
    await second?.destroy();
    second = undefined;
    await ctx?.cleanup();
  });

  const firstIsbn = "0-306-40615-2";
  const equivalentIsbn = "9780306406157";
  const otherIsbn = "9780765326355";
  async function snapshot() {
    const db = ctx.handle.db;
    return {
      identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
      authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
      works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
      books: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
      audio: await db.selectFrom("audiobook_editions").selectAll().orderBy("identity_id").execute(),
      aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
      conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
      narrators: await db
        .selectFrom("audiobook_narrators")
        .selectAll()
        .orderBy("edition_identity_id")
        .orderBy("position")
        .execute(),
      assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
    };
  }
  const add = (kind: "book" | "audio", isbn?: string) =>
    kind === "book"
      ? books.addEdition(workId, { kind: "ebook", ...(isbn === undefined ? {} : { isbn }) })
      : audio.createEdition({
          workIdentityId: workId,
          narrators: ["Fixture narrator"],
          ...(isbn === undefined ? {} : { isbn }),
        });

  it.each([
    ["book", "book"],
    ["audio", "audio"],
    ["book", "audio"],
    ["audio", "book"],
  ] as const)("admits only one competing material %s / %s writer", async (a, b) => {
    let other = ctx.handle.db;
    if (name === "sqlite") {
      const files = await sql<{ name: string; file: string }>`pragma database_list`.execute(other);
      second = createSqliteDb(files.rows.find((row) => row.name === "main")!.file);
      other = second.db;
    }
    const create = (db: Db, kind: "book" | "audio", isbn: string) =>
      kind === "book"
        ? new BookRepository(db).addEdition(workId, { kind: "ebook", isbn })
        : new AudiobookRepository(db).createEdition({ workIdentityId: workId, isbn });
    const result = await Promise.allSettled([
      create(ctx.handle.db, a, firstIsbn),
      create(other, b, equivalentIsbn),
    ]);
    expect(result.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    const stored = await snapshot();
    expect(stored.books.length + stored.audio.length).toBe(1);
    expect(stored.identities.filter((entry) => entry.kind === "audiobook-edition")).toHaveLength(
      stored.audio.length
    );
    const before = await snapshot();
    await expect(create(other, b, equivalentIsbn)).rejects.toThrow(/ISBN/i);
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ["book", "book"],
    ["book", "audio"],
    ["audio", "book"],
    ["audio", "audio"],
  ] as const)(
    "refuses equivalent %s to %s canonical assertions without partial metadata",
    async (first, second) => {
      await add(first, firstIsbn);
      const before = await snapshot();
      await expect(add(second, equivalentIsbn)).rejects.toThrow(/ISBN/i);
      expect(await snapshot()).toEqual(before);
      expect((first === "book" ? before.books[0] : before.audio[0])?.isbn).toBe(firstIsbn);
    }
  );

  it.each(["book", "audio"] as const)(
    "rejects an invalid new %s assertion without silently clearing it",
    async (kind) => {
      const before = await snapshot();
      await expect(add(kind, "9780306406158")).rejects.toThrow(/ISBN/i);
      expect(await snapshot()).toEqual(before);
    }
  );

  it("retains legitimate sibling Editions with different or absent canonical ISBNs", async () => {
    const ebook = await add("book", firstIsbn);
    const audiobook = await add("audio", otherIsbn);
    const unnumberedBook = await add("book");
    const unnumberedAudio = await add("audio");
    expect(new Set([ebook, audiobook, unnumberedBook, unnumberedAudio]).size).toBe(4);
    const rows = await snapshot();
    expect(rows.books).toHaveLength(2);
    expect(rows.audio).toHaveLength(2);
    expect(rows.books.find((row) => row.id === ebook)?.isbn).toBe(firstIsbn);
    expect(rows.audio.find((row) => row.identity_id === audiobook)?.isbn).toBe(otherIsbn);
    expect(rows.assets).toEqual([]);
    expect(rows.jobs).toEqual([]);
  });

  it("rolls back provisional parent identities when cross-domain collision refuses the outer transaction", async () => {
    await add("book", firstIsbn);
    const before = await snapshot();
    await expect(
      ctx.handle.db.transaction().execute(async (trx) => {
        const repository = new AudiobookRepository(trx);
        const author = await repository.findOrCreateAuthor({
          name: "Provisional different author",
        });
        const work = await repository.findOrCreateWork(author, {
          title: "Provisional different Work",
        });
        await repository.createEdition({
          workIdentityId: work,
          isbn: equivalentIsbn,
          narrators: ["Provisional narrator"],
        });
      })
    ).rejects.toThrow(/ISBN/i);
    expect(await snapshot()).toEqual(before);
  });
});

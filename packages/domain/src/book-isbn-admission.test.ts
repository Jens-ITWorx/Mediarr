import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteDb, nowIso, sql, type Db, type DbHandle } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "./books.js";
import { IdentityRepository } from "./identity.js";
import {
  checkBookIsbnAvailability,
  withBookIsbnAdmission,
  BookIsbnAdmissionError,
  type BookIsbnOwner,
} from "./book-isbn-admission.js";

const ISBN = "9780441013593",
  TEN = "0441013597",
  OTHER = "9780593099322";
const owner = (kind: BookIsbnOwner["kind"] = "book-edition", id: string = randomUUID()): BookIsbnOwner => ({
  kind,
  id,
});

async function insert(db: Db, target: BookIsbnOwner, workId: string, isbn: string | null) {
  if (target.kind === "book-edition") {
    await db
      .insertInto("book_editions")
      .values({ id: target.id, work_identity_id: workId, kind: "ebook", isbn, monitored: 0 })
      .execute();
  } else {
    const now = nowIso();
    await db
      .insertInto("media_identities")
      .values({ id: target.id, kind: "audiobook-edition", created_at: now, updated_at: now })
      .execute();
    await db
      .insertInto("audiobook_editions")
      .values({
        identity_id: target.id,
        work_identity_id: workId,
        isbn,
        monitored: 0,
        manual_locks: "[]",
        created_at: now,
        updated_at: now,
      })
      .execute();
  }
}
async function change(db: Db, target: BookIsbnOwner, isbn: string | null) {
  if (target.kind === "book-edition")
    await db.updateTable("book_editions").set({ isbn }).where("id", "=", target.id).execute();
  else
    await db
      .updateTable("audiobook_editions")
      .set({ isbn })
      .where("identity_id", "=", target.id)
      .execute();
}
async function snapshot(db: Db) {
  return {
    books: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
    audio: await db.selectFrom("audiobook_editions").selectAll().orderBy("identity_id").execute(),
    identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
    aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
    conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
  };
}

describe.each(await testDialects())("Book ISBN admission [$name]", ({ name, create }) => {
  let ctx: TestDbContext, db: Db, workId: string;
  let second: DbHandle | undefined;
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    const repo = new BookRepository(db);
    workId = await repo.addWork(await repo.createAuthor({ name: "Synthetic author" }), {
      title: "Synthetic work",
    });
    if (name === "sqlite") {
      const files = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
      second = createSqliteDb(files.rows.find((row) => row.name === "main")!.file);
      await sql`pragma busy_timeout = 0`.execute(second.db);
    }
  });
  afterEach(async () => {
    await second?.destroy();
    second = undefined;
    await ctx.cleanup();
  });
  const add = (database: Db, target: BookIsbnOwner, isbn: string | null) =>
    database.transaction().execute((trx) =>
      withBookIsbnAdmission(
        trx,
        { operation: "create", owner: target, isbn },
        async (same, key) => {
          expect(same).toBe(trx);
          expect(key).toBe(isbn === null ? null : ISBN);
          await insert(same, target, workId, isbn);
          return target.id;
        }
      )
    );

  it("requires the caller transaction and fails before its callback", async () => {
    const callback = vi.fn();
    await expect(
      withBookIsbnAdmission(db, { operation: "create", owner: owner(), isbn: ISBN }, callback)
    ).rejects.toThrow(/transaction/i);
    expect(callback).not.toHaveBeenCalled();
  });
  it("checks availability without inserting a claim, requiring an owner row or changing evidence", async () => {
    const before = await snapshot(db);
    expect(await db.transaction().execute((trx) => checkBookIsbnAvailability(trx, TEN))).toBe(ISBN);
    expect(
      await db.transaction().execute((trx) => checkBookIsbnAvailability(trx, null))
    ).toBeNull();
    expect(await snapshot(db)).toEqual(before);
    await add(db, owner(), ISBN);
    const occupied = await snapshot(db);
    await expect(
      db.transaction().execute((trx) => checkBookIsbnAvailability(trx, TEN))
    ).rejects.toBeInstanceOf(BookIsbnAdmissionError);
    expect(await snapshot(db)).toEqual(occupied);
    await expect(checkBookIsbnAvailability(db, ISBN)).rejects.toThrow(/transaction/i);
  });
  it("admits different and absent sibling ISBNs without changing provider alias evidence", async () => {
    const target = owner();
    await new IdentityRepository(db).setExternalAlias(workId, {
      provider: "synthetic",
      namespace: "isbn",
      value: ISBN,
    });
    const aliases = await db.selectFrom("external_aliases").selectAll().execute();
    await add(db, target, TEN);
    await add(db, owner("audiobook-edition"), null);
    const sibling = owner();
    await db
      .transaction()
      .execute((trx) =>
        withBookIsbnAdmission(trx, { operation: "create", owner: sibling, isbn: OTHER }, (same) =>
          insert(same, sibling, workId, OTHER)
        )
      );
    expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliases);
  });
  it.each(["book-edition", "audiobook-edition"] as const)(
    "rejects equivalent %s holders including the same UUID in the other table",
    async (kind) => {
      const first = owner(kind),
        target = owner(kind === "book-edition" ? "audiobook-edition" : "book-edition", first.id);
      await insert(db, first, workId, TEN);
      const before = await snapshot(db);
      await expect(add(db, target, ISBN)).rejects.toBeInstanceOf(BookIsbnAdmissionError);
      expect(await snapshot(db)).toEqual(before);
    }
  );
  it("allows current same-owner replay but refuses stale raw expectations and create-over-existing", async () => {
    const target = owner();
    await insert(db, target, workId, TEN);
    await db
      .transaction()
      .execute((trx) =>
        withBookIsbnAdmission(
          trx,
          { operation: "update", owner: target, expectedIsbn: TEN, isbn: TEN },
          async () => "same"
        )
      );
    const callback = vi.fn();
    await expect(
      db
        .transaction()
        .execute((trx) =>
          withBookIsbnAdmission(
            trx,
            { operation: "update", owner: target, expectedIsbn: ISBN, isbn: TEN },
            callback
          )
        )
    ).rejects.toBeInstanceOf(BookIsbnAdmissionError);
    await expect(add(db, target, TEN)).rejects.toBeInstanceOf(BookIsbnAdmissionError);
    expect(callback).not.toHaveBeenCalled();
  });
  it.each(["invalid", "duplicate", "wrong-kind"])(
    "requires review of %s selected legacy state without rewriting it",
    async (kind) => {
      const target = owner();
      await insert(db, target, workId, kind === "invalid" ? "legacy-invalid" : ISBN);
      if (kind === "duplicate") await insert(db, owner("audiobook-edition"), workId, TEN);
      if (kind === "wrong-kind")
        await db
          .updateTable("book_editions")
          .set({ kind: "wrong" as "ebook" })
          .where("id", "=", target.id)
          .execute();
      const before = await snapshot(db),
        callback = vi.fn();
      await expect(
        db
          .transaction()
          .execute((trx) =>
            withBookIsbnAdmission(
              trx,
              {
                operation: "update",
                owner: target,
                expectedIsbn: kind === "invalid" ? "legacy-invalid" : ISBN,
                isbn: null,
              },
              callback
            )
          )
      ).rejects.toBeInstanceOf(BookIsbnAdmissionError);
      expect(callback).not.toHaveBeenCalled();
      expect(await snapshot(db)).toEqual(before);
    }
  );
  it("does not block an unrelated valid ISBN because of small invalid legacy values", async () => {
    await insert(db, owner(), workId, "legacy-invalid");
    await add(db, owner(), ISBN);
  });
  it.each(["", "not-an-isbn", "9780441013594", "9780441013593\n"])(
    "refuses stated invalid input %s without a callback",
    async (isbn) => {
      const callback = vi.fn();
      await expect(
        db
          .transaction()
          .execute((trx) =>
            withBookIsbnAdmission(trx, { operation: "create", owner: owner(), isbn }, callback)
          )
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(callback).not.toHaveBeenCalled();
    }
  );
  it("rolls back provisional identities, aliases and ISBN writes when the callback fails", async () => {
    const before = await snapshot(db),
      target = owner("audiobook-edition");
    await expect(
      db.transaction().execute((trx) =>
        withBookIsbnAdmission(
          trx,
          { operation: "create", owner: target, isbn: ISBN },
          async (same) => {
            await insert(same, target, workId, ISBN);
            await new IdentityRepository(same).setExternalAlias(target.id, {
              provider: "manual",
              namespace: "isbn",
              value: ISBN,
            });
            throw new Error("synthetic rollback");
          }
        )
      )
    ).rejects.toThrow("synthetic rollback");
    expect(await snapshot(db)).toEqual(before);
  });
  it.each(["missing", "different-isbn", "duplicate", "reparent"])(
    "afterchecks %s callback output and rolls back",
    async (drift) => {
      const target = owner();
      const before = await snapshot(db);
      await expect(
        db.transaction().execute((trx) =>
          withBookIsbnAdmission(
            trx,
            { operation: "create", owner: target, isbn: ISBN },
            async (same) => {
              if (drift !== "missing")
                await insert(same, target, workId, drift === "different-isbn" ? OTHER : ISBN);
              if (drift === "duplicate") await insert(same, owner(), workId, TEN);
              if (drift === "reparent")
                await same
                  .updateTable("media_identities")
                  .set({ kind: "movie" })
                  .where("id", "=", workId)
                  .execute();
            }
          )
        )
      ).rejects.toBeInstanceOf(BookIsbnAdmissionError);
      expect(await snapshot(db)).toEqual(before);
    }
  );
  it("checks the entire paged library instead of accepting a key after a truncated prefix", async () => {
    for (let i = 0; i < 260; i++)
      await insert(
        db,
        owner("book-edition", `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`),
        workId,
        null
      );
    await insert(db, owner("book-edition", "ffffffff-ffff-4fff-8fff-ffffffffffff"), workId, TEN);
    await expect(add(db, owner(), ISBN)).rejects.toBeInstanceOf(BookIsbnAdmissionError);
  });
  it("fails closed on oversized legacy witnesses rather than silently truncating them", async () => {
    await insert(db, owner(), workId, " ".repeat(2048) + ISBN);
    await expect(add(db, owner(), ISBN)).rejects.toBeInstanceOf(BookIsbnAdmissionError);
  });
  it.each([
    ["book-edition", "book-edition"],
    ["audiobook-edition", "audiobook-edition"],
    ["book-edition", "audiobook-edition"],
  ] as const)("serializes independent %s / %s writers", async (a, b) => {
    const other = second?.db ?? db;
    const results = await Promise.allSettled([add(db, owner(a), ISBN), add(other, owner(b), TEN)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    await expect(add(other, owner(b), TEN)).rejects.toBeInstanceOf(BookIsbnAdmissionError);
    const stored = await snapshot(db);
    expect(stored.books.length + stored.audio.length).toBe(1);
  });
  it("rejects a stale snapshot after a different connection commits a holder", async () => {
    const other = second?.db ?? db;
    const transaction =
      name === "postgres"
        ? db.transaction().setIsolationLevel("repeatable read")
        : db.transaction();
    let entered = false;
    await expect(
      transaction.execute(async (trx) => {
        await trx.selectFrom("book_editions").select("id").execute();
        await add(other, owner(), ISBN);
        return withBookIsbnAdmission(
          trx,
          { operation: "create", owner: owner(), isbn: TEN },
          async () => {
            entered = true;
          }
        );
      })
    ).rejects.toThrow();
    expect(entered).toBe(false);
    expect((await snapshot(db)).books).toHaveLength(1);
  });
  it("serializes correction versus creation and releases cleared ISBNs", async () => {
    const target = owner();
    await insert(db, target, workId, null);
    const other = second?.db ?? db;
    const results = await Promise.allSettled([
      db
        .transaction()
        .execute((trx) =>
          withBookIsbnAdmission(
            trx,
            { operation: "update", owner: target, expectedIsbn: null, isbn: ISBN },
            (same) => change(same, target, ISBN)
          )
        ),
      add(other, owner("audiobook-edition"), TEN),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rows = await snapshot(db);
    const held =
      rows.books[0]!.isbn === ISBN
        ? target
        : { kind: "audiobook-edition" as const, id: rows.audio[0]!.identity_id };
    const raw = held.kind === "book-edition" ? ISBN : TEN;
    await db
      .transaction()
      .execute((trx) =>
        withBookIsbnAdmission(
          trx,
          { operation: "update", owner: held, expectedIsbn: raw, isbn: null },
          (same) => change(same, held, null)
        )
      );
    await add(other, owner(), ISBN);
  });
  it("serializes a clear racing creation without allowing overlapping canonical holders", async () => {
    const existing = owner(),
      created = owner("audiobook-edition");
    await insert(db, existing, workId, ISBN);
    const other = second?.db ?? db;
    const results = await Promise.allSettled([
      db
        .transaction()
        .execute((trx) =>
          withBookIsbnAdmission(
            trx,
            { operation: "update", owner: existing, expectedIsbn: ISBN, isbn: null },
            (same) => change(same, existing, null)
          )
        ),
      add(other, created, TEN),
    ]);
    expect(results[0]!.status).toBe("fulfilled");
    if (results[1]!.status === "rejected") await add(other, created, TEN);
    const stored = await snapshot(db);
    expect(stored.books[0]!.isbn).toBeNull();
    expect(stored.audio).toHaveLength(1);
    expect(stored.audio[0]!.isbn).toBe(TEN);
  });
  it("supports nested participating writers in the same transaction without changing the callback identity", async () => {
    const target = owner();
    await db.transaction().execute((trx) =>
      withBookIsbnAdmission(trx, { operation: "create", owner: target, isbn: ISBN }, (same) =>
        withBookIsbnAdmission(same, { operation: "create", owner: target, isbn: TEN }, (nested) => {
          expect(nested).toBe(trx);
          return insert(nested, target, workId, TEN);
        })
      )
    );
    expect((await snapshot(db)).books[0]!.isbn).toBe(TEN);
  });
  it("does not allow an update callback to reparent the selected Edition to another valid Work", async () => {
    const target = owner();
    await insert(db, target, workId, ISBN);
    const newWork = await new BookRepository(db).addWork(
      (
        await db
          .selectFrom("works")
          .select("author_identity_id")
          .where("identity_id", "=", workId)
          .executeTakeFirstOrThrow()
      ).author_identity_id,
      { title: "Other valid Work" }
    );
    const before = await snapshot(db);
    await expect(
      db.transaction().execute((trx) =>
        withBookIsbnAdmission(
          trx,
          { operation: "update", owner: target, expectedIsbn: ISBN, isbn: ISBN },
          async (same) => {
            await same
              .updateTable("book_editions")
              .set({ work_identity_id: newWork })
              .where("id", "=", target.id)
              .execute();
          }
        )
      )
    ).rejects.toBeInstanceOf(BookIsbnAdmissionError);
    expect(await snapshot(db)).toEqual(before);
  });
});

describe.skipIf(!!process.env["TEST_POSTGRES_URL"])("PostgreSQL availability", () => {
  it.skip("PostgreSQL concurrency and stale-snapshot cases require TEST_POSTGRES_URL", () => {});
});

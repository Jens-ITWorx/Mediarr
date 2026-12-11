import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Kysely } from "kysely";
import { nowIso } from "./index.js";
import { testDialects } from "./testing.js";
import { up, down } from "./migrations/0099_book_isbn_write_guard.js";

describe.each(await testDialects())("ISBN guard migration [$name]", ({ create }) => {
  it("seeds only the guard without rewriting malformed, equivalent or duplicate ISBNs", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db,
        migration = db as unknown as Kysely<unknown>;
      const author = randomUUID(),
        work = randomUUID(),
        now = nowIso();
      await db
        .insertInto("media_identities")
        .values([
          { id: author, kind: "author", created_at: now, updated_at: now },
          { id: work, kind: "work", created_at: now, updated_at: now },
        ])
        .execute();
      await db
        .insertInto("authors")
        .values({
          identity_id: author,
          name: "Legacy",
          sort_name: "legacy",
          monitored: 0,
          added_at: now,
        })
        .execute();
      await db
        .insertInto("works")
        .values({ identity_id: work, author_identity_id: author, title: "Legacy", monitored: 0 })
        .execute();
      for (const isbn of [null, "invalid legacy", "0441013597", "9780441013593"]) {
        await db
          .insertInto("book_editions")
          .values({ id: randomUUID(), work_identity_id: work, kind: "ebook", isbn, monitored: 0 })
          .execute();
      }
      const audioId = randomUUID();
      await db
        .insertInto("media_identities")
        .values({ id: audioId, kind: "audiobook-edition", created_at: now, updated_at: now })
        .execute();
      await db
        .insertInto("audiobook_editions")
        .values({
          identity_id: audioId,
          work_identity_id: work,
          isbn: "0-441-01359-7",
          monitored: 0,
          manual_locks: "[]",
          created_at: now,
          updated_at: now,
        })
        .execute();
      await db
        .insertInto("external_aliases")
        .values({
          id: randomUUID(),
          identity_id: work,
          provider: "legacy",
          namespace: "isbn",
          value: "provider-only-evidence",
          confidence: 1,
          verified_at: null,
          created_at: now,
        })
        .execute();
      const before = await db.selectFrom("book_editions").selectAll().orderBy("id").execute();
      const audioBefore = await db.selectFrom("audiobook_editions").selectAll().execute();
      const aliasesBefore = await db.selectFrom("external_aliases").selectAll().execute();
      const identitiesBefore = await db
        .selectFrom("media_identities")
        .selectAll()
        .orderBy("id")
        .execute();
      await down(migration);
      await up(migration);
      expect(await db.selectFrom("book_editions").selectAll().orderBy("id").execute()).toEqual(
        before
      );
      expect(await db.selectFrom("audiobook_editions").selectAll().execute()).toEqual(audioBefore);
      expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliasesBefore);
      expect(await db.selectFrom("media_identities").selectAll().orderBy("id").execute()).toEqual(
        identitiesBefore
      );
      expect(await db.selectFrom("book_isbn_write_guard").selectAll().execute()).toEqual([
        { id: 1 },
      ]);
      await expect(
        db.insertInto("book_isbn_write_guard").values({ id: 2 }).execute()
      ).rejects.toThrow();
      expect(await db.selectFrom("book_editions").selectAll().orderBy("id").execute()).toEqual(
        before
      );
    } finally {
      await ctx.cleanup();
    }
  });
});

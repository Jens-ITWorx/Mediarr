import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "./index.js";
import { down, up } from "./migrations/0080_book_edition_metadata_fields.js";
import { testDialects } from "./testing.js";

async function seed(db: Db) {
  const author = randomUUID(),
    work = randomUUID(),
    edition = randomUUID(),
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
      name: "Synthetic Author",
      sort_name: "synthetic author",
      monitored: 0,
      added_at: now,
    })
    .execute();
  await db
    .insertInto("works")
    .values({
      identity_id: work,
      author_identity_id: author,
      title: "Synthetic Work",
      monitored: 0,
    })
    .execute();
  await db
    .insertInto("book_editions")
    .values({
      id: edition,
      work_identity_id: work,
      kind: "ebook",
      edition_name: "Existing Edition",
      isbn: "synthetic-isbn",
      language: "nl",
      narrator: null,
      monitored: 0,
    })
    .execute();
  return { author, work, edition, now };
}

describe.each(await testDialects())("Edition metadata migration [$name]", ({ create }) => {
  it("preserves existing Editions without guessing provenance and supports scoped rollback", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const migration = db as unknown as Kysely<unknown>;
      await down(migration);
      await seed(db);
      const editions = await db.selectFrom("book_editions").selectAll().execute();
      const identities = await db
        .selectFrom("media_identities")
        .selectAll()
        .orderBy("id")
        .execute();
      await up(migration);
      expect(await db.selectFrom("book_editions").selectAll().execute()).toEqual(editions);
      expect(await db.selectFrom("book_edition_metadata_fields").selectAll().execute()).toEqual([]);
      await down(migration);
      expect(await db.selectFrom("book_editions").selectAll().execute()).toEqual(editions);
      expect(await db.selectFrom("media_identities").selectAll().orderBy("id").execute()).toEqual(
        identities
      );
    } finally {
      await cleanup();
    }
  });

  it("binds authority to an Edition with a unique field and cascades only its own evidence", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const { edition, now } = await seed(db);
      const evidence = {
        edition_id: edition,
        field: "editionName",
        value_json: JSON.stringify("Existing Edition"),
        source_provider: "manual",
        locked: 1,
        locked_at: now,
        updated_at: now,
      };
      await expect(
        db
          .insertInto("book_edition_metadata_fields")
          .values({ ...evidence, edition_id: randomUUID() })
          .execute()
      ).rejects.toThrow();
      await db.insertInto("book_edition_metadata_fields").values(evidence).execute();
      await expect(
        db.insertInto("book_edition_metadata_fields").values(evidence).execute()
      ).rejects.toThrow();
      const identities = await db
        .selectFrom("media_identities")
        .selectAll()
        .orderBy("id")
        .execute();
      await db.deleteFrom("book_editions").where("id", "=", edition).execute();
      expect(await db.selectFrom("book_edition_metadata_fields").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("media_identities").selectAll().orderBy("id").execute()).toEqual(
        identities
      );
    } finally {
      await cleanup();
    }
  });
});

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "./books.js";
import { getAuthorMetadata, saveAuthorMetadata } from "./author-metadata.js";
import {
  getLibraryMetadata,
  saveLibraryMetadata,
  unlockLibraryMetadata,
} from "./library-metadata.js";
import { MetadataRepository } from "./metadata.js";

type Domain = "book" | "audiobook";
type Field = "name" | "title" | "year";
const domains = ["book", "audiobook"] as const;
const fields = ["name", "title", "year"] as const;
let ctx: TestDbContext, db: Db, books: BookRepository;
let author: string, work: string;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  books = new BookRepository(db);
  author = await books.createAuthor({ name: "Original Author" });
  work = await books.addWork(author, { title: "Original Work", firstPublishedYear: 1980 });
});
afterEach(async () => {
  await ctx.cleanup();
});

// SQL-only lifecycle fixtures: no claimed physical placement, valid receipt or recovery authority.
async function intent(
  domain: Domain,
  targetWork = work,
  status: "pending" | "completed" = "pending"
) {
  const plan = randomUUID(),
    now = nowIso();
  await db
    .insertInto("import_plans")
    .values({
      id: plan,
      status: "completed",
      plan: "{}",
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
      completed_at: now,
      error: null,
      op_count: 0,
    })
    .execute();
  if (domain === "book") {
    const edition = await books.addEdition(targetWork, { kind: "ebook" });
    await db
      .insertInto("book_import_fulfillments")
      .values({
        plan_id: plan,
        edition_id: edition,
        format: "epub",
        payload: "{}",
        materialized_root: null,
        status,
        file_asset_id: null,
        created_at: now,
        completed_at: status === "completed" ? now : null,
      })
      .execute();
  } else {
    const edition = randomUUID();
    await db
      .insertInto("media_identities")
      .values({
        id: edition,
        kind: "audiobook-edition",
        created_at: now,
        updated_at: now,
      })
      .execute();
    await db
      .insertInto("audiobook_editions")
      .values({
        identity_id: edition,
        work_identity_id: targetWork,
        monitored: 1,
        manual_locks: "[]",
        created_at: now,
        updated_at: now,
      })
      .execute();
    await db
      .insertInto("audiobook_import_fulfillments")
      .values({
        plan_id: plan,
        edition_identity_id: edition,
        payload: "{}",
        status,
        representation_id: null,
        created_at: now,
        completed_at: status === "completed" ? now : null,
      })
      .execute();
  }
  return plan;
}

const state = async () => ({
  authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
  works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
  fields: await db
    .selectFrom("metadata_fields")
    .selectAll()
    .orderBy("identity_id")
    .orderBy("field")
    .execute(),
  candidates: await db.selectFrom("metadata_field_candidates").selectAll().orderBy("id").execute(),
  books: await db.selectFrom("book_import_fulfillments").selectAll().orderBy("plan_id").execute(),
  audio: await db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .orderBy("plan_id")
    .execute(),
});
async function change(field: Field) {
  if (field === "name")
    return saveAuthorMetadata(db, author, (await getAuthorMetadata(db, author)).revision, {
      name: "Changed Author",
      sortName: "changed",
    });
  return saveLibraryMetadata(
    db,
    "book",
    work,
    (await getLibraryMetadata(db, "book", work)).revision,
    field === "title" ? { title: "Changed Work" } : { year: null }
  );
}

describe.each(domains)("canonical pending exclusion [%s]", (domain) => {
  it.each(fields)(
    "refuses effective %s changes before canonical or evidence writes",
    async (field) => {
      await intent(domain);
      const before = await state();
      await expect(change(field)).rejects.toMatchObject({ statusCode: 409 });
      expect(await state()).toEqual(before);
    }
  );

  it("covers the shared Author when a different Work has the pending intent", async () => {
    const sibling = await books.addWork(author, { title: "Sibling Work" });
    await intent(domain, sibling);
    const before = await state();
    await expect(change("name")).rejects.toMatchObject({ statusCode: 409 });
    expect(await state()).toEqual(before);
    await expect(change("title")).resolves.toMatchObject({ title: "Changed Work" });
  });

  it.each(fields)(
    "rolls back a pending intent introduced by the final %s projection",
    async (field) => {
      const plan = await intent(domain, work, "completed");
      const table = field === "name" ? "authors" : "works";
      const column =
        field === "name" ? "name" : field === "title" ? "title" : "first_published_year";
      const intentTable =
        domain === "book" ? "book_import_fulfillments" : "audiobook_import_fulfillments";
      await sql`create trigger late_pending after update of ${sql.id(column)} on ${sql.id(table)}
      when NEW.${sql.id(column)} is not OLD.${sql.id(column)}
      begin update ${sql.id(intentTable)} set status = 'pending', completed_at = null
      where plan_id = ${sql.lit(plan)}; end`.execute(db);
      const before = await state();
      await expect(change(field)).rejects.toMatchObject({ statusCode: 409 });
      expect(await state()).toEqual(before);
    }
  );

  it("allows normalized canonical no-ops while pending", async () => {
    await intent(domain);
    await expect(
      saveAuthorMetadata(db, author, (await getAuthorMetadata(db, author)).revision, {
        name: "  Original Author  ",
      })
    ).resolves.toMatchObject({ name: "Original Author" });
    await expect(
      saveLibraryMetadata(db, "book", work, (await getLibraryMetadata(db, "book", work)).revision, {
        title: "  Original Work  ",
        year: 1980,
      })
    ).resolves.toMatchObject({ title: "Original Work", year: 1980 });
  });

  it("allows sortName changes only when the pending binding does not depend on them", async () => {
    await intent(domain);
    const before = await state();
    const edit = saveAuthorMetadata(db, author, (await getAuthorMetadata(db, author)).revision, {
      sortName: "Only sort",
    });
    if (domain === "book") await expect(edit).resolves.toMatchObject({ sortName: "Only sort" });
    else {
      await expect(edit).rejects.toMatchObject({ statusCode: 409 });
      expect(await state()).toEqual(before);
    }
  });

  it.each(fields)("allows %s changes with completed intents", async (field) => {
    await intent(domain, work, "completed");
    await expect(change(field)).resolves.toBeDefined();
  });

  it("does not block an unrelated Author or Work", async () => {
    const other = await books.addWork(await books.createAuthor({ name: "Other Author" }), {
      title: "Other Work",
    });
    await intent(domain, other);
    for (const field of fields) await expect(change(field)).resolves.toBeDefined();
  });

  it("keeps nonprojecting generic evidence and unlock available", async () => {
    await intent(domain);
    const metadata = new MetadataRepository(db);
    await metadata.setField(author, "name", "Provider Author", { provider: "fixture-provider" });
    await metadata.setField(work, "title", "Provider Title", { provider: "fixture-provider" });
    await metadata.setField(work, "title", "Manual evidence", { provider: "manual" });
    await metadata.unlockField(author, "name");
    await unlockLibraryMetadata(
      db,
      "book",
      work,
      (await getLibraryMetadata(db, "book", work)).revision,
      "title"
    );
    expect(await getAuthorMetadata(db, author)).toMatchObject({ name: "Original Author" });
    expect(await getLibraryMetadata(db, "book", work)).toMatchObject({
      title: "Original Work",
      year: 1980,
    });
  });

  it("returns only bounded presence evidence without hydrating oversized retained payloads", async () => {
    const plan = await intent(domain);
    const table = domain === "book" ? "book_import_fulfillments" : "audiobook_import_fulfillments";
    await db
      .updateTable(table)
      .set({ payload: JSON.stringify({ corruptLegacy: "x".repeat(300_000) }) })
      .where("plan_id", "=", plan)
      .execute();
    const presence: unknown[] = [];
    db = db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        for (const row of result.rows) {
          expect(Object.hasOwn(row, "payload")).toBe(false);
          expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(16_384);
          if (Object.hasOwn(row, "present")) presence.push(row);
        }
        return result;
      },
    });
    await expect(change("name")).rejects.toMatchObject({ statusCode: 409 });
    await expect(change("title")).rejects.toMatchObject({ statusCode: 409 });
    expect(presence).toEqual([{ present: 1 }, { present: 1 }]);
  });
});

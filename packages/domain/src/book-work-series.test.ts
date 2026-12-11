import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lockBookIsbnWrite, nowIso, sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "./books.js";
import {
  BOOK_WORK_SERIES_FIELD,
  getBookWorkSeriesMetadata,
  saveBookWorkSeriesMetadata,
} from "./book-work-series.js";

describe.each(await testDialects())("Book Work series metadata [$name]", ({ create, name }) => {
  let ctx: TestDbContext, db: Db, books: BookRepository;
  let workId: string, authorId: string, editionId: string;
  const authorize = async (trx: Db) => {
    expect(trx.isTransaction).toBe(true);
  };
  const pair = { seriesName: "  Exact Series  ", seriesPosition: 0.5 };
  const clear = { seriesName: null, seriesPosition: null };
  const get = () => getBookWorkSeriesMetadata(db, workId);
  const save = async (input: unknown, auth = authorize, revision?: string) =>
    saveBookWorkSeriesMetadata(db, workId, revision ?? (await get()).revision, input, auth);
  const snapshot = async () => ({
    works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
    authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
    identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
    aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
    editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
    editionFields: await db.selectFrom("book_edition_metadata_fields").selectAll().execute(),
    targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
    mappings: await db.selectFrom("edition_format_assets").selectAll().execute(),
    assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
    ownership: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
    jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
    grabs: await db.selectFrom("grabs").selectAll().orderBy("id").execute(),
    plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
    operations: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
    intents: await db
      .selectFrom("book_import_fulfillments")
      .selectAll()
      .orderBy("plan_id")
      .execute(),
    audioIntents: await db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .orderBy("plan_id")
      .execute(),
    audioEditions: await db
      .selectFrom("audiobook_editions")
      .selectAll()
      .orderBy("identity_id")
      .execute(),
    fields: await db
      .selectFrom("metadata_fields")
      .selectAll()
      .orderBy("identity_id")
      .orderBy("field")
      .execute(),
    candidates: await db
      .selectFrom("metadata_field_candidates")
      .selectAll()
      .orderBy("id")
      .execute(),
  });
  async function intent(connection: Db, targetEdition: string, status: "pending" | "completed") {
    const planId = randomUUID(),
      now = nowIso();
    await connection
      .insertInto("import_plans")
      .values({
        id: planId,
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
    // Historical SQL evidence only; not a claimed physical receipt or importer fixture.
    await connection
      .insertInto("book_import_fulfillments")
      .values({
        plan_id: planId,
        edition_id: targetEdition,
        format: "epub",
        payload: "{}",
        materialized_root: null,
        status,
        file_asset_id: null,
        created_at: now,
        completed_at: status === "completed" ? now : null,
      })
      .execute();
  }
  async function audioIntent(connection: Db, targetWork: string, status: "pending" | "completed") {
    const planId = randomUUID(),
      audioEdition = randomUUID(),
      now = nowIso();
    // SQL-only lifecycle fixture: this does not claim a placed Audiobook or native receipt.
    await connection
      .insertInto("media_identities")
      .values({ id: audioEdition, kind: "audiobook-edition", created_at: now, updated_at: now })
      .execute();
    await connection
      .insertInto("audiobook_editions")
      .values({
        identity_id: audioEdition,
        work_identity_id: targetWork,
        monitored: 1,
        manual_locks: "[]",
        created_at: now,
        updated_at: now,
      })
      .execute();
    await connection
      .insertInto("import_plans")
      .values({
        id: planId,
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
    await connection
      .insertInto("audiobook_import_fulfillments")
      .values({
        plan_id: planId,
        edition_identity_id: audioEdition,
        payload: "{}",
        status,
        representation_id: null,
        created_at: now,
        completed_at: status === "completed" ? now : null,
      })
      .execute();
  }
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    books = new BookRepository(db);
    authorId = await books.createAuthor({ name: "Series Author" });
    workId = await books.addWork(authorId, { title: "Series Work", firstPublishedYear: 1980 });
    editionId = await books.addEdition(workId, {
      kind: "ebook",
      isbn: "9780306406157",
      language: "en",
    });
    await db
      .insertInto("metadata_fields")
      .values({
        identity_id: workId,
        field: "series",
        value: JSON.stringify("OPF Series"),
        source_provider: "epub-opf",
        source_id: null,
        confidence: 0.8,
        fetched_at: nowIso(),
        locked: 0,
        locked_at: null,
        stale: 0,
      })
      .execute();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });
  it("edits the exact raw series pair on an existing Work and clears with persistent manual authority", async () => {
    const before = await snapshot();
    expect(await get()).toMatchObject({
      workIdentityId: workId,
      authorIdentityId: authorId,
      ...clear,
      field: { value: clear, sourceProvider: null, locked: false },
    });
    const saved = await save(pair);
    expect(saved).toMatchObject({
      ...pair,
      field: { value: pair, sourceProvider: "manual", locked: true },
    });
    expect(saved.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(await books.getWork(workId)).toMatchObject(pair);
    const cleared = await save(clear);
    expect(cleared).toMatchObject({
      ...clear,
      field: { value: clear, sourceProvider: "manual", locked: true },
    });
    expect(cleared.revision).not.toBe(saved.revision);
    const { works: _works, fields: _fields, ...unchanged } = await snapshot();
    const { works: _oldWorks, fields: _oldFields, ...oldUnchanged } = before;
    expect(unchanged).toEqual(oldUnchanged);
    expect((await snapshot()).fields.filter((row) => row.field !== BOOK_WORK_SERIES_FIELD)).toEqual(
      before.fields
    );
    expect(
      await db
        .selectFrom("metadata_fields")
        .select("value")
        .where("field", "=", BOOK_WORK_SERIES_FIELD)
        .executeTakeFirstOrThrow()
    ).toEqual({ value: JSON.stringify({ version: 1, ...clear }) });
  });
  it.each([0, 0.1, 0.5, 1, 1.25, 1.23456789, 1e20, 1e100])(
    "preserves finite nonnegative position %s",
    async (seriesPosition) => {
      expect(await save({ seriesName: "Series", seriesPosition })).toMatchObject({
        seriesPosition,
      });
    }
  );
  it("permits an unknown position and a 1000-character name without trimming", async () => {
    const seriesName = "a".repeat(1000);
    expect(await save({ seriesName, seriesPosition: null })).toMatchObject({
      seriesName,
      seriesPosition: null,
    });
    expect(await save({ seriesName: "\u{1f600}".repeat(500), seriesPosition: 0 })).toMatchObject({
      seriesPosition: 0,
    });
  });
  it.each([
    {},
    { seriesName: "Series" },
    { seriesPosition: 1 },
    null,
    [],
    { ...pair, unknown: true },
    { seriesName: undefined, seriesPosition: null },
    { seriesName: null, seriesPosition: 0 },
    { seriesName: "", seriesPosition: null },
    { seriesName: " \t ", seriesPosition: null },
    { seriesName: "Bad\nSeries", seriesPosition: null },
    { seriesName: "Bad\u0085Series", seriesPosition: null },
    { seriesName: "x".repeat(1001), seriesPosition: 1 },
    { seriesName: 123, seriesPosition: 1 },
    { seriesName: "Series", seriesPosition: "1" },
    { seriesName: "Series", seriesPosition: -0.5 },
    { seriesName: "Series", seriesPosition: NaN },
    { seriesName: "Series", seriesPosition: Infinity },
  ])("refuses an incomplete, unknown or invalid pair %#", async (input) => {
    const before = await snapshot();
    await expect(save(input)).rejects.toMatchObject({ statusCode: 400 });
    expect(await snapshot()).toEqual(before);
  });
  it("uses raw pair/evidence CAS but ignores unrelated title/year, candidates and stale flags", async () => {
    const review = await save(pair);
    await db
      .updateTable("works")
      .set({ title: "Other title", first_published_year: 1990 })
      .where("identity_id", "=", workId)
      .execute();
    await db
      .updateTable("metadata_fields")
      .set({ stale: 1 })
      .where("identity_id", "=", workId)
      .where("field", "=", BOOK_WORK_SERIES_FIELD)
      .execute();
    await db
      .insertInto("metadata_field_candidates")
      .values({
        id: randomUUID(),
        identity_id: workId,
        field: "series",
        value: JSON.stringify("Candidate"),
        source_provider: "openlibrary",
        fetched_at: nowIso(),
        confidence: 0.8,
      })
      .execute();
    expect((await get()).revision).toBe(review.revision);
    const next = await save(
      { seriesName: "Exact Series", seriesPosition: 0.5 },
      authorize,
      review.revision
    );
    expect(next.revision).not.toBe(review.revision);
    const before = await snapshot();
    await expect(save(clear, authorize, review.revision)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await snapshot()).toEqual(before);
    await db
      .updateTable("metadata_fields")
      .set({ fetched_at: "2000-01-01T00:00:00.000Z", locked_at: "2000-01-01T00:00:00.000Z" })
      .where("identity_id", "=", workId)
      .where("field", "=", BOOK_WORK_SERIES_FIELD)
      .execute();
    expect((await get()).revision).not.toBe(next.revision);
    await expect(save(clear, authorize, next.revision)).rejects.toMatchObject({ statusCode: 409 });
  });
  it.each([
    "{",
    JSON.stringify({ version: 2, ...pair }),
    JSON.stringify({ version: 1, ...pair, extra: 1 }),
    "x".repeat(16385),
  ])("fails closed on malformed or oversized reserved JSON %#", async (value) => {
    await save(pair);
    await db
      .updateTable("metadata_fields")
      .set({ value })
      .where("identity_id", "=", workId)
      .where("field", "=", BOOK_WORK_SERIES_FIELD)
      .execute();
    await expect(get()).rejects.toMatchObject({ statusCode: 409 });
  });
  it.each([
    { source_provider: "epub-opf" },
    { locked: 0 },
    { locked_at: null },
    { source_id: "foreign" },
    { confidence: 0.5 },
    { fetched_at: "invalid" },
    { source_provider: "x".repeat(4096) },
    { source_id: "x".repeat(4096) },
  ])("fails closed on malformed reserved authority %#", async (patch) => {
    await save(pair);
    await db
      .updateTable("metadata_fields")
      .set(patch)
      .where("identity_id", "=", workId)
      .where("field", "=", BOOK_WORK_SERIES_FIELD)
      .execute();
    await expect(get()).rejects.toMatchObject({ statusCode: 409 });
  });
  it("refuses authority/canonical disagreement and bounds the stored canonical name", async () => {
    await save(pair);
    await db
      .updateTable("works")
      .set({ series_name: "Different" })
      .where("identity_id", "=", workId)
      .execute();
    await expect(get()).rejects.toMatchObject({ statusCode: 409 });
    await db
      .deleteFrom("metadata_fields")
      .where("identity_id", "=", workId)
      .where("field", "=", BOOK_WORK_SERIES_FIELD)
      .execute();
    await db
      .updateTable("works")
      .set({ series_name: "x".repeat(100_000) })
      .where("identity_id", "=", workId)
      .execute();
    await expect(get()).rejects.toMatchObject({ statusCode: 409 });
  });
  it("refuses wrong Work/Author kinds and a missing Work", async () => {
    await db
      .updateTable("media_identities")
      .set({ kind: "movie" })
      .where("id", "=", workId)
      .execute();
    await expect(get()).rejects.toMatchObject({ statusCode: 409 });
    await db
      .updateTable("media_identities")
      .set({ kind: "work" })
      .where("id", "=", workId)
      .execute();
    await db
      .updateTable("media_identities")
      .set({ kind: "movie" })
      .where("id", "=", authorId)
      .execute();
    await expect(get()).rejects.toMatchObject({ statusCode: 409 });
    await expect(getBookWorkSeriesMetadata(db, randomUUID())).rejects.toMatchObject({
      statusCode: 404,
    });
  });
  it("invalidates review on reparenting even when the raw pair is unchanged", async () => {
    const review = await get(),
      other = await books.createAuthor({ name: "Other author" });
    await db
      .updateTable("works")
      .set({ author_identity_id: other })
      .where("identity_id", "=", workId)
      .execute();
    await expect(save(pair, authorize, review.revision)).rejects.toMatchObject({ statusCode: 409 });
  });
  it("refuses pending fulfillment on any Edition of the Work without touching historical evidence", async () => {
    await intent(db, await books.addEdition(workId, { kind: "ebook" }), "pending");
    const before = await snapshot();
    await expect(save(pair)).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  });
  it.each(["before", "final grant"])(
    "refuses shared-Work pending Audiobook attachment introduced %s",
    async (phase) => {
      if (phase === "before") await audioIntent(db, workId, "pending");
      const before = await snapshot();
      let calls = 0;
      await expect(
        save(pair, async (trx) => {
          if (++calls === 2 && phase === "final grant") await audioIntent(trx, workId, "pending");
        })
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await snapshot()).toEqual(before);
    }
  );
  it("allows completed Audiobook intents and another Work's pending Audiobook without rewriting either", async () => {
    await audioIntent(db, workId, "completed");
    const other = await books.addWork(authorId, { title: "Other Audio Work" });
    await audioIntent(db, other, "pending");
    const before = await snapshot();
    await save(pair);
    const after = await snapshot();
    expect(after.audioIntents).toEqual(before.audioIntents);
    expect(after.audioEditions).toEqual(before.audioEditions);
    expect(after.plans).toEqual(before.plans);
  });
  it("allows completed intents and another Work's pending intent without rewriting either", async () => {
    await intent(db, editionId, "completed");
    const other = await books.addWork(authorId, { title: "Other Work" });
    await intent(db, await books.addEdition(other, { kind: "ebook" }), "pending");
    const before = (await snapshot()).intents;
    await save(pair);
    expect((await snapshot()).intents).toEqual(before);
  });
  it("requires current authorization and rolls back late denial", async () => {
    const review = await get(),
      before = await snapshot();
    let calls = 0;
    await expect(
      Reflect.apply(saveBookWorkSeriesMetadata, undefined, [
        db,
        workId,
        review.revision,
        pair,
        undefined,
      ])
    ).rejects.toMatchObject({ statusCode: 409 });
    const denied = new Error("current policy denied");
    await expect(
      save(pair, async (trx) => {
        await authorize(trx);
        if (++calls === 2) throw denied;
      })
    ).rejects.toBe(denied);
    expect(calls).toBe(2);
    expect(await snapshot()).toEqual(before);
  });
  it.each([1, 2])("rolls back a coherent pair swap during grant %s", async (grant) => {
    const before = await snapshot();
    let calls = 0;
    await expect(
      save(pair, async (trx) => {
        if (++calls !== grant) return;
        await trx
          .updateTable("works")
          .set({ series_name: "Injected", series_position: 4 })
          .where("identity_id", "=", workId)
          .execute();
        if (grant === 2)
          await trx
            .updateTable("metadata_fields")
            .set({
              value: JSON.stringify({ version: 1, seriesName: "Injected", seriesPosition: 4 }),
            })
            .where("identity_id", "=", workId)
            .where("field", "=", BOOK_WORK_SERIES_FIELD)
            .execute();
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  });
  it("rolls back final-grant parent, authority-only and pending-intent drift", async () => {
    const otherAuthor = await books.createAuthor({ name: "Other" });
    for (const mutate of [
      async (trx: Db) => {
        await trx
          .updateTable("works")
          .set({ author_identity_id: otherAuthor })
          .where("identity_id", "=", workId)
          .execute();
      },
      async (trx: Db) => {
        await trx
          .updateTable("metadata_fields")
          .set({ fetched_at: "2000-01-01T00:00:00.000Z", locked_at: "2000-01-01T00:00:00.000Z" })
          .where("identity_id", "=", workId)
          .where("field", "=", BOOK_WORK_SERIES_FIELD)
          .execute();
      },
      async (trx: Db) => {
        await intent(trx, editionId, "pending");
      },
    ]) {
      const before = await snapshot();
      let calls = 0;
      await expect(
        save(pair, async (trx) => {
          if (++calls === 2) await mutate(trx);
        })
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await snapshot()).toEqual(before);
    }
  });
  it("checks both grants even for a manual no-op and preserves its revision", async () => {
    const review = await save(pair),
      before = await snapshot();
    let calls = 0;
    expect(
      (
        await save(pair, async () => {
          calls++;
        })
      ).revision
    ).toBe(review.revision);
    expect(calls).toBe(2);
    expect(await snapshot()).toEqual(before);
  });
  it("participates in caller transactions and never commits them", async () => {
    const before = await snapshot();
    await expect(
      db.transaction().execute(async (trx) => {
        await lockBookIsbnWrite(trx);
        const view = await getBookWorkSeriesMetadata(trx, workId);
        await saveBookWorkSeriesMetadata(trx, workId, view.revision, pair, authorize);
        expect((await getBookWorkSeriesMetadata(trx, workId)).seriesName).toBe(pair.seriesName);
        throw new Error("outer rollback");
      })
    ).rejects.toThrow("outer rollback");
    expect(await snapshot()).toEqual(before);
  });
  it("requires the ISBN guard before obtaining a Work writer lock", async () => {
    const before = await snapshot();
    const revision = (await get()).revision;
    await db.deleteFrom("book_isbn_write_guard").where("id", "=", 1).execute();
    await db.transaction().execute(async (trx) => {
      const updates = vi.spyOn(trx, "updateTable");
      try {
        await expect(
          saveBookWorkSeriesMetadata(trx, workId, revision, pair, authorize)
        ).rejects.toThrow(/guard/i);
        expect(updates.mock.calls.map(([table]) => table)).toEqual(["book_isbn_write_guard"]);
      } finally {
        updates.mockRestore();
      }
    });
    expect(await snapshot()).toEqual(before);
  });
  it("makes a first null/null clear authoritative even when the canonical pair was already null", async () => {
    const initial = await get();
    const saved = await save(clear, authorize, initial.revision);
    expect(saved).toMatchObject({
      ...clear,
      field: { value: clear, sourceProvider: "manual", locked: true },
    });
    expect(saved.revision).not.toBe(initial.revision);
    await expect(save(pair, authorize, initial.revision)).rejects.toMatchObject({
      statusCode: 409,
    });
  });
  it("refuses a pending intent even when the requested manual pair is unchanged", async () => {
    await save(pair);
    await intent(db, editionId, "pending");
    const before = await snapshot();
    await expect(save(pair)).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  });
  it("rejects valid but unexpected authority substituted by an insert trigger", async () => {
    const before = await snapshot();
    if (name === "sqlite") {
      await sql`create trigger change_series_authority after insert on metadata_fields
        when new.field = 'bookWorkSeries' begin
        update metadata_fields set fetched_at = '2000-01-01T00:00:00.000Z', locked_at = '2000-01-01T00:00:00.000Z'
        where identity_id = new.identity_id and field = new.field; end`.execute(db);
    } else {
      await sql`create function change_series_authority() returns trigger language plpgsql as $$ begin
        if new.field = 'bookWorkSeries' then new.fetched_at = '2000-01-01T00:00:00.000Z';
        new.locked_at = '2000-01-01T00:00:00.000Z'; end if; return new; end $$`.execute(db);
      await sql`create trigger change_series_authority before insert on metadata_fields for each row execute function change_series_authority()`.execute(
        db
      );
    }
    await expect(save(pair)).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  });
  it("rolls back a trigger changing the pair after the canonical update", async () => {
    const before = await snapshot();
    if (name === "sqlite") {
      await sql`create trigger change_work_series after update of series_name on works
        when new.series_name = '  Exact Series  ' begin
        update works set series_position = 99 where identity_id = new.identity_id; end`.execute(db);
    } else {
      await sql`create function change_work_series() returns trigger language plpgsql as $$ begin
        if new.series_name = '  Exact Series  ' then new.series_position = 99; end if; return new; end $$`.execute(
        db
      );
      await sql`create trigger change_work_series before update of series_name on works for each row execute function change_work_series()`.execute(
        db
      );
    }
    await expect(save(pair)).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  });
});

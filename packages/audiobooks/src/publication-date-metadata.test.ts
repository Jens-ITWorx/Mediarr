import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql, type Db } from "@mediarr/database";
import { AudiobookRepository } from "./repository.js";
import {
  getAudiobookPublicationDateMetadata as get,
  saveAudiobookPublicationDateMetadata as save,
  validateAudiobookPublicationDate,
} from "./publication-date-metadata.js";

let ctx: TestDbContext, repo: AudiobookRepository, edition: string, work: string, author: string;
const authorize = vi.fn(async (_db: Db) => undefined);
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  repo = new AudiobookRepository(ctx.handle.db);
  author = await repo.findOrCreateAuthor({ name: "SQL publication date author" });
  work = await repo.findOrCreateWork(author, {
    title: "SQL publication date Work",
    firstPublishedYear: 1980,
  });
  edition = await repo.createEdition({ workIdentityId: work, publicationDate: " Spring 2001 " });
  await repo.setManualLocks(edition, ["publisher", "isbn"]);
  authorize.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
});

it.each(["2001", "2001-02", "2000-02-29", null])(
  "preserves precision and explicit clear %s with a field-only manual lock",
  async (value) => {
    const db = ctx.handle.db;
    const current = await get(db, edition);
    expect(current.publicationDate).toBe(" Spring 2001 ");
    const oldWork = await repo.getWork(work);
    const before = await repo.getEditionRow(edition);
    const saved = await save(db, edition, current.revision, value, authorize);
    expect(saved).toMatchObject({ publicationDate: value, locked: true });
    expect(authorize).toHaveBeenCalledTimes(2);
    const after = await repo.getEditionRow(edition);
    expect({
      ...after,
      publication_date: before!.publication_date,
      manual_locks: before!.manual_locks,
      updated_at: before!.updated_at,
    }).toEqual(before);
    expect(await repo.getWork(work)).toEqual(oldWork);
    authorize.mockClear();
    expect(await save(db, edition, saved.revision, value, authorize)).toEqual(saved);
    expect(await repo.getEditionRow(edition)).toEqual(after);
    expect(authorize).toHaveBeenCalledTimes(2);
  }
);

it.each([
  ["subtitle"],
  [
    "title",
    "subtitle",
    "narrators",
    "language",
    "abridged",
    "publisher",
    "publicationDate",
    "isbn",
    "seriesName",
    "seriesPosition",
  ],
])("retains existing canonical locks %j when editing publication date", async (...locks) => {
  await repo.setManualLocks(edition, locks);
  const current = await get(ctx.handle.db, edition);
  expect(current.publicationDate).toBe(" Spring 2001 ");
  const saved = await save(ctx.handle.db, edition, current.revision, "2001-02", authorize);
  expect(saved).toMatchObject({ publicationDate: "2001-02", locked: true });
  expect(JSON.parse((await repo.getEditionRow(edition))!.manual_locks)).toEqual(
    locks.includes("publicationDate") ? locks : [...locks, "publicationDate"]
  );
});

it.each([
  "",
  " 2001",
  "2001 ",
  "2001-2",
  "1900-02-29",
  "2001-02-29",
  "0000",
  "2001-13",
  "2000-04-31",
  "2001-01-01T00:00:00Z",
  undefined,
  2001,
])("refuses invalid incoming date %s before authorization", async (value) => {
  const current = await get(ctx.handle.db, edition);
  await expect(
    save(ctx.handle.db, edition, current.revision, value, authorize)
  ).rejects.toMatchObject({ statusCode: 400 });
  expect(authorize).not.toHaveBeenCalled();
  expect(validateAudiobookPublicationDate.bind(null, value)).toThrow();
});

it.each(["date", "locks", "parent", "kind", "grant-one", "grant-two"])(
  "refuses %s drift and rolls back",
  async (drift) => {
    const db = ctx.handle.db,
      current = await get(db, edition);
    if (drift === "date")
      await db
        .updateTable("audiobook_editions")
        .set({ publication_date: "1999" })
        .where("identity_id", "=", edition)
        .execute();
    if (drift === "locks") await repo.setManualLocks(edition, ["language"]);
    if (drift === "parent")
      await db
        .updateTable("works")
        .set({ title: "Changed Work" })
        .where("identity_id", "=", work)
        .execute();
    if (drift === "kind")
      await db
        .updateTable("media_identities")
        .set({ kind: "movie" })
        .where("id", "=", edition)
        .execute();
    const before = await repo.getEditionRow(edition),
      oldWork = await repo.getWork(work);
    let grants = 0;
    await expect(
      save(db, edition, current.revision, "2001", async (trx) => {
        if (++grants === (drift === "grant-one" ? 1 : drift === "grant-two" ? 2 : 0))
          await trx
            .updateTable("works")
            .set({ title: "Grant drift" })
            .where("identity_id", "=", work)
            .execute();
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await repo.getEditionRow(edition)).toEqual(before);
    expect(await repo.getWork(work)).toEqual(oldWork);
  }
);

it("never hydrates oversized raw dates and rejects corrupt locks", async () => {
  const db = ctx.handle.db,
    marker = "private-" + "x".repeat(8192);
  await db
    .updateTable("audiobook_editions")
    .set({ publication_date: marker })
    .where("identity_id", "=", edition)
    .execute();
  let leaked = false;
  const observed = db.withPlugin({
    transformQuery: ({ node }) => node,
    transformResult: async ({ result }) => {
      if (result.rows.some((row) => Object.values(row).includes(marker))) leaked = true;
      return result;
    },
  });
  await expect(get(observed, edition)).rejects.toMatchObject({ statusCode: 409 });
  expect(leaked).toBe(false);
  await db
    .updateTable("audiobook_editions")
    .set({ publication_date: null, manual_locks: '["publicationDate","publicationDate"]' })
    .where("identity_id", "=", edition)
    .execute();
  await expect(get(db, edition)).rejects.toMatchObject({ statusCode: 409 });
});

it("holds pending and unknown histories, including a pending record inserted by the final grant", async () => {
  const db = ctx.handle.db,
    current = await get(db, edition),
    before = await repo.getEditionRow(edition);
  const pending = async (trx: Db) => {
    const id = randomUUID(),
      now = nowIso();
    await trx
      .insertInto("import_plans")
      .values({
        id,
        status: "planned",
        plan: "{}",
        correlation_id: id,
        created_at: now,
        updated_at: now,
        completed_at: null,
        error: null,
        op_count: 1,
      })
      .execute();
    await trx
      .insertInto("audiobook_import_fulfillments")
      .values({
        plan_id: id,
        edition_identity_id: edition,
        payload: "unknown historical evidence",
        status: "pending",
        representation_id: null,
        created_at: now,
        completed_at: null,
      })
      .execute();
  };
  let grants = 0;
  await expect(
    save(db, edition, current.revision, "2001", async (trx) => {
      if (++grants === 2) await pending(trx);
    })
  ).rejects.toMatchObject({ reason: "import-recovery-pending" });
  expect(await repo.getEditionRow(edition)).toEqual(before);
  expect(await db.selectFrom("audiobook_import_fulfillments").selectAll().execute()).toEqual([]);
  await pending(db);
  await expect(save(db, edition, current.revision, "2001", authorize)).rejects.toMatchObject({
    reason: "import-recovery-pending",
  });
});

it("rolls back a date changed by a post-write trigger", async () => {
  const db = ctx.handle.db,
    current = await get(db, edition),
    before = await repo.getEditionRow(edition);
  await sql`create trigger publication_date_drift after update of publication_date on audiobook_editions when new.identity_id = ${sql.lit(edition)} begin update audiobook_editions set publication_date = '1999' where identity_id = new.identity_id; end`.execute(
    db
  );
  await expect(save(db, edition, current.revision, "2001", authorize)).rejects.toMatchObject({
    statusCode: 409,
  });
  expect(await repo.getEditionRow(edition)).toEqual(before);
});

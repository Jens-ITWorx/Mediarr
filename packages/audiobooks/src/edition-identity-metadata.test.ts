import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql, type Db } from "@mediarr/database";
import { AudiobookRepository } from "./repository.js";
import {
  getAudiobookEditionIdentityMetadata as get,
  saveAudiobookEditionIdentityMetadata as save,
} from "./edition-identity-metadata.js";
let ctx: TestDbContext, repo: AudiobookRepository, edition: string, work: string;
const authorize = vi.fn(async (_db: Db) => undefined);
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  repo = new AudiobookRepository(ctx.handle.db);
  work = await repo.findOrCreateWork(await repo.findOrCreateAuthor({ name: "Identity Author" }), {
    title: "Identity Work",
  });
  edition = await repo.createEdition({
    workIdentityId: work,
    language: " legacy English ",
    narrators: [" Reader ", "reader"],
    publicationDate: "Spring",
  });
  await repo.setManualLocks(edition, ["subtitle", "publicationDate"]);
  authorize.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
});
const rows = async () => ({
  editions: await ctx.handle.db
    .selectFrom("audiobook_editions")
    .selectAll()
    .orderBy("identity_id")
    .execute(),
  narrators: await ctx.handle.db
    .selectFrom("audiobook_narrators")
    .selectAll()
    .orderBy("edition_identity_id")
    .orderBy("position")
    .execute(),
  works: await ctx.handle.db.selectFrom("works").selectAll().execute(),
});
it("keeps omitted legacy values and raw credit rows, and locks only a requested field", async () => {
  const before = await rows(),
    current = await get(ctx.handle.db, edition);
  const result = await save(
    ctx.handle.db,
    edition,
    current.revision,
    { abridged: false },
    authorize
  );
  expect(result).toMatchObject({
    language: " legacy English ",
    narrators: [" Reader ", "reader"],
    abridged: false,
    locks: { narrators: false, language: false, abridged: true },
  });
  const after = await rows();
  expect(after.narrators).toEqual(before.narrators);
  expect(after.works).toEqual(before.works);
  expect(JSON.parse(after.editions[0]!.manual_locks)).toEqual([
    "subtitle",
    "publicationDate",
    "abridged",
  ]);
  expect(
    await save(ctx.handle.db, edition, result.revision, { abridged: false }, authorize)
  ).toEqual(result);
  expect(await rows()).toEqual(after);
});
it("preserves narrator order/case, explicit clear and each abridgement state", async () => {
  let current = await get(ctx.handle.db, edition);
  for (const abridged of [true, false, null])
    current = await save(
      ctx.handle.db,
      edition,
      current.revision,
      { narrators: ["B", "A"], language: "EN", abridged },
      authorize
    );
  expect(current).toMatchObject({ narrators: ["B", "A"], language: "EN", abridged: null });
  current = await save(
    ctx.handle.db,
    edition,
    current.revision,
    { narrators: ["A", "B"] },
    authorize
  );
  expect(current.narrators).toEqual(["A", "B"]);
  current = await save(
    ctx.handle.db,
    edition,
    current.revision,
    { narrators: [], language: null },
    authorize
  );
  expect(current).toMatchObject({ narrators: [], language: null });
});
it("excludes self, refuses a sibling collision and retains the full valid lock set", async () => {
  const locks = [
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
  ];
  await repo.setManualLocks(edition, locks);
  await repo.createEdition({
    workIdentityId: work,
    narrators: ["B", "A"],
    language: "en",
    abridged: false,
  });
  const current = await get(ctx.handle.db, edition),
    before = await rows();
  await expect(
    save(
      ctx.handle.db,
      edition,
      current.revision,
      { narrators: ["a", "b"], language: "en", abridged: false },
      authorize
    )
  ).rejects.toMatchObject({ reason: "duplicate-edition" });
  expect(await rows()).toEqual(before);
  await save(ctx.handle.db, edition, current.revision, { language: "EN" }, authorize);
  expect(JSON.parse((await repo.getEditionRow(edition))!.manual_locks)).toEqual(locks);
});
it.each([1, 2])("rolls back parent, child, locks and identity drift at grant %s", async (grant) => {
  for (const kind of ["parent", "child", "locks", "kind"]) {
    const current = await get(ctx.handle.db, edition),
      before = await rows();
    let calls = 0;
    await expect(
      save(ctx.handle.db, edition, current.revision, { language: "en" }, async (trx) => {
        if (++calls !== grant) return;
        if (kind === "parent")
          await trx
            .updateTable("works")
            .set({ title: "drift" })
            .where("identity_id", "=", work)
            .execute();
        if (kind === "child")
          await trx
            .updateTable("audiobook_narrators")
            .set({ sort_name: "drift" })
            .where("edition_identity_id", "=", edition)
            .execute();
        if (kind === "locks")
          await trx
            .updateTable("audiobook_editions")
            .set({ manual_locks: "[]" })
            .where("identity_id", "=", edition)
            .execute();
        if (kind === "kind")
          await trx
            .updateTable("media_identities")
            .set({ kind: "movie" })
            .where("id", "=", edition)
            .execute();
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await rows()).toEqual(before);
  }
});
it("refuses stale review and missing common admission before authorization", async () => {
  const current = await get(ctx.handle.db, edition);
  await repo.setNarrators(edition, ["Changed"]);
  await expect(
    save(ctx.handle.db, edition, current.revision, { language: "en" }, authorize)
  ).rejects.toMatchObject({ statusCode: 409 });
  await ctx.handle.db.deleteFrom("book_isbn_write_guard").execute();
  const fresh = await get(ctx.handle.db, edition),
    before = await rows();
  await expect(
    save(ctx.handle.db, edition, fresh.revision, { language: "en" }, authorize)
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(authorize).not.toHaveBeenCalled();
  expect(await rows()).toEqual(before);
});
it("rolls back post-write narrator and scalar triggers", async () => {
  const db = ctx.handle.db,
    current = await get(db, edition),
    before = await rows();
  await sql`create trigger identity_child_drift after insert on audiobook_narrators begin update audiobook_narrators set sort_name = 'drift' where edition_identity_id = new.edition_identity_id; end`.execute(
    db
  );
  await expect(
    save(db, edition, current.revision, { narrators: ["New"] }, authorize)
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(await rows()).toEqual(before);
  await sql`drop trigger identity_child_drift`.execute(db);
  await sql`create trigger identity_scalar_drift after update of language on audiobook_editions begin update audiobook_editions set abridged = 1 where identity_id = new.identity_id; end`.execute(
    db
  );
  await expect(
    save(db, edition, current.revision, { language: "en" }, authorize)
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(await rows()).toEqual(before);
});
it.each(["cell", "aggregate"])(
  "never hydrates oversized or growing narrator %s evidence",
  async (kind) => {
    const db = ctx.handle.db,
      marker = "private-" + "x".repeat(kind === "cell" ? 4096 : 1992);
    if (kind === "aggregate")
      await repo.setNarrators(
        edition,
        Array.from({ length: 10 }, (_, i) => String(i) + "r".repeat(1000))
      );
    let transaction: Db | undefined,
      injected = false,
      leaked = false;
    const observed = db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        if (
          transaction &&
          !injected &&
          result.rows.some((r) => Object.hasOwn(r, "count") && Object.hasOwn(r, "invalid"))
        ) {
          injected = true;
          await transaction
            .updateTable("audiobook_narrators")
            .set({ name: marker, sort_name: marker })
            .where("edition_identity_id", "=", edition)
            .execute();
        }
        if (result.rows.some((r) => Object.values(r).includes(marker))) leaked = true;
        return result;
      },
    });
    const current = await get(db, edition),
      before = await rows();
    await expect(
      observed.transaction().execute(async (trx) => {
        transaction = trx;
        return save(trx, edition, current.revision, { language: "en" }, authorize);
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(injected).toBe(true);
    expect(leaked).toBe(false);
    expect(await rows()).toEqual(before);
    await db
      .updateTable("audiobook_narrators")
      .set({ name: marker, sort_name: marker })
      .where("edition_identity_id", "=", edition)
      .execute();
    await expect(get(observed, edition)).rejects.toMatchObject({ statusCode: 409 });
    expect(leaked).toBe(false);
  }
);

it("accepts the actual 128 sibling and 128 narrator boundaries without changing identity", async () => {
  const db = ctx.handle.db,
    identity = await db
      .selectFrom("media_identities")
      .selectAll()
      .where("id", "=", edition)
      .executeTakeFirstOrThrow(),
    row = (await repo.getEditionRow(edition))!;
  const ids = Array.from({ length: 127 }, () => randomUUID());
  await db
    .insertInto("media_identities")
    .values(ids.map((id) => ({ ...identity, id })))
    .execute();
  await db
    .insertInto("audiobook_editions")
    .values(ids.map((identity_id) => ({ ...row, identity_id })))
    .execute();
  const current = await get(db, edition),
    narrators = Array.from({ length: 128 }, (_, i) => "Reader " + i);
  expect(await save(db, edition, current.revision, { narrators }, authorize)).toMatchObject({
    editionId: edition,
    workIdentityId: work,
    narrators,
  });
});

it.each(["narrator-count", "narrator-aggregate", "siblings", "scan-aggregate"])(
  "bounds %s before raw hydration",
  async (kind) => {
    const db = ctx.handle.db,
      marker = "private-boundary-" + "x".repeat(1000);
    if (kind.startsWith("narrator"))
      await repo.setNarrators(
        edition,
        Array.from({ length: kind === "narrator-count" ? 129 : 20 }, (_, i) => marker + i)
      );
    else {
      const identity = await db
        .selectFrom("media_identities")
        .selectAll()
        .where("id", "=", edition)
        .executeTakeFirstOrThrow();
      const row = (await repo.getEditionRow(edition))!;
      const ids = Array.from({ length: kind === "siblings" ? 128 : 127 }, () => randomUUID());
      await db
        .insertInto("media_identities")
        .values(ids.map((id) => ({ ...identity, id })))
        .execute();
      await db
        .insertInto("audiobook_editions")
        .values(
          ids.map((identity_id) => ({
            ...row,
            identity_id,
            language: kind === "siblings" ? marker : "x".repeat(8192),
          }))
        )
        .execute();
      if (kind === "scan-aggregate")
        await db
          .updateTable("audiobook_editions")
          .set({ language: "x".repeat(8192) })
          .where("identity_id", "=", edition)
          .execute();
    }
    let leaked = false;
    const observed = db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        if (
          result.rows.some((r) =>
            Object.values(r).some(
              (v) =>
                typeof v === "string" &&
                (v.startsWith("private-boundary-") || v === "x".repeat(8192))
            )
          )
        )
          leaked = true;
        return result;
      },
    });
    await expect(
      kind.startsWith("narrator")
        ? get(observed, edition)
        : new AudiobookRepository(observed).findDuplicateEdition({
            workIdentityId: work,
            narrators: [],
          })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(leaked).toBe(false);
  }
);

it("rolls back children and locks when the final grant introduces pending recovery", async () => {
  const db = ctx.handle.db,
    current = await get(db, edition),
    before = await rows();
  let calls = 0;
  await expect(
    save(
      db,
      edition,
      current.revision,
      { narrators: ["New"], language: "en", abridged: false },
      async (trx) => {
        if (++calls !== 2) return;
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
            payload: "unknown",
            status: "pending",
            representation_id: null,
            created_at: now,
            completed_at: null,
          })
          .execute();
      }
    )
  ).rejects.toMatchObject({ reason: "import-recovery-pending" });
  expect(calls).toBe(2);
  expect(await rows()).toEqual(before);
  expect(await db.selectFrom("audiobook_import_fulfillments").selectAll().execute()).toEqual([]);
});

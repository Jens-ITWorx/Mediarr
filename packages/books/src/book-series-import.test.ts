import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  BookRepository,
  getBookWorkSeriesMetadata,
  saveBookWorkSeriesMetadata,
  getAuthorMetadata,
  saveAuthorMetadata,
  getLibraryMetadata,
  saveLibraryMetadata,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ImportExecutor } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { BookImporter } from "./import.js";
import { fulfillBookImport, type AuthorizeBookFulfillment } from "./fulfillment.js";
import { readBookSeriesNamingContext } from "./series-naming.js";

let ctx: TestDbContext, dir: string, library: string, source: string, work: string, edition: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-book-series-import-"));
  library = path.join(dir, "library");
  await mkdir(library);
  source = path.join(dir, "incoming.epub");
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>')
  );
  zip.addFile(
    "content.opf",
    Buffer.from(
      '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Series Work</dc:title><dc:creator>Series Author</dc:creator><dc:identifier>urn:isbn:9780306406157</dc:identifier><meta name="calibre:series" content="Embedded Series"/><meta name="calibre:series_index" content="9"/></metadata></package>'
    )
  );
  zip.writeZip(source);
  const books = new BookRepository(ctx.handle.db);
  work = await books.addWork(await books.createAuthor({ name: "Series Author" }), {
    title: "Series Work",
  });
  edition = await books.addEdition(work, { kind: "ebook", isbn: "9780306406157" });
  await ctx.handle.db
    .insertInto("app_settings")
    .values({
      key: "naming.bookFile",
      value: "{Series} {SeriesPosition} - {Title}",
      updated_at: nowIso(),
    })
    .execute();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  if (
    path.dirname(dir) !== path.resolve(tmpdir()) ||
    !path.basename(dir).startsWith("mediarr-book-series-import-")
  )
    throw new Error("Unsafe disposable series import cleanup");
  await rm(dir, { recursive: true, force: true });
});
const save = async (seriesName: string | null, seriesPosition: number | null) =>
  saveBookWorkSeriesMetadata(
    ctx.handle.db,
    work,
    (await getBookWorkSeriesMetadata(ctx.handle.db, work)).revision,
    { seriesName, seriesPosition },
    async () => undefined
  );
const importer = (
  authorizeMetadata: AuthorizeBookFulfillment = async () =>
    mintTestCapability("DB_MUTATE", "test.book-series")
) =>
  new BookImporter(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
    extractCover: false,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMetadata,
  });
const target = () => ({
  editionId: edition,
  workIdentityId: work,
  canonical: { author: "Series Author", title: "Series Work", series: null, seriesPosition: null },
});

const editCanonical = async (field: "author" | "title" | "year", db: Db = ctx.handle.db) => {
  if (field === "author") {
    const row = await db
      .selectFrom("works")
      .select("author_identity_id")
      .where("identity_id", "=", work)
      .executeTakeFirstOrThrow();
    return saveAuthorMetadata(
      db,
      row.author_identity_id,
      (await getAuthorMetadata(db, row.author_identity_id)).revision,
      { name: "Changed Author" }
    );
  }
  return saveLibraryMetadata(
    db,
    "book",
    work,
    (await getLibraryMetadata(db, "book", work)).revision,
    field === "title" ? { title: "Changed Title" } : { year: 2001 }
  );
};

it.each(["author", "title", "year"] as const)(
  "refuses pinned canonical %s drift before capturing the original binding without moving bytes",
  async (field) => {
    const bytes = await readFile(source);
    const mover = vi.spyOn(ImportExecutor.prototype, "execute");
    let changed = false;
    const result = await importer(async (trx) => {
      if (!trx && !changed) {
        changed = true;
        await editCanonical(field);
      }
      return mintTestCapability("DB_MUTATE", "test.book-canonical-preplanning");
    }).import(source, target());
    expect(changed).toBe(true);
    expect(result.status).not.toBe("imported");
    expect(mover).not.toHaveBeenCalled();
    expect(await readFile(source)).toEqual(bytes);
    expect(await readdir(library)).toEqual([]);
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    expect(
      await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll().execute()
    ).toEqual([]);
  }
);

it.each([
  ["title", "x".repeat(1001)],
  ["title", "x".repeat(300_000)],
  ["author", "x".repeat(300_000)],
  ["author", "Bad\nAuthor"],
  ["title", "Bad\u0085Title"],
  ["year", 1.5],
] as const)(
  "refuses invalid canonical %s evidence %# before hydration or any mover",
  async (field, value) => {
    const db = ctx.handle.db;
    if (field === "author") {
      const row = await db
        .selectFrom("works")
        .select("author_identity_id")
        .where("identity_id", "=", work)
        .executeTakeFirstOrThrow();
      await db
        .updateTable("authors")
        .set({ name: value as string })
        .where("identity_id", "=", row.author_identity_id)
        .execute();
    } else
      await db
        .updateTable("works")
        .set(
          field === "title" ? { title: value as string } : { first_published_year: value as number }
        )
        .where("identity_id", "=", work)
        .execute();
    const bounded = db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        for (const row of result.rows)
          expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(16384);
        return result;
      },
    });
    await expect(readBookSeriesNamingContext(bounded, target().canonical, work)).rejects.toThrow(
      /requires review/
    );
    const bytes = await readFile(source);
    const mover = vi.spyOn(ImportExecutor.prototype, "execute");
    const result = await importer().import(source, target());
    expect(result.status).toBe("rejected");
    expect(mover).not.toHaveBeenCalled();
    expect(await readFile(source)).toEqual(bytes);
    expect(await readdir(library)).toEqual([]);
  }
);

it("accepts bounded Unicode canonical text and preserves existing integer year values", async () => {
  const author = "\u00e4".repeat(1000),
    title = "\u00f6".repeat(1000);
  const row = await ctx.handle.db
    .selectFrom("works")
    .select("author_identity_id")
    .where("identity_id", "=", work)
    .executeTakeFirstOrThrow();
  await ctx.handle.db
    .updateTable("authors")
    .set({ name: author })
    .where("identity_id", "=", row.author_identity_id)
    .execute();
  for (const year of [null, 0, -1000, 1, 9999, 10000]) {
    await ctx.handle.db
      .updateTable("works")
      .set({ title, first_published_year: year })
      .where("identity_id", "=", work)
      .execute();
    expect(await readBookSeriesNamingContext(ctx.handle.db, { author, title }, work)).toMatchObject(
      { workIdentityId: work, canonicalRevision: expect.stringMatching(/^[a-f0-9]{64}$/) }
    );
  }
});

it("imports an unchanged legacy zero year without imposing the editor's new-value constraints", async () => {
  await ctx.handle.db
    .updateTable("works")
    .set({ first_published_year: 0 })
    .where("identity_id", "=", work)
    .execute();
  const result = await importer().import(source, target());
  expect(result.status, result.reason ?? undefined).toBe("imported");
});

it.each(["author", "title"] as const)(
  "refuses an already stale explicit canonical %s description before path planning",
  async (field) => {
    const bytes = await readFile(source);
    await editCanonical(field);
    const mover = vi.spyOn(ImportExecutor.prototype, "execute");
    const result = await importer().import(source, target());
    expect(result.status).toBe("rejected");
    expect(mover).not.toHaveBeenCalled();
    expect(await readFile(source)).toEqual(bytes);
    expect(await readdir(library)).toEqual([]);
  }
);

it.each(["author", "title", "year"] as const)(
  "rolls back known unpinned Work %s drift during actual journal admission before moving bytes",
  async (field) => {
    await ctx.handle.db
      .updateTable("book_editions")
      .set({ isbn: null })
      .where("id", "=", edition)
      .execute();
    const bytes = await readFile(source);
    const create = ImportExecutor.prototype.createPlan;
    const mover = vi.spyOn(ImportExecutor.prototype, "execute");
    let changed = false;
    vi.spyOn(ImportExecutor.prototype, "createPlan").mockImplementation(function (
      this: ImportExecutor,
      plan,
      admit
    ) {
      return create.call(this, plan, async (trx) => {
        await editCanonical(field, trx);
        changed = true;
        await admit?.(trx);
      });
    });
    const { editionId: _edition, ...knownWork } = target();
    const result = await importer().import(source, knownWork);
    expect(changed).toBe(true);
    expect(result.status).toBe("failed");
    expect(mover).not.toHaveBeenCalled();
    expect(await readFile(source)).toEqual(bytes);
    expect(await readdir(library)).toEqual([]);
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    expect(await new BookRepository(ctx.handle.db).getWork(work)).toMatchObject({
      title: "Series Work",
    });
  }
);

it.each(["author", "title", "year"] as const)(
  "imports a freshly reviewed canonical %s edit with its current original binding",
  async (field) => {
    const bytes = await readFile(source);
    await editCanonical(field);
    const reviewed = target();
    if (field === "author") reviewed.canonical.author = "Changed Author";
    if (field === "title") reviewed.canonical.title = "Changed Title";
    const result = await importer().import(source, reviewed);
    expect(result.status, result.reason ?? undefined).toBe("imported");
    expect(await readFile(result.targetPath!)).toEqual(bytes);
    const intent = await ctx.handle.db
      .selectFrom("book_import_fulfillments")
      .select("payload")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(intent.payload).binding).toMatchObject({
      author: reviewed.canonical.author,
      title: reviewed.canonical.title,
      year: field === "year" ? 2001 : null,
    });
  }
);

it("does not mistake Author sort-name evidence for canonical naming drift", async () => {
  let edited = false;
  const result = await importer(async (trx) => {
    if (!trx && !edited) {
      edited = true;
      const row = await ctx.handle.db
        .selectFrom("works")
        .select("author_identity_id")
        .where("identity_id", "=", work)
        .executeTakeFirstOrThrow();
      await saveAuthorMetadata(
        ctx.handle.db,
        row.author_identity_id,
        (await getAuthorMetadata(ctx.handle.db, row.author_identity_id)).revision,
        { sortName: "Reviewed sort name" }
      );
    }
    return mintTestCapability("DB_MUTATE", "test.book-canonical-sort");
  }).import(source, target());
  expect(edited).toBe(true);
  expect(result.status, result.reason ?? undefined).toBe("imported");
});

it.each(["author", "title", "year"] as const)(
  "refuses canonical %s editing after actual placement and recovers the pending attachment without a mover",
  async (field) => {
    const bytes = await readFile(source);
    let attempted = false;
    let editError: unknown;
    const result = await importer(async (trx) => {
      if (
        !trx &&
        !attempted &&
        (await ctx.handle.db
          .selectFrom("book_import_fulfillments as intent")
          .innerJoin("import_plans as plan", "plan.id", "intent.plan_id")
          .select("intent.plan_id")
          .where("intent.edition_id", "=", edition)
          .where("intent.status", "=", "pending")
          .where("plan.status", "=", "completed")
          .executeTakeFirst())
      ) {
        attempted = true;
        try {
          await editCanonical(field);
        } catch (error) {
          editError = error;
        }
        return null;
      }
      return mintTestCapability("DB_MUTATE", "test.book-canonical-placement");
    }).import(source, target());
    expect(attempted).toBe(true);
    expect(editError).toMatchObject({ statusCode: 409 });
    expect(result.status).toBe("failed");
    expect(await readFile(result.targetPath!)).toEqual(bytes);
    await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
    const intent = await ctx.handle.db
      .selectFrom("book_import_fulfillments")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(intent.status).toBe("pending");
    const journal = await ctx.handle.db.selectFrom("file_operations").selectAll().execute();
    const mover = vi.spyOn(ImportExecutor.prototype, "execute");
    const recovered = await fulfillBookImport(
      ctx.handle.db,
      intent.plan_id,
      {
        editionId: edition,
        workIdentityId: work,
        libraryRoot: library,
      },
      async () => mintTestCapability("DB_MUTATE", "test.book-canonical-recovery")
    );
    expect(mover).not.toHaveBeenCalled();
    expect(await readFile(recovered.targetPath)).toEqual(bytes);
    expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual(
      journal
    );
    expect(
      (
        await ctx.handle.db
          .selectFrom("book_import_fulfillments")
          .selectAll()
          .executeTakeFirstOrThrow()
      ).payload
    ).toBe(intent.payload);
  }
);

it("attaches an unpinned import to the exact reviewed Work among same-named Authors", async () => {
  const books = new BookRepository(ctx.handle.db);
  const authorA = await books.createAuthor({ name: "Duplicate Author" });
  const authorB = await books.createAuthor({ name: "Duplicate Author" });
  const reviewedWork = await books.addWork(authorB, { title: "Duplicate Work" });
  await saveBookWorkSeriesMetadata(
    ctx.handle.db,
    reviewedWork,
    (await getBookWorkSeriesMetadata(ctx.handle.db, reviewedWork)).revision,
    { seriesName: "Reviewed Series", seriesPosition: 0.5 },
    async () => undefined
  );
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>')
  );
  zip.addFile(
    "content.opf",
    Buffer.from(
      '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Duplicate Work</dc:title><dc:creator>Duplicate Author</dc:creator><dc:identifier>9780547773742</dc:identifier></metadata></package>'
    )
  );
  zip.writeZip(source);
  const result = await importer().import(source);
  expect(result.status, result.reason ?? undefined).toBe("imported");
  const mapping = await ctx.handle.db
    .selectFrom("edition_format_assets as m")
    .innerJoin("book_editions as e", "e.id", "m.edition_id")
    .select("e.work_identity_id")
    .where("m.file_asset_id", "=", result.fileAssetId!)
    .executeTakeFirstOrThrow();
  expect(mapping.work_identity_id).toBe(reviewedWork);
  expect(
    await ctx.handle.db
      .selectFrom("works")
      .select("identity_id")
      .where("author_identity_id", "=", authorA)
      .execute()
  ).toEqual([]);
});

it("refuses unresolved same-named Authors before moving an unpinned file", async () => {
  const books = new BookRepository(ctx.handle.db);
  await books.createAuthor({ name: "Ambiguous Author" });
  await books.createAuthor({ name: "Ambiguous Author" });
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>')
  );
  zip.addFile(
    "content.opf",
    Buffer.from(
      '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Unbound Work</dc:title><dc:creator>Ambiguous Author</dc:creator><dc:identifier>9780547773742</dc:identifier></metadata></package>'
    )
  );
  zip.writeZip(source);
  const bytes = await readFile(source);
  const result = await importer().import(source);
  expect(result.status).toBe("rejected");
  expect(await readFile(source)).toEqual(bytes);
  expect(await readdir(library)).toEqual([]);
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
});

it("verifies completed import replay after a legitimate same-pair authority edit without writes", async () => {
  const imported = await importer().import(source, target());
  expect(imported.status, imported.reason ?? undefined).toBe("imported");
  await save(null, null);
  const state = async () => ({
    files: await ctx.handle.db.selectFrom("file_assets").selectAll().execute(),
    mappings: await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute(),
    intents: await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll().execute(),
    journals: await ctx.handle.db.selectFrom("file_operations").selectAll().execute(),
    events: await ctx.handle.db.selectFrom("events").selectAll().execute(),
  });
  const before = await state();
  const replay = await fulfillBookImport(
    ctx.handle.db,
    imported.importPlanId!,
    {
      editionId: edition,
      workIdentityId: work,
      libraryRoot: library,
    },
    async () => mintTestCapability("DB_MUTATE", "test.book-series-replay")
  );
  expect(replay.fileAssetId).toBe(imported.fileAssetId);
  expect(await state()).toEqual(before);
});

it("keeps the pending witness through the final completion grant and recovers its placed object without a mover", async () => {
  let injected = false;
  const imported = await importer(async (trx) => {
    if (
      trx &&
      !injected &&
      (await trx
        .selectFrom("book_import_fulfillments")
        .select("plan_id")
        .where("edition_id", "=", edition)
        .where("status", "=", "completed")
        .executeTakeFirst())
    ) {
      injected = true;
      await saveBookWorkSeriesMetadata(
        trx,
        work,
        (await getBookWorkSeriesMetadata(trx, work)).revision,
        { seriesName: null, seriesPosition: null },
        async () => undefined
      );
    }
    return mintTestCapability("DB_MUTATE", "test.book-series-final-grant");
  }).import(source, target());
  expect(injected).toBe(true);
  expect(imported.status).toBe("failed");
  expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
  expect((await getBookWorkSeriesMetadata(ctx.handle.db, work)).field.locked).toBe(false);
  const intent = await ctx.handle.db
    .selectFrom("book_import_fulfillments")
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(intent.status).toBe("pending");
  expect(JSON.parse(intent.payload).seriesAuthorityRevision).toMatch(/^[a-f0-9]{64}$/);
  const journal = await ctx.handle.db.selectFrom("file_operations").selectAll().execute();
  const mover = vi.spyOn(ImportExecutor.prototype, "execute");
  const recovered = await fulfillBookImport(
    ctx.handle.db,
    intent.plan_id,
    {
      editionId: edition,
      workIdentityId: work,
      libraryRoot: library,
    },
    async () => mintTestCapability("DB_MUTATE", "test.book-series-recovery")
  );
  expect(recovered.fileAssetId).toEqual(expect.any(String));
  expect(mover).not.toHaveBeenCalled();
  expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual(journal);
});

it.each([null, "Manual Series"])(
  "uses the complete reviewed manual pair (%s) instead of embedded fallbacks",
  async (seriesName) => {
    await save(seriesName, null);
    const bytes = await readFile(source);
    const result = await importer().import(source, target());
    expect(result.status, result.reason ?? undefined).toBe("imported");
    expect(result.candidate).toMatchObject({ series: seriesName, seriesPosition: null });
    expect(await readFile(result.targetPath!)).toEqual(bytes);
    expect(await new BookRepository(ctx.handle.db).getWork(work)).toMatchObject({
      seriesName,
      seriesPosition: null,
    });
  }
);

it("refuses absent-to-manual-clear authority drift before original journal admission, even when columns are unchanged", async () => {
  const revision = (await getBookWorkSeriesMetadata(ctx.handle.db, work)).revision;
  const originalCreate = ImportExecutor.prototype.createPlan;
  vi.spyOn(ImportExecutor.prototype, "createPlan").mockImplementation(function (
    this: ImportExecutor,
    plan,
    admit
  ) {
    return originalCreate.call(this, plan, async (trx) => {
      await saveBookWorkSeriesMetadata(
        trx,
        work,
        revision,
        { seriesName: null, seriesPosition: null },
        async () => undefined
      );
      await admit?.(trx);
    });
  });
  const bytes = await readFile(source);
  const result = await importer().import(source, target());
  expect(result.status).toBe("failed");
  expect(await readdir(library)).toEqual([]);
  expect(await readFile(source)).toEqual(bytes);
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual(
    []
  );
  expect((await getBookWorkSeriesMetadata(ctx.handle.db, work)).revision).toBe(revision);
});

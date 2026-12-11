import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ImportExecutor } from "@mediarr/storage";
import { NamingEngine } from "@mediarr/naming";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { BookImporter } from "./import.js";

let ctx: TestDbContext, directory: string, source: string, library: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  directory = await mkdtemp(path.join(tmpdir(), "mediarr-book-import-naming-"));
  library = path.join(directory, "library");
  await mkdir(library);
  source = path.join(directory, "incoming.epub");
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>')
  );
  zip.addFile(
    "content.opf",
    Buffer.from(
      '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Template Book</dc:title><dc:creator>Template Author</dc:creator><dc:language>en</dc:language><dc:identifier>urn:isbn:9780306406157</dc:identifier></metadata></package>'
    )
  );
  zip.writeZip(source);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  if (
    path.dirname(directory) !== path.resolve(tmpdir()) ||
    !path.basename(directory).startsWith("mediarr-book-import-naming-")
  )
    throw new Error("Unsafe disposable Book import naming cleanup");
  await rm(directory, { recursive: true, force: true });
});
async function setting(key: string, value: string, db: Db = ctx.handle.db) {
  await db
    .insertInto("app_settings")
    .values({ key: `naming.${key}`, value, updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
    .execute();
}
const importer = () =>
  new BookImporter(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
    preserveSource: true,
    authorizeWrite: testWriteAuthorizer(),
    extractCover: false,
  });
const snapshot = async () => ({
  identities: await ctx.handle.db
    .selectFrom("media_identities")
    .selectAll()
    .orderBy("id")
    .execute(),
  assets: await ctx.handle.db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
  bindings: await ctx.handle.db
    .selectFrom("edition_format_assets")
    .selectAll()
    .orderBy("file_asset_id")
    .execute(),
  plans: await ctx.handle.db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
});

it("uses stored author and Book filename templates for the actual journaled import", async () => {
  await setting("authorFolder", "Books - {Author}");
  await setting("bookFile", "{Title} - {Language}");
  const original = await readFile(source);
  const result = await importer().import(source);
  const target = path.join(library, "Books - Template Author", "Template Book - en.epub");
  expect(result.status, result.reason ?? undefined).toBe("imported");
  expect(result.targetPath).toBe(target);
  expect(await readFile(source)).toEqual(original);
  expect(await readFile(target)).toEqual(original);
  const state = await snapshot();
  expect(state.bindings).toEqual([expect.objectContaining({ file_asset_id: result.fileAssetId })]);
  expect(state.plans).toHaveLength(1);
  expect(state.plans[0]!.status).toBe("completed");
});

it("does not silently use defaults for an invalid stored Book template", async () => {
  await setting("bookFile", "{UnknownBookToken}");
  const before = await snapshot();
  const original = await readFile(source);
  const result = await importer().import(source);
  expect(result.status).toBe("rejected");
  expect(result.reason).toMatch(/naming.*review/i);
  expect(await snapshot()).toEqual(before);
  expect(await readdir(library)).toEqual([]);
  expect(await readFile(source)).toEqual(original);
});

it("uses the shared path budget for actual long names without changing the library root", async () => {
  const templates = {
    authorFolder: `${"Directory ".repeat(20)}{Author}`,
    bookFile: `${"File ".repeat(50)}{Title}`,
  };
  await setting("authorFolder", templates.authorFolder);
  await setting("bookFile", templates.bookFile);
  const target = path.normalize(
    new NamingEngine({ templates })
      .book({
        author: "Template Author",
        title: "Template Book",
        language: "en",
        extension: ".epub",
      })
      .fullPath(library)
  );
  expect(path.relative(library, target).startsWith("..")).toBe(false);
  const original = await readFile(source);
  const result = await importer().import(source);
  expect(result.status, result.reason ?? undefined).toBe("imported");
  expect(result.targetPath).toBe(target);
  expect(await readFile(target)).toEqual(original);
  expect(await readFile(source)).toEqual(original);
});

it("rolls back journal creation when stored templates drift at materialization", async () => {
  await setting("bookFile", "{Title}");
  const originalCreate = ImportExecutor.prototype.createPlan;
  vi.spyOn(ImportExecutor.prototype, "createPlan").mockImplementation(function (
    this: ImportExecutor,
    plan,
    admission
  ) {
    return originalCreate.call(this, plan, async (trx) => {
      await setting("bookFile", "Changed {Title}", trx);
      await admission?.(trx);
    });
  });
  const before = await snapshot();
  const result = await importer().import(source);
  expect(result.status).toBe("failed");
  expect(result.reason).toMatch(/naming.*changed/i);
  expect(await snapshot()).toEqual(before);
  expect(await readdir(library)).toEqual([]);
});

it("retains the completed artifact and journal without attaching after late template drift", async () => {
  await setting("bookFile", "{Title}");
  const original = await readFile(source);
  const execute = ImportExecutor.prototype.execute;
  vi.spyOn(ImportExecutor.prototype, "execute").mockImplementation(async function (
    this: ImportExecutor,
    ...args
  ) {
    const report = await execute.apply(this, args);
    if (report.status === "completed") await setting("authorFolder", "Changed {Author}");
    return report;
  });
  const result = await importer().import(source);
  expect(result.status).toBe("failed");
  expect(result.reason).toMatch(/naming.*changed/i);
  expect(result.targetPath).toBe(path.join(library, "Template Author", "Template Book.epub"));
  expect(await readFile(result.targetPath!)).toEqual(original);
  expect(await readFile(source)).toEqual(original);
  const state = await snapshot();
  expect(state.plans).toHaveLength(1);
  expect(state.plans[0]!.status).toBe("completed");
  expect(state.identities).toEqual([]);
  expect(state.assets).toEqual([]);
  expect(state.bindings).toEqual([]);
});

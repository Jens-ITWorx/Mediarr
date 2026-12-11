import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { BookImporter } from "./import.js";
import { fulfillBookImport } from "./fulfillment.js";

let ctx: TestDbContext, root: string, temp: string, library: string, source: string;
let editionId: string, workId: string, original: Buffer;
const authorize = async () => mintTestCapability("DB_MUTATE", "test.book-import-fulfillment");
function checked(file: string) {
  const rel = path.relative(root, file);
  if (!path.isAbsolute(file) || !rel || path.isAbsolute(rel) || rel.split(path.sep).includes(".."))
    throw new Error("Unsafe Book import fulfillment fixture path");
  return file;
}
const importer = (metadata = true) => new BookImporter(ctx.handle.db, {
  libraryRoot: library, importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
  preserveSource: false, authorizeWrite: testWriteAuthorizer(), extractCover: false,
  ...(metadata ? { authorizeMetadata: authorize } : {}),
});
const target = () => ({ editionId, workIdentityId: workId });
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  temp = await realpath(tmpdir());
  root = await mkdtemp(path.join(temp, "mediarr-book-import-fulfillment-"));
  library = checked(path.join(root, "library"));
  await mkdir(library);
  source = checked(path.join(root, "Author - Title.epub"));
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile("META-INF/container.xml", Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'));
  zip.addFile("content.opf", Buffer.from('<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Title</dc:title><dc:creator>Author</dc:creator><dc:language>en</dc:language><dc:identifier>urn:isbn:9780306406157</dc:identifier></metadata></package>'));
  original = zip.toBuffer();
  await writeFile(source, original);
  const books = new BookRepository(ctx.handle.db);
  const author = await books.createAuthor({ name: "Author" });
  workId = await books.addWork(author, { title: "Title" });
  editionId = await books.addEdition(workId, { kind: "ebook", isbn: "9780306406157", language: "en" });
});
afterEach(async () => {
  await ctx.cleanup();
  if (path.dirname(root) !== temp || !path.basename(root).startsWith("mediarr-book-import-fulfillment-") ||
      (await lstat(root)).isSymbolicLink() || await realpath(root) !== root) throw new Error("Unsafe Book import cleanup");
  await rm(root, { recursive: true, force: true });
});

it("retains original pinned intent after a real MOVE and failed attachment, then recovers without reimport", async () => {
  await sql`CREATE TRIGGER original_book_audit_failure BEFORE INSERT ON events
    WHEN NEW.type = 'books.import.fulfilled' BEGIN SELECT RAISE(ABORT, 'fixture original Book audit failure'); END`.execute(ctx.handle.db);
  const result = await importer().import(source, target());
  expect(result.status).toBe("failed");
  expect(result.reason).toMatch(/audit failure/);
  expect(result.importPlanId).toBeTruthy();
  const planId = result.importPlanId!;
  const intent = await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll().where("plan_id", "=", planId).executeTakeFirstOrThrow();
  expect(intent).toMatchObject({ edition_id: editionId, format: "epub", status: "pending", file_asset_id: null });
  const plan = await ctx.handle.db.selectFrom("import_plans").selectAll().where("id", "=", planId).executeTakeFirstOrThrow();
  expect(plan.status).toBe("completed");
  const journal = await ctx.handle.db.selectFrom("file_operations").selectAll().where("plan_id", "=", planId).orderBy("step_index").execute();
  expect(journal.every((step) => step.state === "done")).toBe(true);
  await expect(lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(result.targetPath!)).toEqual(original);
  expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute()).toEqual([]);
  await sql`DROP TRIGGER original_book_audit_failure`.execute(ctx.handle.db);
  const recovered = await fulfillBookImport(ctx.handle.db, planId, {
    editionId, workIdentityId: workId, libraryRoot: library,
  }, authorize);
  expect(recovered.targetPath).toBe(result.targetPath);
  expect(await ctx.handle.db.selectFrom("file_operations").selectAll().where("plan_id", "=", planId).orderBy("step_index").execute()).toEqual(journal);
  expect(await readFile(recovered.targetPath)).toEqual(original);
});

it("uses durable fulfillment during normal pinned attachment", async () => {
  const result = await importer().import(source, target());
  expect(result.status).toBe("imported");
  expect(result.importPlanId).toBeTruthy();
  const intent = await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll().executeTakeFirstOrThrow();
  expect(intent).toMatchObject({ plan_id: result.importPlanId, status: "completed", file_asset_id: result.fileAssetId });
  expect(await fulfillBookImport(ctx.handle.db, intent.plan_id, {
    editionId, workIdentityId: workId, libraryRoot: library,
  }, authorize)).toMatchObject({ fileAssetId: result.fileAssetId, targetPath: result.targetPath });
});

it("requires metadata authority before creating an intent or placing bytes", async () => {
  const result = await importer(false).import(source, target());
  expect(result.status).toBe("failed");
  expect(result.fileAssetId).toBeNull();
  expect(await readFile(source)).toEqual(original);
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual([]);
});

it("refuses source-object substitution during the initial metadata grant even for equal bytes", async () => {
  let swapped = false;
  const actual = new BookImporter(ctx.handle.db, {
    libraryRoot: library, importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false, authorizeWrite: testWriteAuthorizer(), extractCover: false,
    authorizeMetadata: async () => {
      if (!swapped) {
        swapped = true;
        await rename(checked(source), checked(path.join(root, "original.epub")));
        await writeFile(checked(source), original);
      }
      return authorize();
    },
  });
  const result = await actual.import(source, target());
  expect(swapped).toBe(true);
  expect(result.status).toBe("failed");
  expect(result.sourceChanged).toBe(true);
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
  expect(await readFile(source)).toEqual(original);
});

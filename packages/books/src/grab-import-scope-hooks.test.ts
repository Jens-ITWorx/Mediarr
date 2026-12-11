import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { importBookGrabFiles } from "./index.js";

/**
 * Ledger #218 (Partial takeover, 2026-10-29): the grab import takes optional caller-owned scope
 * hooks. Both are consulted before the File Operation Journal exists; a refusal writes nothing.
 */
let ctx: TestDbContext;
let root: string;
let sourceRoot: string;
let downloadPath: string;
let libraryRoot: string;
let editionId: string;

function makeEpub(filePath: string): string {
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from(
      `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    )
  );
  zip.addFile(
    "OEBPS/content.opf",
    Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Scoped Novel</dc:title><dc:creator>Scoped Author</dc:creator><dc:language>en</dc:language>
  </metadata>
</package>`)
  );
  zip.writeZip(filePath);
  return filePath;
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  root = mkdtempSync(path.join(tmpdir(), "mediarr-book-scope-hooks-"));
  sourceRoot = path.join(root, "sources");
  downloadPath = path.join(sourceRoot, "completed-download");
  libraryRoot = path.join(root, "book-library");
  mkdirSync(downloadPath, { recursive: true });
  mkdirSync(libraryRoot, { recursive: true });
  const books = new BookRepository(ctx.handle.db);
  const authorId = await books.createAuthor({ name: "Scoped Author" });
  const workId = await books.addWork(authorId, { title: "Scoped Novel" });
  editionId = await books.addEdition(workId, { kind: "ebook", language: "en" });
  makeEpub(path.join(downloadPath, "Scoped Novel.epub"));
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(root, { recursive: true, force: true });
});

const run = (hooks: {
  verifyTarget?: (target: string) => Promise<boolean>;
  verifyImportResources?: (refs: string[]) => Promise<boolean>;
}) =>
  importBookGrabFiles(ctx.handle.db, {
    outputPath: downloadPath,
    sourceRoot,
    resourceRef: `book-edition:${editionId}`,
    intendedFormat: "epub",
    libraryRoot,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
    preserveSource: true,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMetadata: async () => mintTestCapability("DB_MUTATE", "test.books.import.fulfill"),
    ...hooks,
  });

const journal = async () => ({
  plans: await ctx.handle.db.selectFrom("import_plans").select("id").execute(),
  steps: await ctx.handle.db.selectFrom("file_operations").select("id").execute(),
  formats: await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute(),
});

it("refuses a resource outside the caller's import scope before any journal", async () => {
  const seen: string[][] = [];
  const result = await run({
    verifyImportResources: async (refs) => {
      seen.push(refs);
      return false;
    },
  });
  expect(result.status).toBe("failed");
  expect(result.reason).toMatch(/outside the current import scope/);
  expect(seen).toEqual([[`book-edition:${editionId}`]]);
  expect(await journal()).toEqual({ plans: [], steps: [], formats: [] });
});

it("refuses a destination the caller's scope does not contain before any journal", async () => {
  const targets: string[] = [];
  const result = await run({
    verifyImportResources: async () => true,
    verifyTarget: async (target) => {
      targets.push(target);
      return false;
    },
  });
  expect(result.status).toBe("failed");
  expect(targets).toHaveLength(1);
  expect(path.resolve(targets[0]!).startsWith(path.resolve(libraryRoot))).toBe(true);
  expect(await journal()).toEqual({ plans: [], steps: [], formats: [] });
});

it("checks every journal step and imports when the scope holds", async () => {
  const before: number[] = [];
  const result = await run({
    verifyImportResources: async () => true,
    verifyTarget: async (target) => {
      before.push((await ctx.handle.db.selectFrom("import_plans").select("id").execute()).length);
      return path.resolve(target).startsWith(path.resolve(libraryRoot));
    },
  });
  expect(result.status, result.reason ?? "").toBe("imported");
  // the first check runs before the journal exists, later ones at each journal step
  expect(before[0]).toBe(0);
  expect(before.length).toBeGreaterThan(1);
  expect(readFileSync(result.importedFiles[0]!).length).toBeGreaterThan(0);
  expect((await journal()).formats).toHaveLength(1);
});

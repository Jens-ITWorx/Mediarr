import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { NamingEngine } from "@mediarr/naming";
import {
  DeletionExecutor,
  ImportExecutor,
  OwnershipGraph,
  RecycleBin,
  reconcileImportedFiles,
  type DeletionExecutionReport,
} from "@mediarr/storage";
import { testRecycler, testWriteAuthorizer } from "@mediarr/storage/testing";
import {
  BookImporter,
  detectBookFormat,
  identifyBook,
  matchBook,
  parseBookFilename,
  parseOpf,
} from "./index.js";
import { DEFAULT_EPUB_ZIP_BUDGET, EpubArchiveSafetyError, openBoundedEpubZip } from "./epub-zip.js";

/**
 * Books vertical (§33). The governing principle mirrors the rest of Mediarr: the FILE is the
 * authority. An EPUB states its own title/author/series/ISBN, and that outranks a filename guess.
 */

let ctx: TestDbContext;
let tmp: string;
const src = () => path.join(tmp, "in");
const lib = () => path.join(tmp, "books");

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-books-"));
  mkdirSync(src(), { recursive: true });
  mkdirSync(lib(), { recursive: true });
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

/** Build a real EPUB: a ZIP with the mimetype, a container pointing at an OPF, and that OPF. */
function makeEpub(
  fileName: string,
  meta: {
    title?: string;
    authors?: string[];
    language?: string;
    isbn?: string;
    date?: string;
    series?: string;
    seriesIndex?: number;
    publisher?: string;
  } = {}
): string {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    ${meta.title ? `<dc:title>${meta.title}</dc:title>` : ""}
    ${(meta.authors ?? []).map((a) => `<dc:creator>${a}</dc:creator>`).join("\n    ")}
    ${meta.language ? `<dc:language>${meta.language}</dc:language>` : ""}
    ${meta.publisher ? `<dc:publisher>${meta.publisher}</dc:publisher>` : ""}
    ${meta.isbn ? `<dc:identifier>urn:isbn:${meta.isbn}</dc:identifier>` : ""}
    ${meta.date ? `<dc:date>${meta.date}</dc:date>` : ""}
    ${meta.series ? `<meta name="calibre:series" content="${meta.series}"/>` : ""}
    ${meta.seriesIndex != null ? `<meta name="calibre:series_index" content="${meta.seriesIndex}"/>` : ""}
  </metadata>
</package>`;
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from(
      `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    )
  );
  zip.addFile("OEBPS/content.opf", Buffer.from(opf));
  const p = path.join(src(), fileName);
  zip.writeZip(p);
  return p;
}

function write(fileName: string, bytes: Buffer | string): string {
  const p = path.join(src(), fileName);
  writeFileSync(p, bytes);
  return p;
}

function writeZip(fileName: string, entries: Record<string, Buffer | string>): string {
  const zip = new AdmZip();
  for (const [entryName, bytes] of Object.entries(entries)) {
    zip.addFile(entryName, typeof bytes === "string" ? Buffer.from(bytes) : bytes);
  }
  const p = path.join(src(), fileName);
  zip.writeZip(p);
  return p;
}

const importer = (over: Partial<ConstructorParameters<typeof BookImporter>[1]> = {}) =>
  new BookImporter(ctx.handle.db, {
    libraryRoot: lib(),
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMetadata: async () => mintTestCapability("DB_MUTATE", "test.books.import.fulfill"),
    ...over,
  });

describe("format detection is by content, never by extension", () => {
  it("detects a real EPUB", async () => {
    expect(await detectBookFormat(makeEpub("book.epub", { title: "T" }))).toBe("epub");
  });

  it("detects a PDF", async () => {
    expect(await detectBookFormat(write("doc.pdf", "%PDF-1.7\nbody"))).toBe("pdf");
  });

  it("detects MOBI from its PalmDB type at offset 60", async () => {
    const buf = Buffer.alloc(80, 0);
    buf.write("BOOKMOBI", 60, "latin1");
    expect(await detectBookFormat(write("book.mobi", buf))).toBe("mobi");
  });

  it("does NOT call every ZIP an EPUB — a plain archive is a comic, not a book", async () => {
    const zip = new AdmZip();
    zip.addFile("001.jpg", Buffer.from([0xff, 0xd8, 0xff]));
    const p = path.join(src(), "Series 001.cbz");
    zip.writeZip(p);
    expect(await detectBookFormat(p)).toBe("cbz");
  });

  it("reports an unrecognised container rather than guessing", async () => {
    expect(await detectBookFormat(write("weird.epub", "not an archive at all"))).toBe("unknown");
  });

  it("flags an extension that contradicts the content", async () => {
    const truth = await identifyBook(write("Novel.epub", "%PDF-1.7\nactually a pdf"));
    expect(truth.format).toBe("pdf");
    expect(truth.extensionMismatch).toBe(true);
    expect(truth.warning).toMatch(/claims epub.*content is pdf/i);
  });
});

describe("EPUB ZIP decompression budgets", () => {
  it("rejects a crafted high-ratio EPUB before reading any metadata entry", async () => {
    const p = writeZip("ratio-bomb.epub", {
      mimetype: "application/epub+zip",
      "META-INF/container.xml": "<container/>",
      "OEBPS/repeated.xhtml": Buffer.alloc(512 * 1024, 0x41),
    });

    await expect(openBoundedEpubZip(p)).rejects.toMatchObject({
      name: "EpubArchiveSafetyError",
      code: "EPUB_ARCHIVE_UNSAFE",
    });
    expect(await detectBookFormat(p)).toBe("unknown");
  });

  it("rejects encrypted entries using the runtime ZIP flags", async () => {
    const p = writeZip("encrypted-entry.epub", {
      mimetype: "application/epub+zip",
      "META-INF/container.xml": "<container/>",
    });
    const bytes = readFileSync(p);
    for (let offset = 0; offset <= bytes.byteLength - 10; offset += 1) {
      const signature = bytes.readUInt32LE(offset);
      if (signature === 0x04034b50) {
        bytes.writeUInt16LE(bytes.readUInt16LE(offset + 6) | 0x1, offset + 6);
      } else if (signature === 0x02014b50) {
        bytes.writeUInt16LE(bytes.readUInt16LE(offset + 8) | 0x1, offset + 8);
      }
    }
    writeFileSync(p, bytes);

    await expect(openBoundedEpubZip(p)).rejects.toThrow(/encrypted/i);
  });

  it("rejects an oversized expanded entry before decompression", async () => {
    const p = writeZip("oversized-entry.epub", {
      mimetype: "application/epub+zip",
      "OEBPS/content.opf": Buffer.alloc(65, 0x42),
    });
    const budget = {
      ...DEFAULT_EPUB_ZIP_BUDGET,
      maxEntryExpandedBytes: 64,
      maxTotalExpandedBytes: 1024,
      compressionRatioFloorBytes: 1024,
    };

    await expect(openBoundedEpubZip(p, budget)).rejects.toBeInstanceOf(EpubArchiveSafetyError);
    await expect(openBoundedEpubZip(p, budget)).rejects.toThrow(/per-entry limit 64/i);
  });

  it("enforces entry-count and aggregate-expanded-size limits", async () => {
    const p = writeZip("many-entries.epub", {
      mimetype: "application/epub+zip",
      "one.txt": Buffer.alloc(20, 1),
      "two.txt": Buffer.alloc(20, 2),
    });
    await expect(
      openBoundedEpubZip(p, {
        ...DEFAULT_EPUB_ZIP_BUDGET,
        maxEntries: 2,
        compressionRatioFloorBytes: 1024,
      })
    ).rejects.toThrow(/ZIP entries/i);
    await expect(
      openBoundedEpubZip(p, {
        ...DEFAULT_EPUB_ZIP_BUDGET,
        maxEntryExpandedBytes: 1024,
        maxTotalExpandedBytes: 50,
        compressionRatioFloorBytes: 1024,
      })
    ).rejects.toThrow(/in total/i);
  });
});

describe("EPUB metadata is read from the file itself", () => {
  it("extracts title, authors, language, publisher, ISBN, year and series", async () => {
    const p = makeEpub("whatever.epub", {
      title: "The Long Way to a Small Angry Planet",
      authors: ["Becky Chambers"],
      language: "EN",
      publisher: "Hodder",
      isbn: "9781473619814",
      date: "2015-08-18",
      series: "Wayfarers",
      seriesIndex: 1,
    });
    const truth = await identifyBook(p);
    expect(truth).toMatchObject({
      format: "epub",
      title: "The Long Way to a Small Angry Planet",
      language: "en",
      publisher: "Hodder",
      isbn: "9781473619814",
      publishedYear: 2015,
      series: "Wayfarers",
      seriesPosition: 1,
    });
    expect(truth.authors).toEqual(["Becky Chambers"]);
  });

  it("handles multiple creators", async () => {
    const truth = await identifyBook(
      makeEpub("x.epub", { title: "Good Omens", authors: ["Terry Pratchett", "Neil Gaiman"] })
    );
    expect(truth.authors).toEqual(["Terry Pratchett", "Neil Gaiman"]);
  });

  it("normalizes a urn:isbn identifier and ignores non-ISBN identifiers", () => {
    const parsed = parseOpf(
      `<package><metadata><dc:identifier>uuid:1234-5678</dc:identifier><dc:identifier>urn:isbn:978-1-4736-1981-4</dc:identifier></metadata></package>`
    );
    expect(parsed.isbn).toBe("9781473619814");
  });

  it("reads EPUB3 belongs-to-collection series metadata", () => {
    const parsed = parseOpf(
      `<package><metadata><dc:title>T</dc:title><meta property="belongs-to-collection">Discworld</meta><meta property="group-position">5</meta></metadata></package>`
    );
    expect(parsed.series).toBe("Discworld");
    expect(parsed.seriesPosition).toBe(5);
  });

  it("returns a warning instead of throwing on a corrupt EPUB", async () => {
    const zip = new AdmZip();
    zip.addFile("mimetype", Buffer.from("application/epub+zip"));
    const p = path.join(src(), "empty.epub");
    zip.writeZip(p);
    const truth = await identifyBook(p);
    expect(truth.format).toBe("epub");
    expect(truth.warning).toMatch(/OPF/i);
  });

  it("reports a PDF's real container without inventing metadata for it", async () => {
    const truth = await identifyBook(write("Author - Title.pdf", "%PDF-1.7\nbody"));
    expect(truth.format).toBe("pdf");
    expect(truth.title).toBeNull();
    expect(truth.authors).toEqual([]);
  });
});

describe("filename parsing fills gaps the file cannot", () => {
  it("parses Author - Title", () => {
    expect(parseBookFilename("Becky Chambers - A Closed and Common Orbit.epub")).toMatchObject({
      author: "Becky Chambers",
      title: "A Closed and Common Orbit",
    });
  });

  it("parses Author - Series NN - Title", () => {
    expect(parseBookFilename("Terry Pratchett - Discworld 05 - Sourcery.epub")).toMatchObject({
      author: "Terry Pratchett",
      series: "Discworld",
      seriesPosition: 5,
      title: "Sourcery",
    });
  });

  it("extracts a year and strips release noise", () => {
    const parsed = parseBookFilename("Author Name - Some Title (2015) [retail].epub");
    expect(parsed.year).toBe(2015);
    expect(parsed.title).toBe("Some Title");
  });

  it("preserves punctuation in spaced names and never treats a numeric title as publication evidence", () => {
    expect(parseBookFilename("J.K. Rowling - Mr. Mercedes.pdf")).toMatchObject({ author: "J.K. Rowling", title: "Mr. Mercedes", year: null });
    expect(parseBookFilename("George Orwell - 1984.epub")).toMatchObject({ author: "George Orwell", title: "1984", year: null });
    expect(parseBookFilename("J.K.Rowling.-.A.Book.(2015).epub")).toMatchObject({ author: "J K Rowling", title: "A Book", year: 2015 });
  });

  it("falls back to the whole stem when there is no separator", () => {
    expect(parseBookFilename("SomeBook.epub")).toMatchObject({ author: null, title: "SomeBook" });
  });
});

describe("matching prefers file truth over the filename", () => {
  it("uses embedded metadata even when the filename says something else", async () => {
    const truth = await identifyBook(
      makeEpub("Wrong Author - Wrong Title.epub", {
        title: "Real Title",
        authors: ["Real Author"],
        isbn: "9781473619814",
      })
    );
    const match = matchBook(truth)!;
    expect(match.title).toBe("Real Title");
    expect(match.author).toBe("Real Author");
    expect(match.evidence.map((e) => e.signal)).toContain("embedded-title");
    expect(match.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it("falls back to the filename with LOWER confidence when the file says nothing", async () => {
    const truth = await identifyBook(write("Terry Pratchett - Mort.pdf", "%PDF-1.7\n"));
    const match = matchBook(truth)!;
    expect(match.author).toBe("Terry Pratchett");
    expect(match.title).toBe("Mort");
    expect(match.evidence.map((e) => e.signal)).toContain("filename-author");
    expect(match.confidence).toBeLessThan(0.6);
  });

  it("penalises an extension/content mismatch", async () => {
    const honest = matchBook(await identifyBook(write("A - B.pdf", "%PDF-1.7\n")))!;
    const lying = matchBook(await identifyBook(write("A - B.epub", "%PDF-1.7\n")))!;
    expect(lying.confidence).toBeLessThan(honest.confidence);
  });
});

describe("journaled import into the canonical graph", () => {
  it("reuses unique punctuation-equivalent book identities and canonical folder spelling", async () => {
    const db = ctx.handle.db, books = new BookRepository(db);
    const authorId = await books.createAuthor({ name: "J.K. Rowling" });
    const workId = await books.addWork(authorId, { title: "Mr. Mercedes" });
    const first = await importer().import(makeEpub("named.epub", { title: "Mr Mercedes", authors: ["J K Rowling"] }));
    expect(first.status, first.reason ?? undefined).toBe("imported");
    expect(first.targetPath).toContain("J.K. Rowling");
    expect(first.targetPath).toContain("Mr. Mercedes");
    expect((await db.selectFrom("book_editions").select("work_identity_id").execute())[0]?.work_identity_id).toBe(workId);
    const next = await importer().import(makeEpub("next.epub", { title: "New Book", authors: ["j k rowling"] }));
    expect(next.status, next.reason ?? undefined).toBe("imported");
    expect(next.targetPath).toContain("J.K. Rowling");
    expect(await db.selectFrom("authors").select("identity_id").execute()).toHaveLength(1);
    expect(await db.selectFrom("works").select("identity_id").execute()).toHaveLength(2);
  });

  it("refuses normalization-equivalent author/Work identities instead of choosing an exact raw-name first hit", async () => {
    const books = new BookRepository(ctx.handle.db);
    await books.addWork(await books.createAuthor({ name: "J.K. Rowling" }), { title: "Mr. Mercedes" });
    await books.addWork(await books.createAuthor({ name: "J K Rowling" }), { title: "Mr Mercedes" });
    const source = makeEpub("ambiguous.epub", { title: "Mr. Mercedes", authors: ["J.K. Rowling"] });
    const result = await importer().import(source);
    expect(result.status).toBe("rejected");
    expect(result.reason).toMatch(/ambiguous/);
    expect(existsSync(source)).toBe(true);
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
  });
  it("imports an identified EPUB, names it, and attaches it to Author -> Work -> Edition", async () => {
    const source = makeEpub("anything.epub", {
      title: "Sourcery",
      authors: ["Terry Pratchett"],
      series: "Discworld",
      seriesIndex: 5,
      language: "en",
      isbn: "9780552131070",
    });

    const result = await importer().import(source);
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.targetPath).toContain("Terry Pratchett");
    expect(existsSync(result.targetPath!)).toBe(true);
    // a move consumed the source, as the policy asked
    expect(existsSync(source)).toBe(false);

    const author = await ctx.handle.db.selectFrom("authors").selectAll().executeTakeFirst();
    expect(author!.name).toBe("Terry Pratchett");
    const work = await ctx.handle.db.selectFrom("works").selectAll().executeTakeFirst();
    expect(work).toMatchObject({ title: "Sourcery", series_name: "Discworld", series_position: 5 });
    const edition = await ctx.handle.db.selectFrom("book_editions").selectAll().executeTakeFirst();
    expect(edition).toMatchObject({ kind: "ebook", isbn: "9780552131070", language: "en" });
    const asset = await ctx.handle.db
      .selectFrom("edition_format_assets")
      .selectAll()
      .executeTakeFirst();
    expect(asset).toMatchObject({ edition_id: edition!.id, format: "epub" });
  });

  it.each(["present", "in_progress", "missing"] as const)(
    "checks the post-placement edition binding contract with a %s canonical asset",
    async (state) => {
      const source = makeEpub("binding.epub", {
        title: "Binding Book",
        authors: ["Binding Author"],
      });
      const bytes = readFileSync(source);
      const named = new NamingEngine().book({
        author: "Binding Author",
        title: "Binding Book",
        extension: ".epub",
      });
      const targetPath = path.join(lib(), ...named.folders, named.fileName);
      const files = new FileAssetRepository(ctx.handle.db);
      const bin = new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"));
      const deletion = new DeletionExecutor(
        ctx.handle.db,
        new OwnershipGraph(ctx.handle.db),
        testRecycler(bin)
      );
      let releaseRecycle!: () => void;
      const recycleReleased = new Promise<void>((resolve) => {
        releaseRecycle = resolve;
      });
      let signalRecycle!: () => void;
      const recycleStarted = new Promise<void>((resolve) => {
        signalRecycle = resolve;
      });
      let deletionRun: Promise<DeletionExecutionReport> | undefined;
      let bindingWitness: { assetId: string; missingSince: string | null } | undefined;

      const realRecycle = bin.recycleFile.bind(bin);
      const recycleBoundary = vi.spyOn(bin, "recycleFile").mockImplementation(async (...args) => {
        signalRecycle();
        if (state === "in_progress") await recycleReleased;
        return realRecycle(...args);
      });
      const realExecute = ImportExecutor.prototype.execute;
      // Intervene after real placement, before the importer's final SQL transaction owns the connection.
      const importBoundary = vi
        .spyOn(ImportExecutor.prototype, "execute")
        .mockImplementation(async function (
          this: ImportExecutor,
          ...args: Parameters<ImportExecutor["execute"]>
        ) {
          const report = await realExecute.apply(this, args);
          expect(report.status).toBe("completed");
          await reconcileImportedFiles(ctx.handle.db, args[0]);
          const asset = await files.getByPath(targetPath);
          expect(asset).toBeDefined();
          expect(asset!.missing_since).toBeNull();
          expect(readFileSync(targetPath)).toEqual(bytes);
          expect(existsSync(source)).toBe(false);
          const placement = await ctx.handle.db
            .selectFrom("file_operations")
            .selectAll()
            .where("kind", "=", "place")
            .where("target_path", "=", targetPath)
            .executeTakeFirstOrThrow();
          expect(placement.state).toBe("done");
          expect(
            await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute()
          ).toEqual([]);

          if (state !== "present") {
            const plan = await deletion.createPlan({
              resourceRef: "book-import:binding-contract",
              files: [{ id: asset!.id, path: targetPath }],
              correlationId: "books-binding-contract",
            });
            expect(plan.files).toHaveLength(1);
            expect(plan.files[0]!.action).toBe("recycle");
            deletionRun = deletion.execute(plan.id, "synthetic book binding race");
            if (state === "in_progress") {
              await Promise.race([
                recycleStarted,
                deletionRun.then(() => {
                  throw new Error("Deletion ended before the recycle barrier");
                }),
              ]);
              const operation = await ctx.handle.db
                .selectFrom("file_operations")
                .selectAll()
                .where("plan_id", "=", plan.id)
                .where("kind", "=", "recycle")
                .executeTakeFirstOrThrow();
              expect(operation).toMatchObject({ state: "in_progress", source_path: targetPath });
              expect(readFileSync(targetPath)).toEqual(bytes);
            } else {
              expect(await deletionRun).toMatchObject({
                status: "completed",
                recycledFiles: [targetPath],
              });
              expect(existsSync(targetPath)).toBe(false);
              const recycled = await ctx.handle.db
                .selectFrom("recycle_items")
                .selectAll()
                .where("original_path", "=", targetPath)
                .executeTakeFirstOrThrow();
              expect(readFileSync(recycled.recycle_path)).toEqual(bytes);
            }
          }
          const current = await files.get(asset!.id);
          expect(current).toBeDefined();
          if (state === "missing") expect(current!.missing_since).not.toBeNull();
          else expect(current!.missing_since).toBeNull();
          bindingWitness = { assetId: asset!.id, missingSince: current!.missing_since };
          return report;
        });

      try {
        const result = await importer({ extractCover: false }).import(source);
        expect(importBoundary).toHaveBeenCalledTimes(1);
        expect(
          bindingWitness,
          "the actual journal/reconciliation binding window must be reached"
        ).toBeDefined();
        expect(result.targetPath).toBe(targetPath);
        const links = await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute();
        if (state === "present") {
          expect(result.status, result.reason ?? "").toBe("imported");
          expect(result.fileAssetId).toBe(bindingWitness!.assetId);
          const edition = await ctx.handle.db
            .selectFrom("book_editions")
            .select("id")
            .executeTakeFirstOrThrow();
          expect(links).toEqual([
            expect.objectContaining({
              edition_id: edition.id,
              file_asset_id: bindingWitness!.assetId,
              format: "epub",
            }),
          ]);
          expect(readFileSync(targetPath)).toEqual(bytes);
          expect(recycleBoundary).not.toHaveBeenCalled();
        } else {
          expect({ status: result.status, fileAssetId: result.fileAssetId, links }).toEqual({
            status: "failed",
            fileAssetId: null,
            links: [],
          });
          expect(await ctx.handle.db.selectFrom("book_editions").selectAll().execute()).toEqual([]);
          expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toEqual([]);
          expect(await ctx.handle.db.selectFrom("authors").selectAll().execute()).toEqual([]);
        }
      } finally {
        releaseRecycle();
        try {
          if (deletionRun) {
            expect(await deletionRun).toMatchObject({
              status: "completed",
              recycledFiles: [targetPath],
            });
            expect(existsSync(targetPath)).toBe(false);
            const recycled = await ctx.handle.db
              .selectFrom("recycle_items")
              .select("recycle_path")
              .where("original_path", "=", targetPath)
              .executeTakeFirstOrThrow();
            expect(readFileSync(recycled.recycle_path)).toEqual(bytes);
          }
        } finally {
          importBoundary.mockRestore();
          recycleBoundary.mockRestore();
        }
      }
    }
  );

  it("reuses an existing author across different works instead of duplicating the identity", async () => {
    const first = await importer().import(
      makeEpub("a.epub", { title: "Mort", authors: ["Terry Pratchett"] })
    );
    const second = await importer().import(
      makeEpub("b.epub", { title: "Sourcery", authors: ["Terry Pratchett"] })
    );
    expect(first.status, first.reason ?? "").toBe("imported");
    expect(second.status, second.reason ?? "").toBe("imported");
    expect(await ctx.handle.db.selectFrom("authors").selectAll().execute()).toHaveLength(1);
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(2);
  });

  it("does NOT clobber an already-imported book, and records no phantom edition for the refusal", async () => {
    const first = await importer().import(
      makeEpub("a.epub", { title: "Mort", authors: ["Terry Pratchett"] })
    );
    expect(first.status).toBe("imported");
    const bytesBefore = statSync(first.targetPath!).size;

    // the same book again resolves to the same target path
    const again = await importer().import(
      makeEpub("b.epub", { title: "Mort", authors: ["Terry Pratchett"] })
    );
    expect(again.status).not.toBe("imported");
    // the already-imported file is untouched, and no second edition was invented for a failed import
    expect(statSync(first.targetPath!).size).toBe(bytesBefore);
    expect(await ctx.handle.db.selectFrom("book_editions").selectAll().execute()).toHaveLength(1);
  });

  it("REJECTS a comic archive rather than filing it under an author", async () => {
    const zip = new AdmZip();
    zip.addFile("001.jpg", Buffer.from([0xff, 0xd8, 0xff]));
    const p = path.join(src(), "Series 001.cbz");
    zip.writeZip(p);
    const result = await importer().import(p);
    expect(result.status).toBe("rejected");
    expect(result.reason).toMatch(/comic/i);
    expect(existsSync(p)).toBe(true); // untouched
  });

  it("REJECTS an unidentifiable container", async () => {
    const result = await importer().import(write("mystery.epub", "just some text"));
    expect(result.status).toBe("rejected");
    expect(result.reason).toMatch(/unrecognised/i);
  });

  it("REJECTS an extension/content mismatch before creating a journal or canonical identity", async () => {
    const source = makeEpub("Wrong Author - Wrong Title.pdf", {
      title: "Real Title",
      authors: ["Real Author"],
      isbn: "9780547773742",
    });
    const result = await importer().import(source);

    expect(result.status).toBe("rejected");
    expect(result.reason).toMatch(/claims pdf.*content is epub/i);
    expect(existsSync(source)).toBe(true);
    expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("authors").selectAll().execute()).toEqual([]);
  });

  it("fences a reviewed target and strategy before any filesystem effect", async () => {
    const source = makeEpub("An Author - A Book.epub", {
      title: "A Book",
      authors: ["An Author"],
    });
    const wrongTarget = path.join(lib(), "Somebody Else", "Different.epub");
    const result = await importer().import(source, {
      expectedTargetPath: wrongTarget,
      expectedFormat: "epub",
      expectedStrategy: "copy",
    });

    expect(result.status).toBe("rejected");
    expect(result.reason).toMatch(/canonical target changed since review/i);
    expect(existsSync(source)).toBe(true);
    expect(existsSync(wrongTarget)).toBe(false);
    expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  });

  it("fences reviewed source content before a book journal or canonical effect", async () => {
    const source = makeEpub("Digest Author - Digest Book.epub", {
      title: "Digest Book",
      authors: ["Digest Author"],
    });
    const result = await importer().import(source, {
      expectedSourceContentSha256: "0".repeat(64),
    });

    expect(result.status).toBe("failed");
    expect(result.sourceChanged).toBe(true);
    expect(result.reason).toMatch(/reviewed SHA-256/i);
    expect(existsSync(source)).toBe(true);
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("authors").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toEqual([]);
  });

  it("REJECTS a low-confidence identification for manual review instead of guessing", async () => {
    // a PDF with no parseable author is not enough to file a book
    const result = await importer().import(write("SomeRandomName.pdf", "%PDF-1.7\n"));
    expect(result.status).toBe("rejected");
    expect(result.reason).toMatch(/author|confidence/i);
    expect(await ctx.handle.db.selectFrom("authors").selectAll().execute()).toEqual([]);
  });

  it("imports a filename-only book when the operator lowers the confidence bar", async () => {
    const result = await importer({ minConfidence: 0.3 }).import(
      write("Terry Pratchett - Guards Guards.pdf", "%PDF-1.7\n")
    );
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.candidate!.author).toBe("Terry Pratchett");
  });

  it("attaches to an EXISTING edition when the caller supplies one", async () => {
    const { BookRepository } = await import("@mediarr/domain");
    const repo = new BookRepository(ctx.handle.db);
    const authorId = await repo.createAuthor({ name: "Becky Chambers" });
    const workId = await repo.addWork(authorId, { title: "Record of a Spaceborn Few" });
    const editionId = await repo.addEdition(workId, { kind: "ebook" });

    const result = await importer().import(
      makeEpub("x.epub", { title: "Record of a Spaceborn Few", authors: ["Becky Chambers"] }),
      { editionId }
    );
    expect(result.status, result.reason ?? "").toBe("imported");
    // no duplicate identity was created
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(1);
    const assets = await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute();
    expect(assets).toHaveLength(1);
    expect(assets[0]!.edition_id).toBe(editionId);
  });

  it("preserves the source when the policy says so (seeding-safe)", async () => {
    const source = makeEpub("keep.epub", { title: "Kept", authors: ["An Author"] });
    const result = await importer({
      preserveSource: true,
      importPolicy: { preferHardlink: true, allowReflink: true, allowMove: false },
    }).import(source);
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(existsSync(source)).toBe(true);
    expect(existsSync(result.targetPath!)).toBe(true);
  });
});

describe("cover art is only used when the file DECLARES it", () => {
  /** An EPUB whose OPF declares its cover (EPUB3 properties or EPUB2 meta). */
  function epubWithCover(
    fileName: string,
    mode: "epub3" | "epub2" | "undeclared" | "none"
  ): string {
    const items: string[] = [];
    const metas: string[] = [];
    if (mode === "epub3") {
      items.push(
        `<item id="c" href="images/cover.jpg" media-type="image/jpeg" properties="cover-image"/>`
      );
    } else if (mode === "epub2") {
      items.push(`<item id="c" href="images/cover.jpg" media-type="image/jpeg"/>`);
      metas.push(`<meta name="cover" content="c"/>`);
    } else if (mode === "undeclared") {
      items.push(`<item id="logo" href="images/publisher-logo.jpg" media-type="image/jpeg"/>`);
      items.push(`<item id="ad" href="images/advert.png" media-type="image/png"/>`);
    }
    const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:title>Covered</dc:title><dc:creator>An Author</dc:creator>${metas.join("")}</metadata>
<manifest>${items.join("")}</manifest></package>`;
    const zip = new AdmZip();
    zip.addFile("mimetype", Buffer.from("application/epub+zip"));
    zip.addFile(
      "META-INF/container.xml",
      Buffer.from(
        `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
      )
    );
    zip.addFile("OEBPS/content.opf", Buffer.from(opf));
    if (mode === "epub3" || mode === "epub2") {
      zip.addFile("OEBPS/images/cover.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    }
    if (mode === "undeclared") {
      zip.addFile("OEBPS/images/publisher-logo.jpg", Buffer.from([0xff, 0xd8, 0xff]));
      zip.addFile("OEBPS/images/advert.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }
    const p = path.join(src(), fileName);
    zip.writeZip(p);
    return p;
  }

  function epubWithCraftedCover(
    fileName: string,
    href: string,
    declaredMediaType: string,
    bytes: Buffer
  ): string {
    const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:title>Crafted</dc:title><dc:creator>An Author</dc:creator></metadata>
<manifest><item id="c" href="${href}" media-type="${declaredMediaType}" properties="cover-image"/></manifest></package>`;
    return writeZip(fileName, {
      mimetype: "application/epub+zip",
      "META-INF/container.xml": `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
      "OEBPS/content.opf": opf,
      [`OEBPS/${href}`]: bytes,
    });
  }

  it("extracts an EPUB3 cover declared with properties=cover-image", async () => {
    const { extractEpubCover } = await import("./cover.js");
    const { cover, evidence } = await extractEpubCover(epubWithCover("a.epub", "epub3"));
    expect(evidence.declared).toBe(true);
    expect(cover!.source).toBe("embedded-epub");
    expect(cover!.origin).toContain("cover.jpg");
    expect(cover!.mediaType).toBe("image/jpeg");
    expect(cover!.bytes.byteLength).toBeGreaterThan(0);
  });

  it('extracts an EPUB2 cover declared via <meta name="cover">', async () => {
    const { extractEpubCover } = await import("./cover.js");
    const { cover, evidence } = await extractEpubCover(epubWithCover("b.epub", "epub2"));
    expect(evidence.declared).toBe(true);
    expect(cover!.origin).toContain("cover.jpg");
  });

  it("REFUSES to promote an undeclared image to cover art, and says why", async () => {
    const { extractEpubCover } = await import("./cover.js");
    const { cover, evidence } = await extractEpubCover(epubWithCover("c.epub", "undeclared"));
    // a publisher logo or an advert is not a cover just because it is the first image present
    expect(cover).toBeNull();
    expect(evidence.declared).toBe(false);
    expect(evidence.reason).toMatch(/declares no cover/i);
    expect(evidence.undeclaredImages).toEqual(
      expect.arrayContaining(["images/publisher-logo.jpg", "images/advert.png"])
    );
  });

  it("reports an honest absence when the EPUB has no images at all", async () => {
    const { extractEpubCover } = await import("./cover.js");
    const { cover, evidence } = await extractEpubCover(epubWithCover("d.epub", "none"));
    expect(cover).toBeNull();
    expect(evidence.reason).toMatch(/no images/i);
  });

  it("does not throw on a non-EPUB or corrupt file", async () => {
    const { extractEpubCover } = await import("./cover.js");
    const { cover, evidence } = await extractEpubCover(write("broken.epub", "not a zip"));
    expect(cover).toBeNull();
    expect(evidence.reason).toBeTruthy();
  });

  it("ignores an archive-controlled suffix and derives a fixed extension from image magic", async () => {
    const { extractEpubCover, writeCover } = await import("./cover.js");
    const { cover, evidence } = await extractEpubCover(
      epubWithCraftedCover(
        "suffix.epub",
        "images/run-me.php",
        "image/svg+xml",
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
      )
    );

    expect(evidence.declared).toBe(true);
    expect(cover).toMatchObject({ extension: ".jpg", mediaType: "image/jpeg" });
    const written = await writeCover(path.join(lib(), "book.epub"), cover!);
    expect(written).toBe(path.join(lib(), "cover.jpg"));
    expect(existsSync(path.join(lib(), "cover.php"))).toBe(false);
  });

  it("rejects declared cover content whose bytes are not a supported raster image", async () => {
    const { extractEpubCover } = await import("./cover.js");
    const { cover, evidence } = await extractEpubCover(
      epubWithCraftedCover(
        "content.epub",
        "images/payload.jpg",
        "image/jpeg",
        Buffer.from("<?php echo 'owned'; ?>")
      )
    );

    expect(cover).toBeNull();
    expect(evidence).toMatchObject({ declared: true });
    expect(evidence.reason).toMatch(/not a supported JPEG, PNG, GIF, or WebP/i);
  });

  it("fails closed and leaves an existing cover byte-for-byte unchanged", async () => {
    const { extractEpubCover, writeCover, CoverCollisionError } = await import("./cover.js");
    const { cover } = await extractEpubCover(
      epubWithCraftedCover(
        "collision.epub",
        "images/cover.jpeg",
        "image/jpeg",
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7])
      )
    );
    const existingPath = path.join(lib(), "cover.jpg");
    const sentinel = Buffer.from("operator-curated-cover");
    writeFileSync(existingPath, sentinel);

    await expect(writeCover(path.join(lib(), "book.epub"), cover!)).rejects.toBeInstanceOf(
      CoverCollisionError
    );
    expect(readFileSync(existingPath)).toEqual(sentinel);
    expect(readdirSync(lib()).filter((name) => name.startsWith(".mediarr-cover-"))).toEqual([]);
  });

  it("keeps a successful book attachment when optional cover persistence collides", async () => {
    const source = epubWithCraftedCover(
      "import-collision.epub",
      "images/cover.jpg",
      "image/jpeg",
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6])
    );
    const named = new NamingEngine().book({
      author: "An Author",
      title: "Crafted",
      extension: ".epub",
    });
    const targetPath = path.join(lib(), ...named.folders, named.fileName);
    const existingCover = path.join(path.dirname(targetPath), "cover.jpg");
    mkdirSync(path.dirname(targetPath), { recursive: true });
    const sentinel = Buffer.from("operator-curated-cover");
    writeFileSync(existingCover, sentinel);

    const result = await importer().import(source);

    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.cover?.path).toBeNull();
    expect(result.cover?.evidence.reason).toMatch(/refusing to replace existing cover/i);
    expect(readFileSync(existingCover)).toEqual(sentinel);
    expect(
      await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute()
    ).toHaveLength(1);
  });

  it("writes the declared cover beside the imported book and records its provenance", async () => {
    const source = epubWithCover("import-me.epub", "epub3");
    const result = await importer().import(source);
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.cover!.evidence.declared).toBe(true);
    expect(result.cover!.path).toMatch(/cover\.jpg$/);
    expect(existsSync(result.cover!.path!)).toBe(true);

    const row = await ctx.handle.db
      .selectFrom("metadata_fields")
      .selectAll()
      .where("field", "=", "cover")
      .executeTakeFirst();
    // provenance names the archive entry it came from, not a generic source
    expect(row!.source_provider).toMatch(/^epub:/);
  });

  it("still imports a book whose EPUB declares no cover", async () => {
    const result = await importer().import(epubWithCover("no-cover.epub", "undeclared"));
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.cover!.path).toBeNull();
  });
});

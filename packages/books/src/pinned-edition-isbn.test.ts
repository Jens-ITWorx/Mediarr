import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, IdentityRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { BookImporter, importBookGrabFiles } from "./index.js";

const PINNED_ISBN = "9780441013593";
const CONFLICTING_ISBN = "9780593099322";
const INVALID_ISBN = "9780593099323";
const TITLE = "Dune";
const AUTHOR = "Frank Herbert";

let ctx: TestDbContext;
let root: string;
let sourceRoot: string;
let downloadPath: string;
let libraryRoot: string;
let editionId: string;
let workIdentityId: string;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  root = mkdtempSync(path.join(tmpdir(), "mediarr-pinned-edition-isbn-"));
  sourceRoot = path.join(root, "sources");
  downloadPath = path.join(sourceRoot, "completed-download");
  libraryRoot = path.join(root, "book-library");
  mkdirSync(sourceRoot, { recursive: true });
  mkdirSync(downloadPath, { recursive: true });
  mkdirSync(libraryRoot, { recursive: true });

  const books = new BookRepository(ctx.handle.db);
  const identities = new IdentityRepository(ctx.handle.db);
  const authorId = await books.createAuthor({ name: AUTHOR });
  workIdentityId = await books.addWork(authorId, { title: TITLE });
  editionId = await books.addEdition(workIdentityId, {
    kind: "ebook",
    isbn: PINNED_ISBN,
    language: "en",
  });
  await identities.setExternalAlias(workIdentityId, {
    provider: "synthetic-isbn-test",
    namespace: "work",
    value: "PINNED-ISBN-TEST-WORK",
    confidence: 1,
  });
  await identities.addTitleAlias(workIdentityId, "Dune synthetic translated alias", {
    language: "nl",
    type: "translated",
  });
  await ctx.handle.db
    .insertInto("book_format_targets")
    .values({
      id: randomUUID(),
      work_identity_id: workIdentityId,
      edition_id: editionId,
      format: "epub",
      requirement: "required",
      monitored: 1,
      state: "wanted",
      fulfilled_asset_id: null,
      last_evaluated_at: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
});

afterEach(async () => {
  await ctx.cleanup();
  rmSync(root, { recursive: true, force: true });
});

/** Build a real synthetic EPUB: ZIP structure, mimetype, container and OPF identifier. */
function makeEpub(filePath: string, isbn?: string): string {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${TITLE}</dc:title>
    <dc:creator>${AUTHOR}</dc:creator>
    <dc:language>en</dc:language>
    ${isbn ? `<dc:identifier>urn:isbn:${isbn}</dc:identifier>` : ""}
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
  zip.writeZip(filePath);
  return filePath;
}

function treeSnapshot(
  directory: string
): Array<{ kind: "dir" | "file"; path: string; sha256?: string }> {
  const rows: Array<{ kind: "dir" | "file"; path: string; sha256?: string }> = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const absolute = path.join(current, entry.name);
      const relative = path.relative(directory, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        rows.push({ kind: "dir", path: relative });
        walk(absolute);
      } else if (entry.isFile()) {
        rows.push({
          kind: "file",
          path: relative,
          sha256: createHash("sha256").update(readFileSync(absolute)).digest("hex"),
        });
      } else {
        rows.push({
          kind: "file",
          path: relative,
          sha256: `unsupported:${lstatSync(absolute).mode}`,
        });
      }
    }
  };
  walk(directory);
  return rows;
}

async function databaseSnapshot() {
  const db = ctx.handle.db;
  return {
    identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
    authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
    works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
    editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
    aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
    conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
    titleAliases: await db.selectFrom("title_aliases").selectAll().orderBy("id").execute(),
    targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
    metadata: await db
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
    fileAssets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
    physicalFiles: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
    ownershipClaims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
    formatMappings: await db
      .selectFrom("edition_format_assets")
      .selectAll()
      .orderBy("edition_id")
      .orderBy("file_asset_id")
      .execute(),
    importPlans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
    fileOperations: await db
      .selectFrom("file_operations")
      .selectAll()
      .orderBy("plan_id")
      .orderBy("step_index")
      .execute(),
  };
}

describe("pinned ISBN final SQL admission", () => {
  const importer = (db: Db = ctx.handle.db) =>
    new BookImporter(db, {
      libraryRoot,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: true,
      extractCover: false,
      authorizeWrite: testWriteAuthorizer(),
      authorizeMetadata: async () => mintTestCapability("DB_MUTATE", "test.books.import.fulfill"),
    });

  it("refuses pinned filesystem effects inside an already open SQL transaction", async () => {
    const source = makeEpub(path.join(sourceRoot, "caller-transaction.epub"), PINNED_ISBN);
    const bytes = readFileSync(source);
    const before = await databaseSnapshot();
    const result = await ctx.handle.db
      .transaction()
      .execute((trx) => importer(trx).import(source, { editionId, workIdentityId }));
    expect(result.status, result.reason ?? "").toBe("rejected");
    expect(result.reason).toMatch(/transaction/i);
    expect(await databaseSnapshot()).toEqual(before);
    expect(readFileSync(source)).toEqual(bytes);
    expect(treeSnapshot(libraryRoot)).toEqual([]);
  });

  it("refuses an unavailable ISBN guard before journal or filesystem effects", async () => {
    const source = makeEpub(path.join(sourceRoot, "missing-guard.epub"), PINNED_ISBN);
    const bytes = readFileSync(source);
    await ctx.handle.db.deleteFrom("book_isbn_write_guard").execute();
    const before = await databaseSnapshot();
    const result = await importer().import(source, { editionId, workIdentityId });
    expect(result.status, result.reason ?? "").toBe("failed");
    expect(result.reason).toMatch(/guard.*unavailable/i);
    expect(await databaseSnapshot()).toEqual(before);
    expect(readFileSync(source)).toEqual(bytes);
    expect(treeSnapshot(libraryRoot)).toEqual([]);
  });

  it("rolls back binding and inventory when ISBN drifts during attachment, retaining placed bytes and journal", async () => {
    const source = makeEpub(path.join(sourceRoot, "attachment-drift.epub"), PINNED_ISBN);
    const bytes = readFileSync(source);
    await sql
      .raw(
        `create trigger pinned_isbn_attachment_drift after insert on edition_format_assets
      begin update book_editions set isbn = '${CONFLICTING_ISBN}' where id = '${editionId}'; end`
      )
      .execute(ctx.handle.db);
    const before = await databaseSnapshot();
    const result = await importer().import(source, { editionId, workIdentityId });
    expect(result.status, result.reason ?? "").toBe("failed");
    expect(result.conflicts?.map((row) => row.code)).toContain("EDITION_AMBIGUOUS");
    expect(result.fileAssetId).toBeNull();
    const after = await databaseSnapshot();
    const { importPlans, fileOperations, ...metadata } = after;
    const {
      importPlans: _beforePlans,
      fileOperations: _beforeOperations,
      ...beforeMetadata
    } = before;
    expect(metadata).toEqual(beforeMetadata);
    expect(importPlans).toHaveLength(1);
    expect(importPlans[0]?.status).toBe("completed");
    expect(fileOperations.some((row) => row.kind === "place" && row.state === "done")).toBe(true);
    expect(readFileSync(source)).toEqual(bytes);
    expect(readFileSync(result.targetPath!)).toEqual(bytes);
  });
});

function importer() {
  return new BookImporter(ctx.handle.db, {
    libraryRoot,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMetadata: async () => mintTestCapability("DB_MUTATE", "test.books.import.fulfill"),
    extractCover: false,
  });
}

describe("ISBN safety for explicitly pinned ebook Editions", () => {
  it("rejects a direct import whose embedded ISBN conflicts with the pinned Edition before effects", async () => {
    const source = makeEpub(
      path.join(sourceRoot, "synthetic-conflicting-isbn.epub"),
      CONFLICTING_ISBN
    );
    const sourceSha = createHash("sha256").update(readFileSync(source)).digest("hex");
    const before = await databaseSnapshot();
    const libraryBefore = treeSnapshot(libraryRoot);

    const result = await importer().import(source, { editionId });
    const after = {
      status: result.status,
      sourceExists: existsSync(source),
      sourceSha256: existsSync(source)
        ? createHash("sha256").update(readFileSync(source)).digest("hex")
        : null,
      library: treeSnapshot(libraryRoot),
      database: await databaseSnapshot(),
    };
    expect(after, "conflicting ISBN must refuse before journal, filesystem or DB effects").toEqual({
      status: "rejected",
      sourceExists: true,
      sourceSha256: sourceSha,
      library: libraryBefore,
      database: before,
    });
    expect(result.reason).toMatch(/ISBN/i);
    expect(result.conflicts?.map((conflict) => conflict.code)).toContain("ISBN_CONFLICT");
  });

  it("accepts the matching pinned ISBN as a positive control", async () => {
    const source = makeEpub(path.join(sourceRoot, "synthetic-matching-isbn.epub"), PINNED_ISBN);
    const sourceBytes = readFileSync(source);

    const result = await importer().import(source, { editionId });

    expect(result.status, result.reason ?? "").toBe("imported");
    expect(existsSync(result.targetPath!)).toBe(true);
    expect(readFileSync(result.targetPath!)).toEqual(sourceBytes);
    expect(await ctx.handle.db.selectFrom("book_editions").selectAll().execute()).toHaveLength(1);
    const mappings = await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute();
    expect(mappings).toHaveLength(1);
    expect(mappings[0]).toMatchObject({ edition_id: editionId, format: "epub" });
  });

  it("accepts an equivalent valid ISBN-10 for the pinned ISBN-13 Edition", async () => {
    const source = makeEpub(path.join(sourceRoot, "synthetic-matching-isbn10.epub"), "0441013597");

    const result = await importer().import(source, { editionId });

    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.truth?.isbn).toBe("0441013597");
    expect(existsSync(result.targetPath!)).toBe(true);
    expect((result.conflicts ?? []).map((conflict) => conflict.code)).not.toContain("ISBN_INVALID");
    expect((result.conflicts ?? []).map((conflict) => conflict.code)).not.toContain(
      "ISBN_CONFLICT"
    );
    const mappings = await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute();
    expect(mappings).toHaveLength(1);
    expect(mappings[0]).toMatchObject({ edition_id: editionId, format: "epub" });
  });

  it("accepts an EPUB with no stated ISBN for a valid explicitly pinned Edition", async () => {
    const source = makeEpub(path.join(sourceRoot, "synthetic-no-isbn.epub"));
    const sourceBytes = readFileSync(source);

    const result = await importer().import(source, { editionId });

    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.truth?.isbn).toBeNull();
    expect(readFileSync(result.targetPath!)).toEqual(sourceBytes);
    expect(
      await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute()
    ).toHaveLength(1);
  });

  it.each([
    { label: "file", targetIsbn: PINNED_ISBN, fileIsbn: INVALID_ISBN },
    { label: "target", targetIsbn: INVALID_ISBN, fileIsbn: PINNED_ISBN },
    { label: "truncated-file", targetIsbn: PINNED_ISBN, fileIsbn: "978044101359" },
    { label: "suffixed-file", targetIsbn: PINNED_ISBN, fileIsbn: "9780441013593-9" },
  ])(
    "refuses a malformed stated $label ISBN without import effects",
    async ({ targetIsbn, fileIsbn }) => {
      await ctx.handle.db
        .updateTable("book_editions")
        .set({ isbn: targetIsbn })
        .where("id", "=", editionId)
        .execute();
      const source = makeEpub(
        path.join(sourceRoot, `synthetic-invalid-${targetIsbn}.epub`),
        fileIsbn
      );
      const sourceSha = createHash("sha256").update(readFileSync(source)).digest("hex");
      const before = await databaseSnapshot();
      const libraryBefore = treeSnapshot(libraryRoot);

      const result = await importer().import(source, { editionId });

      expect(result.status).toBe("rejected");
      expect(result.conflicts?.map((conflict) => conflict.code)).toContain("ISBN_INVALID");
      expect({
        sourceExists: existsSync(source),
        sourceSha256: createHash("sha256").update(readFileSync(source)).digest("hex"),
        library: treeSnapshot(libraryRoot),
        database: await databaseSnapshot(),
      }).toEqual({
        sourceExists: true,
        sourceSha256: sourceSha,
        library: libraryBefore,
        database: before,
      });
    }
  );

  it("refuses a pinned non-ebook Edition before creating any import state", async () => {
    const audioEditionId = await new BookRepository(ctx.handle.db).addEdition(workIdentityId, {
      kind: "audiobook",
    });
    // Legacy ambiguous evidence must remain testable without bypassing the new writer by accident.
    await ctx.handle.db
      .updateTable("book_editions")
      .set({ isbn: PINNED_ISBN })
      .where("id", "=", audioEditionId)
      .execute();
    const source = makeEpub(
      path.join(sourceRoot, "synthetic-wrong-edition-kind.epub"),
      PINNED_ISBN
    );
    const sourceSha = createHash("sha256").update(readFileSync(source)).digest("hex");
    const before = await databaseSnapshot();
    const libraryBefore = treeSnapshot(libraryRoot);

    const result = await importer().import(source, {
      editionId: audioEditionId,
      workIdentityId,
    });

    expect(result.status).toBe("rejected");
    expect(result.conflicts?.map((conflict) => conflict.code)).toContain("EDITION_AMBIGUOUS");
    expect({
      sourceExists: existsSync(source),
      sourceSha256: createHash("sha256").update(readFileSync(source)).digest("hex"),
      library: treeSnapshot(libraryRoot),
      database: await databaseSnapshot(),
    }).toEqual({
      sourceExists: true,
      sourceSha256: sourceSha,
      library: libraryBefore,
      database: before,
    });
  });

  it("refuses a valid ebook Edition bound to a different Work before import effects", async () => {
    const books = new BookRepository(ctx.handle.db);
    const otherAuthorId = await books.createAuthor({ name: "Synthetic Other Author" });
    const otherWorkId = await books.addWork(otherAuthorId, { title: TITLE });
    const otherEditionId = await books.addEdition(otherWorkId, {
      kind: "ebook",
    });
    await ctx.handle.db
      .updateTable("book_editions")
      .set({ isbn: PINNED_ISBN })
      .where("id", "=", otherEditionId)
      .execute();
    const source = makeEpub(
      path.join(sourceRoot, "synthetic-wrong-edition-work.epub"),
      PINNED_ISBN
    );
    const sourceSha = createHash("sha256").update(readFileSync(source)).digest("hex");
    const before = await databaseSnapshot();
    const libraryBefore = treeSnapshot(libraryRoot);

    const result = await importer().import(source, {
      editionId: otherEditionId,
      workIdentityId,
    });

    expect(result.status).toBe("rejected");
    expect(result.conflicts?.map((conflict) => conflict.code)).toContain("EDITION_AMBIGUOUS");
    expect({
      sourceExists: existsSync(source),
      sourceSha256: createHash("sha256").update(readFileSync(source)).digest("hex"),
      library: treeSnapshot(libraryRoot),
      database: await databaseSnapshot(),
    }).toEqual({
      sourceExists: true,
      sourceSha256: sourceSha,
      library: libraryBefore,
      database: before,
    });
  });

  it("stops a grab when the pinned ISBN changes inside write authorization", async () => {
    const source = makeEpub(
      path.join(downloadPath, "synthetic-late-isbn-change.epub"),
      PINNED_ISBN
    );
    const sourceBytes = readFileSync(source);
    const before = await databaseSnapshot();
    const libraryBefore = treeSnapshot(libraryRoot);
    const grantWrite = testWriteAuthorizer();
    let enrichmentCalls = 0;
    let mutated = false;

    const result = await importBookGrabFiles(ctx.handle.db, {
      outputPath: downloadPath,
      sourceRoot,
      resourceRef: `book-edition:${editionId}`,
      intendedFormat: "epub",
      libraryRoot,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
      authorizeMetadata: async () => mintTestCapability("DB_MUTATE", "test.books.import.fulfill"),
      authorizeWrite: async () => {
        await ctx.handle.db
          .updateTable("book_editions")
          .set({ isbn: CONFLICTING_ISBN })
          .where("id", "=", editionId)
          .execute();
        mutated = true;
        return grantWrite();
      },
      enqueueEnrichment: async () => {
        enrichmentCalls += 1;
      },
    });

    expect(mutated).toBe(true);
    expect(result.status).toBe("failed");
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("EDITION_AMBIGUOUS");
    expect(result.importedFiles).toEqual([]);
    expect(enrichmentCalls).toBe(0);
    expect(existsSync(source)).toBe(true);
    expect(readFileSync(source)).toEqual(sourceBytes);
    expect(treeSnapshot(libraryRoot)).toEqual(libraryBefore);

    const after = await databaseSnapshot();
    expect(after.identities).toEqual(before.identities);
    expect(after.authors).toEqual(before.authors);
    expect(after.works).toEqual(before.works);
    expect(after.aliases).toEqual(before.aliases);
    expect(after.conflicts).toEqual(before.conflicts);
    expect(after.titleAliases).toEqual(before.titleAliases);
    expect(after.metadata).toEqual(before.metadata);
    expect(after.candidates).toEqual(before.candidates);
    expect(after.fileAssets).toEqual([]);
    expect(after.physicalFiles).toEqual([]);
    expect(after.ownershipClaims).toEqual([]);
    expect(after.formatMappings).toEqual([]);
    expect(after.targets).toEqual(before.targets);
    expect(after.editions).toEqual(
      before.editions.map((edition) =>
        edition.id === editionId ? { ...edition, isbn: CONFLICTING_ISBN } : edition
      )
    );
    expect(after.importPlans).toHaveLength(1);
    expect(after.importPlans[0]?.status).toBe("needs_review");
    expect(after.fileOperations.length).toBeGreaterThan(0);
    expect(after.fileOperations.every((operation) => operation.state !== "done")).toBe(true);
  });

  it("rejects a completed-grab payload with a conflicting embedded ISBN before effects or enrichment", async () => {
    const source = makeEpub(
      path.join(downloadPath, "synthetic-conflicting-grab.epub"),
      CONFLICTING_ISBN
    );
    const sourceSha = createHash("sha256").update(readFileSync(source)).digest("hex");
    const before = await databaseSnapshot();
    const libraryBefore = treeSnapshot(libraryRoot);
    let enrichmentCalls = 0;

    const result = await importBookGrabFiles(ctx.handle.db, {
      outputPath: downloadPath,
      sourceRoot,
      resourceRef: `book-edition:${editionId}`,
      intendedFormat: "epub",
      libraryRoot,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
      authorizeWrite: testWriteAuthorizer(),
      authorizeMetadata: async () => mintTestCapability("DB_MUTATE", "test.books.import.fulfill"),
      enqueueEnrichment: async () => {
        enrichmentCalls += 1;
      },
    });
    const after = {
      status: result.status,
      sourceExists: existsSync(source),
      sourceSha256: existsSync(source)
        ? createHash("sha256").update(readFileSync(source)).digest("hex")
        : null,
      library: treeSnapshot(libraryRoot),
      database: await databaseSnapshot(),
      enrichmentCalls,
    };
    expect(
      after,
      "conflicting grab ISBN must stop before journal, graph or enrichment effects"
    ).toEqual({
      status: "failed",
      sourceExists: true,
      sourceSha256: sourceSha,
      library: libraryBefore,
      database: before,
      enrichmentCalls: 0,
    });
    expect(result.reason).toMatch(/ISBN/i);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("ISBN_CONFLICT");
  });
});

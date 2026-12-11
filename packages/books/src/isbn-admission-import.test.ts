import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import { BookRepository } from "@mediarr/domain";
import { AudiobookRepository } from "../../audiobooks/src/repository.js";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { ImportExecutor } from "@mediarr/storage";
import { BookImporter } from "./import.js";
import { canonicalBookIsbn } from "./isbn.js";

describe.each(await testDialects())("un-pinned Book ISBN admission [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let folder: string;
  let library: string;
  let source: string;
  const tempRoot = path.resolve(tmpdir());
  const prefix = "mediarr-book-isbn-admission-";
  const isbn10 = "0306406152";
  const isbn13 = "9780306406157";

  beforeEach(async () => {
    ctx = await create();
    folder = await mkdtemp(path.join(tempRoot, prefix));
    library = path.join(folder, "library");
    await mkdir(library);
    source = path.join(folder, "download.epub");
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
      Buffer.from(
        `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>New import Work</dc:title><dc:creator>New import author</dc:creator><dc:language>en</dc:language><dc:identifier>urn:isbn:${isbn10}</dc:identifier></metadata></package>`
      )
    );
    zip.writeZip(source);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.cleanup();
    if (folder) {
      const resolved = path.resolve(folder);
      if (path.dirname(resolved) !== tempRoot || !path.basename(resolved).startsWith(prefix))
        throw new Error("Unsafe Book ISBN import fixture cleanup");
      await rm(resolved, { recursive: true, force: true });
    }
  });
  const importer = (db: Db = ctx.handle.db) =>
    new BookImporter(db, {
      libraryRoot: library,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: true,
      authorizeWrite: testWriteAuthorizer(),
      extractCover: false,
    });
  async function snapshot() {
    const db = ctx.handle.db;
    return {
      identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
      authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
      works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
      books: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
      audio: await db.selectFrom("audiobook_editions").selectAll().orderBy("identity_id").execute(),
      aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
      conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
      titleAliases: await db.selectFrom("title_aliases").selectAll().orderBy("id").execute(),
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
      assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      physical: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
      claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
      mappings: await db
        .selectFrom("edition_format_assets")
        .selectAll()
        .orderBy("edition_id")
        .orderBy("file_asset_id")
        .execute(),
      plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
      steps: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
    };
  }

  it.each(["book", "audio"] as const)(
    "rejects a known %s-owned equivalent ISBN before journal or file effects",
    async (kind) => {
      const books = new BookRepository(ctx.handle.db);
      const author = await books.createAuthor({ name: "Existing ISBN owner author" });
      const work = await books.addWork(author, { title: "Existing ISBN owner Work" });
      if (kind === "book") await books.addEdition(work, { kind: "ebook", isbn: isbn13 });
      else
        await new AudiobookRepository(ctx.handle.db).createEdition({
          workIdentityId: work,
          isbn: isbn13,
          narrators: ["Existing narrator"],
        });
      const before = await snapshot();
      const original = await readFile(source);
      const result = await importer().import(source);
      expect(canonicalBookIsbn(result.truth?.isbn)).toBe(isbn13);
      expect(result.status, result.reason ?? undefined).toBe("rejected");
      expect(result.reason).toMatch(/ISBN/i);
      expect(result.fileAssetId).toBeNull();
      expect(await snapshot()).toEqual(before);
      expect(await readFile(source)).toEqual(original);
      expect(await readdir(library)).toEqual([]);
    }
  );

  it("still imports a novel valid ISBN through the existing journal and retains the source", async () => {
    const original = await readFile(source);
    const result = await importer().import(source);
    expect(result.status, result.reason ?? undefined).toBe("imported");
    expect(result.fileAssetId).not.toBeNull();
    expect(await readFile(source)).toEqual(original);
    expect(await readFile(result.targetPath!)).toEqual(original);
    const rows = await snapshot();
    expect(rows.books).toHaveLength(1);
    expect(canonicalBookIsbn(rows.books[0]!.isbn)).toBe(isbn13);
    expect(rows.mappings).toEqual([
      expect.objectContaining({ edition_id: rows.books[0]!.id, file_asset_id: result.fileAssetId }),
    ]);
    expect(rows.plans).toHaveLength(1);
    expect(rows.plans[0]!.status).toBe("completed");
  });

  it("refuses un-pinned filesystem effects inside a caller-owned SQL transaction", async () => {
    const before = await snapshot();
    const original = await readFile(source);
    const result = await ctx.handle.db.transaction().execute((trx) => importer(trx).import(source));
    expect(result.status, result.reason ?? undefined).toBe("rejected");
    expect(result.reason).toMatch(/transaction/i);
    expect(await snapshot()).toEqual(before);
    expect(await readFile(source)).toEqual(original);
    expect(await readdir(library)).toEqual([]);
  });

  it("retains the completed journal artifact but rolls back provisional metadata on a late ISBN collision", async () => {
    const original = await readFile(source);
    const execute = ImportExecutor.prototype.execute;
    let late: Awaited<ReturnType<typeof snapshot>> | undefined;
    vi.spyOn(ImportExecutor.prototype, "execute").mockImplementation(async function (
      this: ImportExecutor,
      ...args: Parameters<ImportExecutor["execute"]>
    ) {
      const result = await execute.apply(this, args);
      if (result.status === "completed" && !late) {
        const books = new BookRepository(ctx.handle.db);
        const author = await books.createAuthor({ name: "Late legitimate owner" });
        const work = await books.addWork(author, { title: "Late legitimate Work" });
        await books.addEdition(work, { kind: "ebook", isbn: isbn13 });
        late = await snapshot();
      }
      return result;
    });
    const result = await importer().import(source);
    expect(late).toBeDefined();
    expect(result.status, result.reason ?? undefined).toBe("failed");
    expect(result.reason).toMatch(/ISBN/i);
    expect(result.fileAssetId).toBeNull();
    expect(await snapshot()).toEqual(late);
    expect(late!.plans).toHaveLength(1);
    expect(late!.plans[0]!.status).toBe("completed");
    expect(late!.assets).toEqual([]);
    expect(late!.mappings).toEqual([]);
    expect(await readFile(source)).toEqual(original);
    expect(await readFile(result.targetPath!)).toEqual(original);
  });

  it("rolls back every provisional SQL row on attachment failure after reconciliation while retaining the real journal artifact", async () => {
    const original = await readFile(source);
    const db = ctx.handle.db;
    const ready = `exists (
      select 1 from file_assets asset
      join book_editions edition on edition.id = NEW.edition_id
      join works work on work.identity_id = edition.work_identity_id
      join authors author on author.identity_id = work.author_identity_id
      join media_identities wi on wi.id = work.identity_id and wi.kind = 'work'
      join media_identities ai on ai.id = author.identity_id and ai.kind = 'author'
      where asset.id = NEW.file_asset_id and asset.missing_since is null
        and edition.isbn = '0306406152'
    )`;
    if (name === "sqlite") {
      await sql
        .raw(
          `create trigger book_isbn_attachment_fault before insert on edition_format_assets
        begin select case when ${ready}
          then raise(abort, 'synthetic attachment failure after provisioning')
          else raise(abort, 'attachment fault reached before provisioning') end; end`
        )
        .execute(db);
    } else {
      await sql
        .raw(
          `create function book_isbn_attachment_fault() returns trigger language plpgsql as $$
        begin
          if ${ready} then raise exception 'synthetic attachment failure after provisioning';
          else raise exception 'attachment fault reached before provisioning'; end if;
          return NEW;
        end $$`
        )
        .execute(db);
      await sql
        .raw(
          `create trigger book_isbn_attachment_fault before insert on edition_format_assets
        for each row execute function book_isbn_attachment_fault()`
        )
        .execute(db);
    }
    const execute = ImportExecutor.prototype.execute;
    let placed: Awaited<ReturnType<typeof snapshot>> | undefined;
    vi.spyOn(ImportExecutor.prototype, "execute").mockImplementation(async function (
      this: ImportExecutor,
      ...args: Parameters<ImportExecutor["execute"]>
    ) {
      const report = await execute.apply(this, args);
      expect(report.status).toBe("completed");
      placed = await snapshot();
      expect(placed.assets).toEqual([]);
      expect(placed.identities).toEqual([]);
      expect(placed.authors).toEqual([]);
      expect(placed.works).toEqual([]);
      expect(placed.books).toEqual([]);
      expect(placed.mappings).toEqual([]);
      return report;
    });

    const result = await importer().import(source);
    expect(placed).toBeDefined();
    expect(result.status, result.reason ?? undefined).toBe("failed");
    expect(result.reason).toContain("synthetic attachment failure after provisioning");
    expect(result.fileAssetId).toBeNull();
    expect(await snapshot()).toEqual(placed);
    expect(placed!.plans).toHaveLength(1);
    expect(placed!.plans[0]!.status).toBe("completed");
    expect(placed!.steps.some((step) => step.kind === "place" && step.state === "done")).toBe(true);
    expect(await readFile(source)).toEqual(original);
    expect(await readFile(result.targetPath!)).toEqual(original);
  });
});

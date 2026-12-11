import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import AdmZip from "adm-zip";
import { afterEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { BookRepository, FileAssetRepository, RootFolderRepository } from "@mediarr/domain";
import { MigrationExecution } from "./services/migrationExecution.js";
import {
  captureMigrationDiscoveryScope,
  captureMigrationScope,
  resolveMigrationScopeResource,
} from "./services/migrationScope.js";
import { createRuntime } from "./services/runtime.js";

/**
 * Master TODO 218 / 2026-10-29 owner decision 2: Partial takeover of reviewed Book and Audiobook
 * editions. The single registered root must be the configured library root; an edition that already
 * has the intended copy keeps it and nothing is replaced.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function makeEpub(filePath: string): void {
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
}

async function fixture() {
  const ctx = await createSqliteTestDb();
  const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-book-scope-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });
  const db = ctx.handle.db;
  // the runtime's configured Book library root is <dataDir>/media/books
  const bookRoot = path.join(tmp, "media", "books");
  const audiobookRoot = path.join(tmp, "media", "audiobooks");
  const strayRoot = path.join(tmp, "elsewhere-books");
  for (const dir of [bookRoot, audiobookRoot, strayRoot]) mkdirSync(dir, { recursive: true });
  const roots = new RootFolderRepository(db);
  const bookRootId = await roots.create({ domain: "book", path: bookRoot, label: "Books" });
  const strayRootId = await roots.create({ domain: "book", path: strayRoot, label: "Stray" });
  const audiobookRootId = await roots.create({
    domain: "audiobook",
    path: audiobookRoot,
    label: "Audiobooks",
  });
  const books = new BookRepository(db);
  const authorId = await books.createAuthor({ name: "Scoped Author" });
  const workId = await books.addWork(authorId, { title: "Scoped Novel" });
  const editionId = await books.addEdition(workId, { kind: "ebook", language: "en" });
  await db.updateTable("book_editions").set({ monitored: 1 }).where("id", "=", editionId).execute();
  // a real media identity backs every audiobook edition
  const audiobookId = await new AudiobookRepository(db).createEdition({ workIdentityId: workId });
  await db
    .updateTable("audiobook_editions")
    .set({ monitored: 1 })
    .where("identity_id", "=", audiobookId)
    .execute();
  const configuredLibraryRoots = { book: bookRoot, audiobook: audiobookRoot };
  const bookRef = `book-edition:${editionId}`;
  const audiobookRef = `audiobook-edition:${audiobookId}`;
  return {
    db,
    tmp,
    bookRoot,
    audiobookRoot,
    bookRootId,
    strayRootId,
    audiobookRootId,
    workId,
    editionId,
    audiobookId,
    bookRef,
    audiobookRef,
    configuredLibraryRoots,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function enterPartial(f: Fixture, domain: "book" | "audiobook" = "book") {
  const scope = await captureMigrationScope(
    f.db,
    domain === "book"
      ? {
          version: 3,
          domain: "book",
          rootFolderIds: [f.bookRootId],
          selections: [{ resourceRef: f.bookRef, slotKey: "epub" }],
        }
      : {
          version: 3,
          domain: "audiobook",
          rootFolderIds: [f.audiobookRootId],
          selections: [{ resourceRef: f.audiobookRef, slotKey: "audiobook" }],
        },
    { configuredLibraryRoots: f.configuredLibraryRoots }
  );
  await f.db
    .insertInto("app_settings")
    .values([
      {
        key: "migration.takeover.state",
        value: JSON.stringify({ mode: "partial", version: 1, scope }),
        updated_at: nowIso(),
      },
    ])
    .execute();
  await f.db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({
      value: (eb) => eb.ref("excluded.value"),
      updated_at: (eb) => eb.ref("excluded.updated_at"),
    }))
    .execute();
  return scope;
}

async function bookGrab(f: Fixture) {
  const now = nowIso();
  const grabId = randomUUID();
  const clientId = randomUUID();
  const downloads = path.join(f.tmp, "downloads", "Scoped.Novel.EPUB");
  mkdirSync(downloads, { recursive: true });
  makeEpub(path.join(downloads, "Scoped Novel.epub"));
  await f.db
    .insertInto("download_clients")
    .values({
      id: clientId,
      name: "Fixture",
      kind: "fixture",
      enabled: 1,
      priority: 0,
      host: "localhost",
      port: 1,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: JSON.stringify({
        pathMappings: [
          {
            remotePrefix: path.join(f.tmp, "downloads"),
            localPrefix: path.join(f.tmp, "downloads"),
          },
        ],
      }),
      created_at: now,
      updated_at: now,
    })
    .execute();
  await f.db
    .insertInto("grabs")
    .values({
      id: grabId,
      release_title: "Scoped.Novel.EPUB",
      resource_ref: f.bookRef,
      indexer_id: null,
      download_client_id: clientId,
      external_client_job_id: grabId,
      status: "completed",
      grabbed_at: now,
      completed_at: now,
      import_plan_id: null,
      correlation_id: grabId,
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: downloads,
      representation_slot: "epub",
      representation_slot_key: "epub",
      idempotency_key: grabId,
    })
    .execute();
  return { grabId, downloads };
}

const runtimeFor = (f: Fixture) => {
  const runtime = createRuntime(f.db, {
    dataDir: f.tmp,
    libraryRoots: { movie: path.join(f.tmp, "movies"), series: path.join(f.tmp, "series") },
  });
  cleanups.push(async () => runtime.stop());
  return runtime;
};

it("pins one monitored edition and format under v3, only in the configured library root", async () => {
  const f = await fixture();
  const scope = await enterPartial(f);
  expect(scope.version).toBe(3);
  expect(scope.resourcePins).toEqual([
    expect.objectContaining({
      resourceRef: f.bookRef,
      domain: "book",
      slotKey: "epub",
      format: "epub",
      editionId: f.editionId,
      rootFolderId: f.bookRootId,
    }),
  ]);
  const capture = (rootFolderIds: string[], extra: object = {}) =>
    captureMigrationScope(
      f.db,
      {
        version: 3,
        domain: "book",
        rootFolderIds,
        selections: [{ resourceRef: f.bookRef, slotKey: "epub" }],
        ...extra,
      },
      { configuredLibraryRoots: f.configuredLibraryRoots }
    );
  // decision 2: a registered Book root that is not the configured library root is refused
  await expect(capture([f.strayRootId])).rejects.toThrow(/not the configured library root/);
  await expect(capture([f.bookRootId, f.strayRootId])).rejects.toThrow(/exactly one/);
  await expect(
    captureMigrationScope(f.db, {
      version: 3,
      domain: "book",
      rootFolderIds: [f.bookRootId],
      selections: [{ resourceRef: f.bookRef, slotKey: "epub" }],
    })
  ).rejects.toThrow(/not the configured library root/);
  await expect(capture([f.bookRootId], { version: 2 })).rejects.toThrow(/version 3/);
  // works are never Partial units; formats must be explicit and known
  await expect(
    captureMigrationScope(
      f.db,
      {
        version: 3,
        domain: "book",
        rootFolderIds: [f.bookRootId],
        selections: [{ resourceRef: `book-work:${f.workId}`, slotKey: "epub" }],
      },
      { configuredLibraryRoots: f.configuredLibraryRoots }
    )
  ).rejects.toThrow(/not a reviewable Partial unit/);
  await expect(
    captureMigrationScope(
      f.db,
      {
        version: 3,
        domain: "book",
        rootFolderIds: [f.bookRootId],
        selections: [{ resourceRef: f.bookRef, slotKey: "cbz" }],
      },
      { configuredLibraryRoots: f.configuredLibraryRoots }
    )
  ).rejects.toThrow(/intended book format/);
  // discovery scopes grant nothing by themselves
  const discovery = await captureMigrationDiscoveryScope(f.db, "book", [f.bookRootId], {
    configuredLibraryRoots: f.configuredLibraryRoots,
  });
  await expect(resolveMigrationScopeResource(f.db, discovery, f.bookRef, "epub")).rejects.toThrow(
    /outside the reviewed selection/
  );
});

it("goes stale when the edition is unmonitored or the root is remounted after review", async () => {
  const f = await fixture();
  const scope = await enterPartial(f);
  await f.db
    .updateTable("book_editions")
    .set({ monitored: 0 })
    .where("id", "=", f.editionId)
    .execute();
  await expect(resolveMigrationScopeResource(f.db, scope, f.bookRef, "epub")).rejects.toThrow(
    /unmonitored/
  );
  await f.db
    .updateTable("book_editions")
    .set({ monitored: 1 })
    .where("id", "=", f.editionId)
    .execute();
  expect((await resolveMigrationScopeResource(f.db, scope, f.bookRef, "EPUB")).format).toBe("epub");
  await expect(resolveMigrationScopeResource(f.db, scope, f.bookRef, "pdf")).rejects.toThrow(
    /outside the reviewed selection/
  );
  renameSync(f.bookRoot, `${f.bookRoot}-old`);
  mkdirSync(f.bookRoot);
  await expect(resolveMigrationScopeResource(f.db, scope, f.bookRef, "epub")).rejects.toThrow(
    /remounted after review/
  );
});

it("admits search and import only for the pinned edition and never destructive operations", async () => {
  const f = await fixture();
  await enterPartial(f);
  const execution = new MigrationExecution(f.db);
  await execution.runJob(
    "acquire.search",
    { resourceRef: f.bookRef, representationSlot: "epub" },
    async () => {
      expect(await execution.allows("download.add", "acquire")).toBe(true);
      expect(await execution.allows("books.organize", "destructive")).toBe(false);
      expect(await execution.allowsDispatch(f.bookRef, "epub", "Scoped Novel EPUB")).toBe(true);
      expect(await execution.allowsDispatch(f.bookRef, "pdf", "Scoped Novel PDF")).toBe(false);
    }
  );
  await expect(
    execution.runJob(
      "acquire.search",
      { resourceRef: `book-work:${f.workId}`, representationSlot: "epub" },
      async () => true
    )
  ).rejects.toThrow();
  await expect(
    execution.runJob("books.organize", { workIdentityId: f.workId }, async () => true)
  ).rejects.toThrow();
  const { grabId } = await bookGrab(f);
  await execution.runJob("import.grab", { grabId }, async () => {
    expect(await execution.allows("books.import.fulfill", "mutate")).toBe(true);
    expect(await execution.allowsImportResources([f.bookRef])).toBe(true);
    expect(await execution.allowsImportResources([`book-work:${f.workId}`])).toBe(false);
    expect(await execution.verifyTarget(path.join(f.bookRoot, "Author", "x.epub"))).toBe(true);
    expect(await execution.verifyTarget(path.join(f.tmp, "elsewhere-books", "x.epub"))).toBe(false);
  });
});

it("imports the pinned edition into the configured root through the scope hooks", async () => {
  const f = await fixture();
  await enterPartial(f);
  const { grabId } = await bookGrab(f);
  const runtime = runtimeFor(f);
  const result = await runtime.migrationExecution.runJob("import.grab", { grabId }, () =>
    runtime.orchestrator.importCompleted(grabId, { allowDestructive: false })
  );
  expect(result.status, JSON.stringify(result)).toBe("imported");
  expect(path.resolve(result.importedFiles[0]!).startsWith(path.resolve(f.bookRoot))).toBe(true);
  const operations = await f.db.selectFrom("file_operations").selectAll().execute();
  expect(operations.some((op) => op.kind === "recycle" || op.kind === "unlink")).toBe(false);
});

it("keeps an existing copy of the intended format: no search, no import, evidence recorded", async () => {
  const f = await fixture();
  await enterPartial(f);
  const existingPath = path.join(f.bookRoot, "Scoped Author", "Scoped Novel.epub");
  mkdirSync(path.dirname(existingPath), { recursive: true });
  writeFileSync(existingPath, "existing book bytes");
  const asset = await new FileAssetRepository(f.db).upsertByPath({
    path: existingPath,
    sizeBytes: 19,
    mtime: nowIso(),
  });
  await f.db
    .insertInto("edition_format_assets")
    .values({ edition_id: f.editionId, file_asset_id: asset.id, format: "epub", part_number: null })
    .execute();
  const execution = new MigrationExecution(f.db);
  await expect(
    execution.runJob(
      "acquire.search",
      { resourceRef: f.bookRef, representationSlot: "epub" },
      async () => true
    )
  ).rejects.toThrow(/kept existing/);
  const { grabId, downloads } = await bookGrab(f);
  const runtime = runtimeFor(f);
  const result = await runtime.migrationExecution.runJob("import.grab", { grabId }, () =>
    runtime.orchestrator.importCompleted(grabId, { allowDestructive: false })
  );
  expect(result.status).toBe("failed");
  expect(result.reason).toMatch(/kept existing/);
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toHaveLength(0);
  expect(existsSync(path.join(downloads, "Scoped Novel.epub"))).toBe(true);
  const kept = await f.db
    .selectFrom("events")
    .select("type")
    .where("type", "=", "import.existing_kept")
    .execute();
  expect(kept).toHaveLength(1);
  expect(await f.db.selectFrom("edition_format_assets").select("file_asset_id").execute()).toEqual([
    { file_asset_id: asset.id },
  ]);
});

it("audiobook editions: pinned under v3, existing copies kept and representation wishes denied", async () => {
  const f = await fixture();
  const scope = await enterPartial(f, "audiobook");
  expect(scope.resourcePins![0]).toMatchObject({
    resourceRef: f.audiobookRef,
    domain: "audiobook",
    slotKey: "audiobook",
    editionId: f.audiobookId,
  });
  const execution = new MigrationExecution(f.db);
  // an audiobook search carries no representation slot; the unit's canonical slot applies
  await execution.runJob("acquire.search", { resourceRef: f.audiobookRef }, async () => {
    expect(await execution.allowsDispatch(f.audiobookRef, null, "Scoped Novel Audiobook")).toBe(
      true
    );
  });
  const now = nowIso();
  await f.db
    .insertInto("audiobook_representation_wishes")
    .values({
      id: randomUUID(),
      edition_identity_id: f.audiobookId,
      purpose: "upgrade",
      audio_target: null,
      label: "Upgrade",
      source_representation_id: null,
      status: "wanted",
      representation_id: null,
      reason: null,
      created_by: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await expect(
    execution.runJob("acquire.search", { resourceRef: f.audiobookRef }, async () => true)
  ).rejects.toThrow(/representation wishes/);
  await f.db.deleteFrom("audiobook_representation_wishes").execute();
  await f.db
    .insertInto("audiobook_representations")
    .values({
      id: randomUUID(),
      edition_identity_id: f.audiobookId,
      kind: "single-file",
      container: "m4b",
      quality: null,
      source: "acquired",
      total_duration_seconds: 3600,
      part_count: 1,
      is_default: 1,
      status: "filled",
      provenance: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await expect(
    execution.runJob("acquire.search", { resourceRef: f.audiobookRef }, async () => true)
  ).rejects.toThrow(/kept existing/);
  expect(await execution.keepsExistingCopy(f.audiobookRef, null, true)).toBe(true);
  // an unmonitored edition is stale
  await f.db
    .updateTable("audiobook_editions")
    .set({ monitored: 0 })
    .where("identity_id", "=", f.audiobookId)
    .execute();
  await expect(resolveMigrationScopeResource(f.db, scope, f.audiobookRef, null)).rejects.toThrow(
    /unmonitored/
  );
});

it("never counts a copy placed by the same grab's own import as an existing copy", async () => {
  const f = await fixture();
  await enterPartial(f, "book");
  const execution = new MigrationExecution(f.db);
  const now = nowIso();
  const grab = { id: randomUUID(), correlationId: randomUUID(), importPlanId: null };
  const planId = randomUUID();
  await f.db
    .insertInto("import_plans")
    .values({
      id: planId,
      status: "completed",
      plan: "{}",
      correlation_id: grab.correlationId,
      created_at: now,
      updated_at: now,
      completed_at: null,
      error: null,
      op_count: 1,
    })
    .execute();
  const ownPath = path.join(f.bookRoot, "own.epub");
  writeFileSync(ownPath, "own");
  const own = await new FileAssetRepository(f.db).upsertByPath({
    path: ownPath,
    sizeBytes: 3,
    mtime: now,
  });
  await f.db
    .insertInto("edition_format_assets")
    .values({ edition_id: f.editionId, file_asset_id: own.id, format: "epub", part_number: null })
    .execute();
  await f.db
    .insertInto("book_import_fulfillments")
    .values({
      plan_id: planId,
      edition_id: f.editionId,
      format: "epub",
      payload: "{}",
      materialized_root: null,
      status: "completed",
      file_asset_id: own.id,
      created_at: now,
      completed_at: now,
    })
    .execute();
  // a crash-retry of the same grab: its own placed copy is not "existing"
  expect(await execution.keepsExistingCopy(f.bookRef, "epub", true, grab)).toBe(false);
  // another grab (or no grab) sees that copy as existing
  expect(
    await execution.keepsExistingCopy(f.bookRef, "epub", true, {
      id: randomUUID(),
      correlationId: randomUUID(),
      importPlanId: null,
    })
  ).toBe(true);
  expect(await execution.keepsExistingCopy(f.bookRef, "epub", true)).toBe(true);

  // audiobooks: a representation recorded by this grab's own fulfillment is excluded too
  const representationId = randomUUID();
  await f.db
    .insertInto("audiobook_representations")
    .values({
      id: representationId,
      edition_identity_id: f.audiobookId,
      kind: "single-file",
      container: "m4b",
      quality: null,
      source: "acquired",
      total_duration_seconds: 3600,
      part_count: 1,
      is_default: 1,
      status: "filled",
      provenance: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await f.db
    .insertInto("audiobook_import_fulfillments")
    .values({
      plan_id: planId,
      edition_identity_id: f.audiobookId,
      payload: "{}",
      status: "completed",
      representation_id: representationId,
      created_at: now,
      completed_at: now,
    })
    .execute();
  expect(await execution.keepsExistingCopy(f.audiobookRef, null, true, grab)).toBe(false);
  expect(await execution.keepsExistingCopy(f.audiobookRef, null, true)).toBe(true);
});

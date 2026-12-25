import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexersTable } from "@mediarr/database";
import {
  capabilityTable,
  AdapterRegistry,
  ClientRouter,
  DownloadPoller,
  type ClientJob,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin, prepareImportOutput, cleanupPreparedImport } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService, bookResourceRef } from "@mediarr/books";
import { AcquisitionOrchestrator } from "./index.js";
import { mintTestCapability } from "@mediarr/effects/testing";

/**
 * Books travel the FULL shared acquisition pipeline — no Readarr-shaped parallel engine:
 * monitored work + wanted FORMAT → federated search → book identity/format matching → decision →
 * durable grab → download client → poller → general unpack (book releases are usually archives) →
 * format proven from BYTES → File Operation Journal → naming → canonical Edition → format fulfilled.
 */
let dbCtx: TestDbContext;
let tmp: string;
let releases: RawRelease[] = [];
let fake: FakeClientAdapter;
let orchestrator: AcquisitionOrchestrator;
let poller: DownloadPoller;
let books: BookRepository;
let monitoring: BookMonitoringService;
let indexerId: string;
let enrichmentRequests: { workIdentityId: string; title: string; year: number | null }[];
let enrichmentQueueUnavailable = false;
let beforeSearch: (() => Promise<void>) | null = null;
let beforeAuthorize: (() => Promise<void>) | null = null;
let denyAcquisition = false;
let currentBookPolicy: DecisionPolicy;

class FakeClientAdapter implements DownloadClientAdapter {
  readonly kind = "fake";
  readonly capabilities = capabilityTable("torrent", {
    supportsPause: true,
    supportsRemove: true,
    reportsOutputPath: true,
    supportsSeedingState: true,
    supportsAddPaused: true,
  });
  jobs = new Map<string, ClientJob>();
  async testConnection() {
    return { ok: true };
  }
  async add(_cap: unknown, _c: unknown, input: { releaseTitle?: string }) {
    const externalId = randomUUID();
    this.jobs.set(externalId, {
      externalId,
      name: input.releaseTitle ?? "?",
      state: "downloading",
      progress: 0.1,
      sizeBytes: 1000,
      uploadedBytes: 0,
      ratio: 0,
      seedingTimeSeconds: 0,
      etaSeconds: null,
      category: null,
      savePath: null,
      contentPath: null,
      seeding: false,
      errorMessage: null,
    });
    return { externalId };
  }
  async getJobs(): Promise<ClientJob[]> {
    return [...this.jobs.values()];
  }
  complete(externalId: string, contentPath: string): void {
    const job = this.jobs.get(externalId)!;
    this.jobs.set(externalId, {
      ...job,
      state: "completed",
      progress: 1,
      contentPath,
      seeding: true,
    });
  }
}

function release(title: string, overrides: Partial<RawRelease> = {}): RawRelease {
  return {
    indexerId,
    indexerName: "FakeIdx",
    title,
    guid: randomUUID(),
    downloadUrl: `https://idx.example/dl/${encodeURIComponent(title)}.torrent`,
    magnetUrl: null,
    infohash: randomUUID().replace(/-/g, "").slice(0, 40),
    sizeBytes: 4 * 1024 ** 2,
    publishDate: new Date(Date.now() - 86_400_000).toISOString(),
    seeders: 40,
    leechers: 2,
    categories: [7020],
    flags: [],
    ...overrides,
  };
}

const POLICY: DecisionPolicy = {
  profileId: "books",
  allowedQualities: [],
  cutoff: "WEBDL-1080p",
  upgradesAllowed: true,
  minFormatScore: 0,
  cutoffFormatScore: null,
  formatScores: {},
  sizeLimits: {},
  minimumSeeders: 1,
  delay: {
    preferredProtocol: "either",
    torrentDelayMinutes: 0,
    usenetDelayMinutes: 0,
    bypassAboveFormatScore: null,
  },
  formats: [],
};

/** A real EPUB: ZIP + mimetype + container.xml + OPF metadata. */
function makeEpubBytes(meta: {
  title: string;
  author: string;
  isbn?: string;
  series?: string;
}): Buffer {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:title>${meta.title}</dc:title><dc:creator>${meta.author}</dc:creator><dc:language>en</dc:language>
${meta.isbn ? `<dc:identifier>urn:isbn:${meta.isbn}</dc:identifier>` : ""}
${meta.series ? `<meta name="calibre:series" content="${meta.series}"/>` : ""}
</metadata></package>`;
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from(
      `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    )
  );
  zip.addFile("OEBPS/content.opf", Buffer.from(opf));
  return zip.toBuffer();
}

const pdfBytes = (body = "book body") => Buffer.from(`%PDF-1.7\n${body}\n%%EOF`);

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-book-acq-"));
  beforeSearch = null;
  beforeAuthorize = null;
  denyAcquisition = false;
  currentBookPolicy = POLICY;
  dbCtx = await createSqliteTestDb();
  const db = dbCtx.handle.db;
  books = new BookRepository(db);
  monitoring = new BookMonitoringService(db);
  indexerId = randomUUID();
  enrichmentRequests = [];
  enrichmentQueueUnavailable = false;
  const indexerRow: IndexersTable = {
    id: indexerId,
    name: "FakeIdx",
    protocol: "torznab",
    enabled: 1,
    priority: 0,
    url: "http://fake.invalid/api",
    api_key: null,
    categories: "[]",
    definition_id: null,
    settings: "{}",
    request_delay_ms: null,
    rate_limit_per_hour: null,
    query_limit_per_day: null,
    grab_limit_per_day: null,
    minimum_seeders: null,
    seed_ratio: 1.5,
    seed_time_minutes: 60,
    pack_seed_time_minutes: null,
    proxy: null,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  await db.insertInto("indexers").values(indexerRow).execute();
  const scripted: IndexerClient = {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] },
        tvSearch: { available: false, params: [] },
        movieSearch: { available: false, params: [] },
        musicSearch: { available: false, params: [] },
        bookSearch: { available: true, params: ["q"] },
        categories: [7000, 7020],
      };
    },
    async search() {
      await beforeSearch?.();
      return releases;
    },
  };
  const planner = new SearchPlanner(db, () => scripted);
  fake = new FakeClientAdapter();
  const registry = new AdapterRegistry();
  registry.register(fake);
  const router = new ClientRouter(db, registry);
  await db
    .insertInto("download_clients")
    .values({
      id: "client1",
      name: "fake-client",
      kind: "fake",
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
      settings: "{}",
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
  poller = new DownloadPoller(db, router);
  orchestrator = new AcquisitionOrchestrator({
    db,
    loadCurrentBookPolicy: async () => currentBookPolicy,
    acquisitionCapability: async () => {
      await beforeAuthorize?.();
      return denyAcquisition ? null : mintTestCapability("ACQUISITION", "test.dispatch", "normal");
    },
    filesystemWriteCapability: async () =>
      mintTestCapability("FILESYSTEM_WRITE", "test.import", "normal"),
    bookImportMetadataCapability: async () => mintTestCapability("DB_MUTATE", "test.book.import.fulfill"),
    planner,
    clientRouter: router,
    resolveDownloadOutputPath: async (_clientId, reportedPath) => ({
      path: reportedPath,
      root: path.join(tmp, "downloads"),
    }),
    events: new EventLog(db),
    libraryRoots: {
      movie: path.join(tmp, "library", "movies"),
      series: path.join(tmp, "library", "tv"),
      book: path.join(tmp, "library", "books"),
    },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    recycleBin: testRecycler(new RecycleBin(db, path.join(tmp, "recycle"))),
    enqueueBookEnrichment: async (input) => {
      enrichmentRequests.push(input);
      if (enrichmentQueueUnavailable) throw new Error("metadata queue unavailable");
    },
    // the REAL general unpack — book releases are commonly archives containing the book file
    prepareImportOutput: async ({ sourcePath }) => {
      const authorizeWrite = async () =>
        mintTestCapability("FILESYSTEM_WRITE", "test.unpack", "normal");
      const prepared = await prepareImportOutput(sourcePath, {
        stagingRoot: path.join(tmp, "staging", "unpack"),
        authorizeWrite,
        minFreeBytes: 0,
      });
      return {
        outputPath: prepared.outputPath,
        staged: prepared.staged,
        archives: prepared.archives.length,
        totalUncompressedBytes: prepared.totalUncompressedBytes,
        cleanup: () => cleanupPreparedImport(prepared, authorizeWrite),
      };
    },
  });
  await fsp.mkdir(path.join(tmp, "downloads"), { recursive: true });
});

afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

/** Seed a monitored Work with the given desired formats. */
async function monitoredWork(
  title: string,
  author: string,
  formats: { format: "epub" | "pdf"; requirement?: "required" | "optional" }[]
): Promise<{ workId: string; authorId: string }> {
  const authorId = await books.createAuthor({ name: author });
  const workId = await books.addWork(authorId, { title, firstPublishedYear: 2015 });
  await monitoring.setTargets(workId, formats);
  return { workId, authorId };
}

/** Materialize a completed download at a path and run the poller so the grab transitions. */
async function completeWith(grabId: string, fileName: string, bytes: Buffer): Promise<string> {
  const grab = await dbCtx.handle.db
    .selectFrom("grabs")
    .selectAll()
    .where("id", "=", grabId)
    .executeTakeFirstOrThrow();
  const outDir = path.join(
    tmp,
    "downloads",
    grab.release_title.slice(0, 60).replace(/[^A-Za-z0-9. -]/g, "_")
  );
  await fsp.mkdir(outDir, { recursive: true });
  const full = path.join(outDir, fileName);
  await fsp.writeFile(full, bytes);
  fake.complete(grab.external_client_job_id!, full);
  const outcomes = await poller.pollOnce();
  expect(outcomes.find((o) => o.grabId === grabId)!.transition).toBe("completed");
  return full;
}

describe("books acquisition — the full production path", () => {
  it("monitored work + wanted EPUB → search → decision → grab → poller → import → fulfilled", async () => {
    const { workId } = await monitoredWork("The Long Way", "Becky Chambers", [{ format: "epub" }]);

    releases = [
      release("Some Other Book - Another Author (epub)"), // wrong identity → rejected
      release("Becky Chambers - The Long Way (2015) (pdf)"), // wrong FORMAT → rejected
      release("Becky Chambers - The Long Way (2015) (epub) [retail]"), // the match
    ];

    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    expect(res.grabbed, res.reason ?? "").toBe(true);
    expect(res.winnerTitle).toBe("Becky Chambers - The Long Way (2015) (epub) [retail]");

    // the intended format is recorded durably on the grab, not re-derived later
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", res.grabId!)
      .executeTakeFirstOrThrow();
    expect(grab.representation_slot_key).toBe("epub");
    expect(grab.resource_ref).toBe(bookResourceRef(workId, null));

    await completeWith(
      res.grabId!,
      "The Long Way.epub",
      makeEpubBytes({ title: "The Long Way", author: "Becky Chambers", isbn: "9781473619814" })
    );

    const imp = await orchestrator.importCompleted(res.grabId!);
    expect(imp.status, imp.reason ?? "").toBe("imported");
    // The durable grab must identify the exact completed import journal, including Work-level imports.
    const completedGrab = await dbCtx.handle.db.selectFrom("grabs").selectAll()
      .where("id", "=", res.grabId!).executeTakeFirstOrThrow();
    expect(imp.planId).not.toBeNull();
    expect(completedGrab.import_plan_id).toBe(imp.planId);
    const operations = await dbCtx.handle.db.selectFrom("file_operations").selectAll()
      .where("plan_id", "=", imp.planId!).orderBy("step_index").execute();
    const replay = await orchestrator.importCompleted(res.grabId!);
    expect(replay.planId).toBe(imp.planId);
    expect(await dbCtx.handle.db.selectFrom("file_operations").selectAll()
      .where("plan_id", "=", imp.planId!).orderBy("step_index").execute()).toEqual(operations);

    expect(imp.importedFiles[0]).toMatch(/Becky Chambers[\\/].*\.epub$/);
    expect(existsSync(imp.importedFiles[0]!)).toBe(true);

    // the format target is now fulfilled, derived from the file that actually exists
    const targets = await monitoring.targetsFor(workId);
    expect(targets.find((t) => t.format === "epub")!.state).toBe("fulfilled");

    // canonical mapping: an Edition carries the format asset
    const asset = await dbCtx.handle.db
      .selectFrom("edition_format_assets")
      .selectAll()
      .executeTakeFirst();
    expect(asset!.format).toBe("epub");

    // history/activity: the grab is imported and the event is recorded
    expect(
      (
        await dbCtx.handle.db
          .selectFrom("grabs")
          .select(["status"])
          .where("id", "=", res.grabId!)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("imported");
    const event = await dbCtx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "import.completed")
      .executeTakeFirst();
    expect(event).toBeDefined();
    expect(enrichmentRequests).toEqual([
      { workIdentityId: workId, title: "The Long Way", year: 2015 },
    ]);
  });

  it("acquires a PDF target independently of the EPUB target", async () => {
    const { workId } = await monitoredWork("Dune", "Frank Herbert", [
      { format: "epub" },
      { format: "pdf", requirement: "optional" },
    ]);
    releases = [release("Frank Herbert - Dune (2015) (pdf)")];

    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY, {
      representationTag: "pdf",
      representationSlotKey: "pdf",
    });
    expect(res.grabbed, res.reason ?? "").toBe(true);

    // Provider work is best-effort and durable outside the file transaction. An unavailable queue
    // cannot turn a valid, already-journaled Book import into a failure.
    enrichmentQueueUnavailable = true;
    await completeWith(res.grabId!, "Dune.pdf", pdfBytes());
    const imp = await orchestrator.importCompleted(res.grabId!);
    expect(imp.status, imp.reason ?? "").toBe("imported");
    expect(enrichmentRequests).toEqual([{ workIdentityId: workId, title: "Dune", year: 2015 }]);

    // EPUB stays missing while PDF is fulfilled — the formats are genuinely independent
    const targets = await monitoring.targetsFor(workId);
    expect(targets.find((t) => t.format === "pdf")!.state).toBe("fulfilled");
    expect(targets.find((t) => t.format === "epub")!.state).toBe("wanted");
    expect((await monitoring.wanted()).map((w) => w.format)).toEqual(["epub"]);
  });

  it("unpacks an archived book release, then imports the EPUB from inside it", async () => {
    const { workId } = await monitoredWork("Sourcery", "Terry Pratchett", [{ format: "epub" }]);
    releases = [release("Terry Pratchett - Sourcery (epub)")];
    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    expect(res.grabbed, res.reason ?? "").toBe(true);

    // the payload is a ZIP CONTAINING the epub — the common shape for book releases
    const outer = new AdmZip();
    outer.addFile(
      "Sourcery.epub",
      makeEpubBytes({ title: "Sourcery", author: "Terry Pratchett", series: "Discworld" })
    );
    const archivePath = await completeWith(res.grabId!, "Sourcery.zip", outer.toBuffer());
    const archiveBefore = await fsp.readFile(archivePath);

    const imp = await orchestrator.importCompleted(res.grabId!);
    expect(imp.status, imp.reason ?? "").toBe("imported");
    expect(imp.importedFiles[0]).toMatch(/\.epub$/);
    // the downloaded archive is preserved byte-for-byte (seeding safety)
    expect(await fsp.readFile(archivePath)).toEqual(archiveBefore);
    expect((await monitoring.targetsFor(workId)).find((t) => t.format === "epub")!.state).toBe(
      "fulfilled"
    );
  });

  it("pins acquisition to a specific EDITION when the target names one", async () => {
    const authorId = await books.createAuthor({ name: "Frank Herbert" });
    const workId = await books.addWork(authorId, { title: "Dune" });
    const editionA = await books.addEdition(workId, { kind: "ebook", isbn: "9780441013593" });
    await monitoring.setTargets(workId, [{ format: "epub", editionId: editionA }]);

    releases = [release("Frank Herbert - Dune (epub)")];
    const res = await orchestrator.acquire(bookResourceRef(workId, editionA), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    expect(res.grabbed, res.reason ?? "").toBe(true);

    await completeWith(
      res.grabId!,
      "Dune.epub",
      makeEpubBytes({ title: "Dune", author: "Frank Herbert" })
    );
    expect((await orchestrator.importCompleted(res.grabId!)).status).toBe("imported");

    // the file landed on the PINNED edition, not a newly invented one
    const assets = await dbCtx.handle.db.selectFrom("edition_format_assets").selectAll().execute();
    expect(assets).toHaveLength(1);
    expect(assets[0]!.edition_id).toBe(editionA);
    expect(await dbCtx.handle.db.selectFrom("book_editions").selectAll().execute()).toHaveLength(1);
  });
});

describe("books acquisition — failure modes fail closed", () => {
  it("refuses to acquire a book with no stated format (no definable success condition)", async () => {
    const { workId } = await monitoredWork("Nameless", "Some Author", [{ format: "epub" }]);
    releases = [release("Some Author - Nameless (epub)")];
    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY);
    expect(res.grabbed).toBe(false);
    expect(res.reason).toBe("unknown resource");
  });

  it("FAILS the import when the payload's real format is not the intended one", async () => {
    const { workId } = await monitoredWork("Mislabelled", "An Author", [{ format: "epub" }]);
    releases = [release("An Author - Mislabelled (epub)")];
    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    expect(res.grabbed).toBe(true);

    // named .epub, but the bytes are a PDF — the extension must not decide
    await completeWith(res.grabId!, "Mislabelled.epub", pdfBytes());
    const imp = await orchestrator.importCompleted(res.grabId!);
    expect(imp.status).toBe("failed");
    // §5 — the failure NAMES itself and carries its remedy, rather than a generic import error
    expect(imp.reason).toMatch(/WRONG_FORMAT/);
    expect(imp.reason).toMatch(/really PDF/i);
    expect((await monitoring.targetsFor(workId)).find((t) => t.format === "epub")!.state).toBe(
      "wanted"
    );
  });

  it("FAILS on a fake EPUB that is just an arbitrary ZIP", async () => {
    const { workId } = await monitoredWork("FakeZip", "An Author", [{ format: "epub" }]);
    releases = [release("An Author - FakeZip (epub)")];
    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });

    const zip = new AdmZip();
    zip.addFile("001.jpg", Buffer.from([0xff, 0xd8, 0xff]));
    await completeWith(res.grabId!, "FakeZip.epub", zip.toBuffer());

    const imp = await orchestrator.importCompleted(res.grabId!);
    expect(imp.status).toBe("failed");
    // it was classified as the comic archive it actually is, not laundered into the book library
    expect(await fsp.readdir(path.join(tmp, "library", "books")).catch(() => [])).toEqual([]);
  });

  it("FAILS on a corrupt PDF whose bytes are not a PDF at all", async () => {
    const { workId } = await monitoredWork("BadPdf", "An Author", [{ format: "pdf" }]);
    releases = [release("An Author - BadPdf (pdf)")];
    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY, {
      representationTag: "pdf",
      representationSlotKey: "pdf",
    });
    await completeWith(res.grabId!, "BadPdf.pdf", Buffer.from("this is not a pdf"));
    const imp = await orchestrator.importCompleted(res.grabId!);
    expect(imp.status).toBe("failed");
    expect((await monitoring.targetsFor(workId)).find((t) => t.format === "pdf")!.state).toBe(
      "wanted"
    );
  });

  it("FAILS when the payload contains no book file at all", async () => {
    const { workId } = await monitoredWork("Empty", "An Author", [{ format: "epub" }]);
    releases = [release("An Author - Empty (epub)")];
    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    await completeWith(res.grabId!, "readme.txt", Buffer.from("nothing here"));
    const imp = await orchestrator.importCompleted(res.grabId!);
    expect(imp.status).toBe("failed");
    expect(imp.reason).toMatch(/no book files/i);
  });

  it("rejects a release for a DIFFERENT edition when the target pins an ISBN", async () => {
    const authorId = await books.createAuthor({ name: "Frank Herbert" });
    const workId = await books.addWork(authorId, { title: "Dune" });
    const edition = await books.addEdition(workId, { kind: "ebook", isbn: "9780441013593" });
    await monitoring.setTargets(workId, [{ format: "epub", editionId: edition }]);

    releases = [release("Frank Herbert - Dune ISBN 9780593099322 (epub)")]; // a different edition
    const res = await orchestrator.acquire(bookResourceRef(workId, edition), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    expect(res.grabbed).toBe(false);
  });

  it("records a blocking ISBN conflict when completed EPUB bytes contradict the pinned Edition", async () => {
    const authorId = await books.createAuthor({ name: "Frank Herbert" });
    const workId = await books.addWork(authorId, { title: "Dune" });
    const editionId = await books.addEdition(workId, {
      kind: "ebook",
      isbn: "9780441013593",
    });
    await monitoring.setTargets(workId, [{ format: "epub", editionId }]);
    releases = [release("Frank Herbert - Dune [EPUB ISBN 9780441013593]")];

    const acquired = await orchestrator.acquire(bookResourceRef(workId, editionId), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    expect(acquired.grabbed, acquired.reason ?? "").toBe(true);

    const sourceBytes = makeEpubBytes({
      title: "Dune",
      author: "Frank Herbert",
      isbn: "9780593099322",
    });
    const sourcePath = await completeWith(acquired.grabId!, "Dune.epub", sourceBytes);
    expect(await fsp.readFile(sourcePath)).toEqual(sourceBytes);

    const imported = await orchestrator.importCompleted(acquired.grabId!);

    expect(imported.status).toBe("failed");
    expect(imported.reason).toMatch(/^ISBN_CONFLICT:/);
    expect(imported.reason).toMatch(/An ISBN identifies an EDITION/i);
    expect(imported.reason).toMatch(/Attach it to its own edition, or correct the target/i);
    expect(imported.importedFiles).toEqual([]);
    expect(existsSync(sourcePath)).toBe(true);
    expect(await fsp.readFile(sourcePath)).toEqual(sourceBytes);
    expect(await dbCtx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("physical_files").selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("ownership_claims").selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("edition_format_assets").selectAll().execute()).toEqual(
      []
    );
    expect(await dbCtx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("book_editions").selectAll().execute()).toMatchObject([
      { id: editionId, work_identity_id: workId, kind: "ebook", isbn: "9780441013593" },
    ]);
    expect((await monitoring.targetsFor(workId)).map((target) => target.state)).toEqual(["wanted"]);
    expect(enrichmentRequests).toEqual([]);

    const failedGrab = await dbCtx.handle.db
      .selectFrom("grabs")
      .select(["status", "failure_reason"])
      .where("id", "=", acquired.grabId!)
      .executeTakeFirstOrThrow();
    expect(failedGrab.status).toBe("failed");
    expect(failedGrab.failure_reason).toBe(`import_failure: ${imported.reason}`);
    expect(failedGrab.failure_reason).toContain("ISBN_CONFLICT");
    expect(failedGrab.failure_reason).toMatch(
      /Attach it to its own edition, or correct the target/i
    );
  });

  it("imports an ISBN-10-equivalent release and EPUB into the pinned ISBN-13 Edition", async () => {
    const authorId = await books.createAuthor({ name: "Frank Herbert" });
    const workId = await books.addWork(authorId, { title: "Dune" });
    const editionId = await books.addEdition(workId, {
      kind: "ebook",
      isbn: "9780441013593",
    });
    await monitoring.setTargets(workId, [{ format: "epub", editionId }]);
    releases = [release("Frank Herbert - Dune [EPUB ISBN 0441013597]")];

    const acquired = await orchestrator.acquire(bookResourceRef(workId, editionId), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    expect(acquired.grabbed, acquired.reason ?? "").toBe(true);

    const sourceBytes = makeEpubBytes({
      title: "Dune",
      author: "Frank Herbert",
      isbn: "0441013597",
    });
    const sourcePath = await completeWith(acquired.grabId!, "Dune.epub", sourceBytes);
    const imported = await orchestrator.importCompleted(acquired.grabId!);

    expect(imported.status, imported.reason ?? "").toBe("imported");
    expect(imported.importedFiles).toHaveLength(1);
    expect(await dbCtx.handle.db.selectFrom("book_editions").selectAll().execute()).toMatchObject([
      { id: editionId, work_identity_id: workId, kind: "ebook", isbn: "9780441013593" },
    ]);
    const mappings = await dbCtx.handle.db
      .selectFrom("edition_format_assets")
      .selectAll()
      .execute();
    expect(mappings).toHaveLength(1);
    expect(mappings[0]).toMatchObject({ edition_id: editionId, format: "epub" });
    expect((await monitoring.targetsFor(workId)).map((target) => target.state)).toEqual([
      "fulfilled",
    ]);
    expect(enrichmentRequests).toEqual([{ workIdentityId: workId, title: "Dune", year: null }]);
    expect(await fsp.readFile(sourcePath)).toEqual(sourceBytes);
  });

  it("does not re-grab a format that is already fulfilled", async () => {
    const { workId } = await monitoredWork("Done", "An Author", [{ format: "epub" }]);
    releases = [release("An Author - Done (epub)")];
    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    await completeWith(
      res.grabId!,
      "Done.epub",
      makeEpubBytes({ title: "Done", author: "An Author" })
    );
    expect((await orchestrator.importCompleted(res.grabId!)).status).toBe("imported");

    // the wanted list no longer contains it, so the Hunt engine will not chase it again
    expect((await monitoring.wanted()).filter((w) => w.workIdentityId === workId)).toEqual([]);
  });
});

describe("books monitoring semantics", () => {
  it("keeps required and optional formats independently wanted", async () => {
    const { workId } = await monitoredWork("Multi", "An Author", [
      { format: "epub", requirement: "required" },
      { format: "pdf", requirement: "optional" },
    ]);
    const targets = await monitoring.targetsFor(workId);
    expect(targets.map((t) => `${t.format}:${t.requirement}:${t.state}`).sort()).toEqual([
      "epub:required:wanted",
      "pdf:optional:wanted",
    ]);
  });

  it("replaces the target set so a removed format stops being hunted", async () => {
    const { workId } = await monitoredWork("Trimmed", "An Author", [
      { format: "epub" },
      { format: "pdf" },
    ]);
    await monitoring.setTargets(workId, [{ format: "epub" }]);
    expect((await monitoring.targetsFor(workId)).map((t) => t.format)).toEqual(["epub"]);
    expect((await monitoring.wanted()).filter((w) => w.workIdentityId === workId)).toHaveLength(1);
  });

  it("re-wants a format when its file goes missing", async () => {
    const { workId } = await monitoredWork("Vanishing", "An Author", [{ format: "epub" }]);
    releases = [release("An Author - Vanishing (epub)")];
    const res = await orchestrator.acquire(bookResourceRef(workId, null), POLICY, {
      representationTag: "epub",
      representationSlotKey: "epub",
    });
    await completeWith(
      res.grabId!,
      "Vanishing.epub",
      makeEpubBytes({ title: "Vanishing", author: "An Author" })
    );
    await orchestrator.importCompleted(res.grabId!);
    expect((await monitoring.targetsFor(workId))[0]!.state).toBe("fulfilled");

    // the file disappears from the library; fulfilment is DERIVED, so it becomes wanted again
    await dbCtx.handle.db.updateTable("file_assets").set({ missing_since: nowIso() }).execute();
    expect((await monitoring.recompute(workId))[0]!.state).toBe("wanted");
  });

  it("does not return wanted formats for an unmonitored work", async () => {
    const { workId } = await monitoredWork("Unwatched", "An Author", [{ format: "epub" }]);
    await dbCtx.handle.db
      .updateTable("works")
      .set({ monitored: 0 })
      .where("identity_id", "=", workId)
      .execute();
    expect((await monitoring.wanted()).filter((w) => w.workIdentityId === workId)).toEqual([]);
  });
});

describe("Book Hunt exact wanted intent", () => {
  async function huntSetup() {
    const { workId, authorId } = await monitoredWork("Hunt Book", "Hunt Author", [
      { format: "epub" },
      { format: "pdf" },
    ]);
    const target = (await monitoring.targetsFor(workId)).find((t) => t.format === "epub")!;
    releases = [release("Hunt Author - Hunt Book (2015) (epub)")];
    return { workId, authorId, target, resourceRef: bookResourceRef(workId, null) };
  }
  it("passes the format through acquireItem and persists it on the grab", async () => {
    const { resourceRef, target } = await huntSetup();
    const result = await orchestrator.acquireItem(resourceRef, POLICY, {
      trigger: "campaign",
      representationSlot: "epub",
      bookTargetId: target.id,
    });
    expect(result.perSlot[0]?.slot).toBe("epub");
    expect(result.perSlot[0]?.result.grabbed, result.perSlot[0]?.result.reason ?? "").toBe(true);
    const grab = await dbCtx.handle.db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    expect(grab.representation_slot).toBe("epub");
    expect(grab.representation_slot_key).toBe("epub");
  });
  it("does not dispatch a PDF filename for an EPUB hunt even when both formats are wanted", async () => {
    const { resourceRef, target } = await huntSetup();
    releases = [release("Hunt Author - Hunt Book.PDF")];
    const result = await orchestrator.acquireItem(resourceRef, POLICY, {
      trigger: "campaign",
      representationSlot: "epub",
      bookTargetId: target.id,
    });
    expect(result.perSlot[0]?.slot).toBe("epub");
    expect(result.perSlot[0]?.result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
    expect(await dbCtx.handle.db.selectFrom("grabs").select("id").execute()).toEqual([]);
  });
  it.each(["search", "dispatch"])("refuses a parent unmonitored during %s", async (stage) => {
    const { resourceRef, target, authorId } = await huntSetup();
    const change = async () => {
      await dbCtx.handle.db
        .updateTable("authors")
        .set({ monitored: 0 })
        .where("identity_id", "=", authorId)
        .execute();
    };
    if (stage === "search") beforeSearch = change;
    else beforeAuthorize = change;
    const result = await orchestrator.acquireItem(resourceRef, POLICY, {
      trigger: "campaign",
      representationSlot: "epub",
      bookTargetId: target.id,
    });
    expect(result.perSlot[0]?.result.reason).not.toBe("unknown resource");
    expect(result.perSlot[0]?.result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
  });
  it("refuses a replaced target with the same resource and format", async () => {
    const { resourceRef, target, workId } = await huntSetup();
    const targetForReplacement = target.id;
    beforeSearch = async () => {
      await monitoring.setTargets(workId, []);
      await monitoring.setTargets(workId, [{ format: "epub" }]);
      expect((await dbCtx.handle.db.selectFrom("book_format_targets").select("id").where("work_identity_id","=",workId).executeTakeFirstOrThrow()).id).not.toBe(targetForReplacement);
    };
    const result = await orchestrator.acquireItem(resourceRef, POLICY, {
      trigger: "campaign",
      representationSlot: "epub",
      bookTargetId: target.id,
    });
    expect(result.perSlot[0]?.result.reason).not.toBe("unknown resource");
    expect(result.perSlot[0]?.result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
  });
  it("captures exact initial intent for auto acquisition without a Hunt cursor", async () => {
    const { resourceRef, target, workId } = await huntSetup();
    const targetForReplacement = target.id;
    beforeSearch = async () => {
      await monitoring.setTargets(workId, []);
      await monitoring.setTargets(workId, [{ format: "epub" }]);
      expect((await dbCtx.handle.db.selectFrom("book_format_targets").select("id").where("work_identity_id","=",workId).executeTakeFirstOrThrow()).id).not.toBe(targetForReplacement);
    };
    const result = await orchestrator.acquireItem(resourceRef, POLICY, {
      trigger: "auto",
      representationSlot: "epub",
    });
    expect(result.perSlot[0]?.result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
  });
  it("preserves the generic denied acquisition capability", async () => {
    const { resourceRef, target } = await huntSetup();
    denyAcquisition = true;
    const result = await orchestrator.acquireItem(resourceRef, POLICY, {
      trigger: "campaign",
      representationSlot: "epub",
      bookTargetId: target.id,
    });
    expect(result.perSlot[0]?.result.reason).not.toBe("unknown resource");
    // A3: a dispatch suppressed by the mode is NOT a grab — the never-dispatched intent is abandoned
    // (inactive, never blocklisted) and the result says nothing was grabbed.
    expect(result.perSlot[0]?.result.grabbed).toBe(false);
    const grab = await dbCtx.handle.db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    expect(grab.status).toBe("abandoned");
    expect(grab.failure_reason).toBe("dispatch_suppressed_by_mode");
    expect(fake.jobs.size).toBe(0);
  });
});

describe("Book assigned acquisition policy", () => {
  it("uses the selected format policy rather than the caller default", async () => {
    const { workId } = await monitoredWork("Policy Book", "Policy Author", [{ format: "epub" }]);
    await dbCtx.handle.db
      .insertInto("quality_profiles")
      .values({
        id: "selected-book-policy",
        name: "Selected Book Policy",
        items: "[]",
        cutoff: "WEBDL-1080p",
        upgrades_allowed: 1,
        min_format_score: 1,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    const [target] = await monitoring.setTargets(workId, [
      { format: "epub", qualityProfileId: "selected-book-policy" },
    ]);
    currentBookPolicy = { ...POLICY, profileId: "selected-book-policy", minFormatScore: 1 };
    releases = [release("Policy Author - Policy Book (2015) (epub)")];
    const result = await orchestrator.acquireItem(bookResourceRef(workId, null), POLICY, {
      trigger: "campaign",
      representationSlot: "epub",
      bookTargetId: target!.id,
    });
    expect(result.perSlot[0]?.result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
    const snapshots = await dbCtx.handle.db.selectFrom("decision_snapshots").selectAll().execute();
    expect(snapshots.length).toBe(1);
  });
});

describe("Book current policy dispatch fence", () => {
  async function setup() {
    const { workId, authorId } = await monitoredWork(
      "Current Policy Book",
      "Current Policy Author",
      [{ format: "epub" }]
    );
    const [target] = await monitoring.targetsFor(workId);
    releases = [release("Current Policy Author - Current Policy Book (2015) (epub)")];
    return { workId, authorId, target: target!, resourceRef: bookResourceRef(workId, null) };
  }
  it.each(["search", "dispatch"])(
    "refuses effective default policy drift during %s",
    async (stage) => {
      const { target, resourceRef } = await setup();
      const drift = async () => {
        currentBookPolicy = { ...POLICY, minFormatScore: 1 };
      };
      if (stage === "search") beforeSearch = drift;
      else beforeAuthorize = drift;
      const result = await orchestrator.acquireItem(resourceRef, POLICY, {
        trigger: "campaign",
        representationSlot: "epub",
        bookTargetId: target.id,
      });
      expect(fake.jobs.size).toBe(0);
      if (stage === "search") expect(result.perSlot[0]?.result.grabbed).toBe(false);
    }
  );
  it("permits an explicit manual search of an initially paused target", async () => {
    const { target, resourceRef, authorId } = await setup();
    await dbCtx.handle.db
      .updateTable("authors")
      .set({ monitored: 0 })
      .where("identity_id", "=", authorId)
      .execute();
    const result = await orchestrator.acquireBook(resourceRef, "epub", target.id, true, {
      trigger: "interactive",
    });
    expect(result.grabbed, result.reason ?? "").toBe(true);
    expect(fake.jobs.size).toBe(1);
  });
  it("refuses manual parent drift after capability minting", async () => {
    const { target, resourceRef, authorId } = await setup();
    beforeAuthorize = async () => {
      await dbCtx.handle.db
        .updateTable("authors")
        .set({ monitored: 0 })
        .where("identity_id", "=", authorId)
        .execute();
    };
    await orchestrator.acquireBook(resourceRef, "epub", target.id, true, {
      trigger: "interactive",
    });
    expect(fake.jobs.size).toBe(0);
  });
  it("requires configured manual target identity", async () => {
    const { resourceRef } = await setup();
    const result = await orchestrator.acquireBook(resourceRef, "epub", null, true);
    expect(result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
  });
  it("preserves deliberate ad hoc default search when no target exists", async () => {
    const { resourceRef, workId } = await setup();
    await monitoring.setTargets(workId, []);
    const result = await orchestrator.acquireBook(resourceRef, "epub", null, true, {
      trigger: "interactive",
    });
    expect(result.grabbed, result.reason ?? "").toBe(true);
    expect(fake.jobs.size).toBe(1);
  });
  it("refuses an ad hoc intent when a configured target appears during search", async () => {
    const { resourceRef, workId } = await setup();
    await monitoring.setTargets(workId, []);
    beforeSearch = async () => {
      await monitoring.setTargets(workId, [{ format: "epub" }]);
    };
    const result = await orchestrator.acquireBook(resourceRef, "epub", null, true, {
      trigger: "interactive",
    });
    expect(result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
  });
});

describe("Book raw assignment fence", () => {
  it.each(["search", "dispatch"])(
    "refuses explicit assignment drift during %s even for identical policies",
    async (stage) => {
      const { workId } = await monitoredWork("Assignment Book", "Assignment Author", [
        { format: "epub" },
      ]);
      await dbCtx.handle.db
        .insertInto("quality_profiles")
        .values({
          id: "assigned-policy",
          name: "Assigned",
          items: "[]",
          cutoff: "WEBDL-1080p",
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "{}",
          size_limits: "{}",
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      const [target] = await monitoring.setTargets(workId, [
        { format: "epub", qualityProfileId: "assigned-policy" },
      ]);
      currentBookPolicy = { ...POLICY, profileId: "assigned-policy" };
      releases = [release("Assignment Author - Assignment Book (2015) (epub)")];
      const change = async () => {
        await dbCtx.handle.db
          .updateTable("book_format_targets")
          .set({ quality_profile_id: null })
          .where("id", "=", target!.id)
          .execute();
      };
      if (stage === "search") beforeSearch = change;
      else beforeAuthorize = change;
      await orchestrator.acquireBook(bookResourceRef(workId, null), "epub", target!.id, true, {
        trigger: "interactive",
      });
      expect(fake.jobs.size).toBe(0);
    }
  );
});

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { sql } from "@mediarr/database";
import {
  BookRepository,
  getBookWorkSeriesMetadata,
  saveBookWorkSeriesMetadata,
} from "@mediarr/domain";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { NamingEngine } from "@mediarr/naming";
import { ImportExecutor } from "@mediarr/storage";
import {
  CandidateAnalyzer,
  WorkbenchPlanStore,
  type PlanItemInput,
  type StoredPlan,
} from "@mediarr/workbench";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

interface BookCandidate {
  filePath: string;
  match: { domain: string; title: string; fields: Record<string, unknown> } | null;
  destinationPreview: string | null;
  importStrategy: "hardlink" | "copy" | "move";
  sizeBytes: number;
  representationTarget: string | null;
  identityRevision?: string | null;
  ownership: { classification: string; owners: unknown[]; torrentOwned: boolean } | null;
}

const authorFolder = "Managed {Author}";
const originalBookFile = "{Title}";
const changedBookFile = " {Title} ";
const digest = (bookFile: string) =>
  `book-naming:v1:${createHash("sha256")
    .update(JSON.stringify({ version: 1, authorFolder, bookFile }))
    .digest("hex")}`;

let app: FastifyInstance;
let runtime: Runtime;
let ctx: TestDbContext;
let directory: string;
let incoming: string;
let bookRoot: string;
let movieRoot: string;
let source: string;
let cookie: string;
let originals: Map<string, Buffer>;
let expectedBookFiles: Map<string, Buffer>;

function writeEpub(filePath: string) {
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from(
      '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
    )
  );
  zip.addFile(
    "OEBPS/content.opf",
    Buffer.from(
      '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">urn:uuid:71000000-0000-4000-8000-000000000001</dc:identifier><dc:title>TemplateBook</dc:title><dc:creator>TemplateAuthor</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>'
    )
  );
  zip.addFile(
    "OEBPS/chapter.xhtml",
    Buffer.from(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>TemplateBook</title></head><body><p>Disposable Workbench fixture.</p></body></html>'
    )
  );
  zip.writeZip(filePath);
}

const api = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload }),
  });

async function saveBookFile(template: string) {
  const response = await api("PUT", "/naming/templates/bookFile", { template });
  expect(response.statusCode, response.body).toBe(200);
}

function destination(bookFile = originalBookFile) {
  return new NamingEngine({ templates: { authorFolder, bookFile } })
    .book({ author: "TemplateAuthor", title: "TemplateBook", extension: ".epub" })
    .fullPath(bookRoot);
}

const scan = () => api("POST", "/workbench/scan", { files: [source], domain: "book" });

async function analyze() {
  const response = await scan();
  expect(response.statusCode, response.body).toBe(200);
  const candidates = response.json<{ candidates: BookCandidate[] }>().candidates;
  expect(candidates).toHaveLength(1);
  expect(candidates[0]).toMatchObject({
    filePath: source,
    match: { domain: "book", title: "TemplateBook" },
    representationTarget: "book:epub",
  });
  expect(candidates[0]!.destinationPreview).toEqual(expect.any(String));
  return candidates[0]!;
}

function submission(candidate: BookCandidate) {
  return {
    filePath: candidate.filePath,
    domain: candidate.match!.domain,
    targetPath: candidate.destinationPreview!,
    strategy: candidate.importStrategy,
    sizeBytes: candidate.sizeBytes,
    preserveSource: Boolean(candidate.ownership?.torrentOwned),
    ownershipExpectation: candidate.ownership
      ? `${candidate.ownership.classification}:${candidate.ownership.owners.length}`
      : "unknown:0",
    representationTarget: candidate.representationTarget,
    identityRevision: candidate.identityRevision,
  };
}

const persist = (
  candidate: BookCandidate,
  overrides: Partial<ReturnType<typeof submission>> = {}
) =>
  api("POST", "/workbench/plans", {
    origin: "manual",
    items: [{ ...submission(candidate), ...overrides }],
  });

async function effectsSnapshot() {
  const result: Record<string, string[]> = {};
  for (const table of [
    "media_identities",
    "external_aliases",
    "authors",
    "works",
    "book_editions",
    "edition_format_assets",
    "book_format_targets",
    "movie_editions",
    "movie_edition_files",
    "movie_representations",
    "movie_representation_files",
    "file_assets",
    "physical_files",
    "ownership_claims",
    "import_plans",
    "file_operations",
    "jobs",
  ] as const)
    result[table] = (await ctx.handle.db.selectFrom(table).selectAll().execute())
      .map((row) => JSON.stringify(row))
      .sort();
  return result;
}

async function fullSnapshot() {
  return {
    effects: await effectsSnapshot(),
    plans: await ctx.handle.db.selectFrom("workbench_plans").selectAll().orderBy("id").execute(),
    items: await ctx.handle.db
      .selectFrom("workbench_plan_items")
      .selectAll()
      .orderBy("id")
      .execute(),
    settings: await ctx.handle.db.selectFrom("app_settings").selectAll().orderBy("key").execute(),
    events: await ctx.handle.db.selectFrom("events").selectAll().orderBy("id").execute(),
  };
}

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-book-wb-naming-"));
  const dataDir = path.join(directory, "data");
  incoming = path.join(directory, "incoming");
  bookRoot = path.join(directory, "library", "books");
  movieRoot = path.join(directory, "library", "movies");
  const seriesRoot = path.join(directory, "library", "series");
  for (const root of [dataDir, incoming, bookRoot, movieRoot, seriesRoot])
    mkdirSync(root, { recursive: true });
  source = path.join(incoming, "TemplateAuthor - TemplateBook.epub");
  writeEpub(source);
  originals = new Map([[source, readFileSync(source)]]);
  expectedBookFiles = new Map();
  ctx = await createSqliteTestDb();
  const loaded = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: dataDir,
    MEDIARR_LOG_LEVEL: "error",
  });
  const config = {
    ...loaded,
    mediaRoots: { ...loaded.mediaRoots, book: bookRoot, movie: movieRoot, series: seriesRoot },
  };
  runtime = createRuntime(ctx.handle.db, { dataDir, appConfig: config, importRoots: [incoming] });
  app = await buildApp({
    config,
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(directory, "no-web"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  cookie = setup.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  const observe = await api("PUT", "/operations/observe", { enabled: false });
  expect(observe.statusCode, observe.body).toBe(200);
  const roots = runtime.workbench.roots();
  expect(roots).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: incoming, writable: false }),
      expect.objectContaining({ path: bookRoot, domain: "book", writable: true }),
    ])
  );
  const author = await api("PUT", "/naming/templates/authorFolder", { template: authorFolder });
  expect(author.statusCode, author.body).toBe(200);
  await saveBookFile(originalBookFile);
});

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    for (const [filePath, bytes] of originals) expect(readFileSync(filePath)).toEqual(bytes);
    const expectedEntries = new Set<string>();
    for (const [filePath, bytes] of expectedBookFiles) {
      expect(readFileSync(filePath)).toEqual(bytes);
      expectedEntries.add(path.relative(bookRoot, filePath));
      const folder = path.relative(bookRoot, path.dirname(filePath));
      if (folder) expectedEntries.add(folder);
    }
    expect(readdirSync(bookRoot, { recursive: true }).sort()).toEqual([...expectedEntries].sort());
    expect(readdirSync(movieRoot, { recursive: true })).toEqual([]);
  } finally {
    try {
      await runtime.stop();
    } finally {
      try {
        await app.close();
      } finally {
        await ctx.cleanup();
        if (
          path.dirname(path.resolve(directory)) !== path.resolve(tmpdir()) ||
          !path.basename(directory).startsWith("mediarr-book-wb-naming-")
        )
          throw new Error("Refusing cleanup outside the disposable Book Workbench naming fixture");
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }
});

describe("Book Workbench naming review boundaries", () => {
  it("uses a resolved Work's indivisible manual series pair in analysis and actual import", async () => {
    const books = new BookRepository(ctx.handle.db);
    const workId = await books.addWork(await books.createAuthor({ name: "TemplateAuthor" }), {
      title: "TemplateBook",
    });
    await saveBookWorkSeriesMetadata(
      ctx.handle.db,
      workId,
      (await getBookWorkSeriesMetadata(ctx.handle.db, workId)).revision,
      { seriesName: "Library Series", seriesPosition: 0.5 },
      async () => undefined
    );
    await saveBookFile("{Series} {SeriesPosition} - {Title}");
    const candidate = await analyze();
    const target = new NamingEngine({
      templates: { authorFolder, bookFile: "{Series} {SeriesPosition} - {Title}" },
    })
      .book({
        author: "TemplateAuthor",
        title: "TemplateBook",
        series: "Library Series",
        seriesPosition: 0.5,
        extension: ".epub",
      })
      .fullPath(bookRoot);
    expect(candidate.destinationPreview).toBe(target);
    expect(candidate.identityRevision).toMatch(/^book-context:v1:[a-f0-9]{64}$/);
    const created = await persist(candidate, { strategy: "copy", preserveSource: true });
    expect(created.statusCode, created.body).toBe(201);
    const result = await runtime.workbench.executePlan(created.json<StoredPlan>().id, {
      safeMode: false,
    });
    expectedBookFiles.set(target, readFileSync(source));
    expect(result).toMatchObject({ imported: 1, failed: 0, stale: false, conflicts: [] });
    expect(await books.getWork(workId)).toMatchObject({
      seriesName: "Library Series",
      seriesPosition: 0.5,
    });
  });

  it("refuses a same-path review when absent authority becomes an explicit manual clear", async () => {
    const reviewed = await analyze();
    const books = new BookRepository(ctx.handle.db);
    const workId = await books.addWork(await books.createAuthor({ name: "TemplateAuthor" }), {
      title: "TemplateBook",
    });
    await saveBookWorkSeriesMetadata(
      ctx.handle.db,
      workId,
      (await getBookWorkSeriesMetadata(ctx.handle.db, workId)).revision,
      { seriesName: null, seriesPosition: null },
      async () => undefined
    );
    const before = await fullSnapshot();
    const stale = await persist(reviewed);
    expect(stale.statusCode, stale.body).toBe(409);
    expect(await fullSnapshot()).toEqual(before);
  });

  it("refuses an already persisted same-path plan after manual clear authority changes", async () => {
    const books = new BookRepository(ctx.handle.db);
    const workId = await books.addWork(await books.createAuthor({ name: "TemplateAuthor" }), {
      title: "TemplateBook",
    });
    const candidate = await analyze();
    const created = await persist(candidate, { strategy: "copy", preserveSource: true });
    expect(created.statusCode, created.body).toBe(201);
    await saveBookWorkSeriesMetadata(
      ctx.handle.db,
      workId,
      (await getBookWorkSeriesMetadata(ctx.handle.db, workId)).revision,
      { seriesName: null, seriesPosition: null },
      async () => undefined
    );
    const before = await effectsSnapshot();
    const result = await runtime.workbench.executePlan(created.json<StoredPlan>().id, {
      safeMode: false,
    });
    expect(result).toMatchObject({ imported: 0, stale: true });
    expect(result.conflicts.some((conflict) => conflict.code === "PLAN_STALE")).toBe(true);
    expect(await effectsSnapshot()).toEqual(before);
  });

  it("uses embedded language in both the reviewed path and the real canonical import", async () => {
    await saveBookFile("{Title} - {Language}");
    const target = new NamingEngine({
      templates: { authorFolder, bookFile: "{Title} - {Language}" },
    })
      .book({ author: "TemplateAuthor", title: "TemplateBook", language: "en", extension: ".epub" })
      .fullPath(bookRoot);
    const candidate = await analyze();
    expect(candidate.destinationPreview).toBe(target);
    const created = await persist(candidate, { strategy: "copy", preserveSource: true });
    expect(created.statusCode, created.body).toBe(201);
    const plan = created.json<StoredPlan>();
    const result = await runtime.workbench.executePlan(plan.id, { safeMode: false });
    expect(result).toMatchObject({ stale: false, imported: 1, failed: 0 });
    const placed = path.resolve(target);
    const bytes = originals.get(source)!;
    expect(readFileSync(placed)).toEqual(bytes);
    expectedBookFiles.set(placed, bytes);
    const mappings = await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute();
    expect(mappings).toHaveLength(1);
    const asset = await ctx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", mappings[0]!.file_asset_id)
      .executeTakeFirstOrThrow();
    expect(path.resolve(asset.path)).toBe(placed);
  });

  it("retains placed bytes and reports review drift without retrying the mover or attaching", async () => {
    const candidate = await analyze();
    const created = await persist(candidate, { strategy: "copy", preserveSource: true });
    expect(created.statusCode, created.body).toBe(201);
    const plan = created.json<StoredPlan>();
    const target = path.resolve(plan.items[0]!.targetPath);
    const bytes = originals.get(source)!;
    const execute = ImportExecutor.prototype.execute;
    const execution = vi
      .spyOn(ImportExecutor.prototype, "execute")
      .mockImplementation(async function (this: ImportExecutor, ...args) {
        const report = await execute.apply(this, args);
        if (report.status === "completed") {
          expect(readFileSync(target)).toEqual(bytes);
          expectedBookFiles.set(target, bytes);
          await saveBookFile(changedBookFile);
        }
        return report;
      });
    const result = await runtime.workbench.executePlan(plan.id, { safeMode: false });
    expect(result).toMatchObject({ stale: true, planOnly: true, imported: 0 });
    expect(result.conflicts).toEqual([
      expect.objectContaining({
        code: "PLAN_STALE",
        message: expect.stringMatching(/naming.*changed/i),
      }),
    ]);
    expect(execution).toHaveBeenCalledOnce();
    expect(readFileSync(target)).toEqual(bytes);
    expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute()).toEqual(
      []
    );
    expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
    const journals = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
    expect(journals).toHaveLength(1);
    expect(journals[0]!.status).toBe("completed");
  });

  it("analyzes the configured destination and returns its server-owned naming witness", async () => {
    const before = await fullSnapshot();
    const candidate = await analyze();
    expect(candidate.destinationPreview).toBe(destination());
    expect(candidate.identityRevision).toBe(digest(originalBookFile));
    expect(candidate.identityRevision).toMatch(/^book-naming:v1:[a-f0-9]{64}$/);
    expect(await fullSnapshot()).toEqual(before);
  });

  it("refuses an old analysis after same-path template drift and persists a fresh analysis", async () => {
    const old = await analyze();
    await saveBookFile(changedBookFile);
    expect(destination(changedBookFile)).toBe(destination(originalBookFile));
    const before = await fullSnapshot();
    const refused = await persist(old);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(await fullSnapshot()).toEqual(before);
    const fresh = await analyze();
    expect(fresh.destinationPreview).toBe(old.destinationPreview);
    expect(fresh.identityRevision).toBe(digest(changedBookFile));
    expect(fresh.identityRevision).not.toBe(old.identityRevision);
    const accepted = await persist(fresh);
    expect(accepted.statusCode, accepted.body).toBe(201);
    const plan = accepted.json<StoredPlan>();
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]!.identityRevision).toBe(fresh.identityRevision);
    expect((await runtime.workbench.loadPlan(plan.id))!.planHash).toBe(plan.planHash);
    expect(await effectsSnapshot()).toEqual(before.effects);
  });

  it.each([
    ["omitted", undefined],
    ["forged", `book-naming:v1:${"0".repeat(64)}`],
    ["unknown version", digest(originalBookFile).replace(":v1:", ":v2:")],
  ] as const)("refuses a Book persistence request with an %s witness", async (_label, witness) => {
    const candidate = await analyze();
    const before = await fullSnapshot();
    const response = await api("POST", "/workbench/plans", {
      origin: "manual",
      items: [{ ...submission(candidate), identityRevision: witness }],
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(await fullSnapshot()).toEqual(before);
  });

  it("marks a persisted Book stale after same-path drift and executes no effects", async () => {
    const candidate = await analyze();
    const created = await persist(candidate);
    expect(created.statusCode, created.body).toBe(201);
    const plan = created.json<StoredPlan>();
    const executionCreated = await persist(candidate);
    expect(executionCreated.statusCode, executionCreated.body).toBe(201);
    const executionPlan = executionCreated.json<StoredPlan>();
    await saveBookFile(changedBookFile);
    expect(path.resolve(destination(changedBookFile))).toBe(
      path.resolve(plan.items[0]!.targetPath)
    );
    const before = await effectsSnapshot();
    const verified = await api("POST", `/workbench/plans/${plan.id}/verify`);
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json()).toMatchObject({
      stale: true,
      conflicts: expect.arrayContaining([expect.objectContaining({ code: "PLAN_STALE" })]),
    });
    expect(await effectsSnapshot()).toEqual(before);
    expect((await runtime.workbench.loadPlan(executionPlan.id))!.status).toBe("reviewed");
    const executed = await runtime.workbench.executePlan(executionPlan.id, { safeMode: false });
    expect(executed).toMatchObject({ stale: true, planOnly: true, imported: 0 });
    expect(executed.conflicts.some((conflict) => conflict.code === "PLAN_STALE")).toBe(true);
    expect(await effectsSnapshot()).toEqual(before);
  });

  it("refuses a mixed legacy Book/Movie plan before the first Movie can create any effects", async () => {
    const movieSource = path.join(incoming, "FixtureMovie.2020.mkv");
    const movieBytes = Buffer.from("Disposable legacy Movie plan source bytes");
    writeFileSync(movieSource, movieBytes);
    originals.set(movieSource, movieBytes);
    const movieTarget = path.join(movieRoot, "FixtureMovie.2020.mkv");
    const mapping = (
      filePath: string,
      targetPath: string,
      targetRoot: string,
      domain: string,
      representationTarget: string
    ): PlanItemInput => ({
      filePath,
      targetPath,
      targetRoot,
      domain,
      representationTarget,
      identityRevision: null,
      strategy: "copy",
      sizeBytes: readFileSync(filePath).length,
      preserveSource: true,
      ownershipExpectation: "unknown:0",
      ops: ["mkdir(target dir)", "copy(source -> target)"],
      warnings: [],
      storageDeltaBytes: readFileSync(filePath).length,
    });
    // Seed the generic immutable store to represent a plan persisted before Book naming witnesses.
    const plan = await new WorkbenchPlanStore(ctx.handle.db).create(
      [
        mapping(movieSource, movieTarget, movieRoot, "movie", "movie:hd"),
        mapping(source, destination(), bookRoot, "book", "book:epub"),
      ],
      { origin: "manual", safeMode: false }
    );
    const before = await effectsSnapshot();
    const result = await runtime.workbench.executePlan(plan.id, { safeMode: false });
    expect(result).toMatchObject({ stale: true, planOnly: true, imported: 0 });
    expect(result.results).toHaveLength(2);
    expect(result.results.every((item) => item.status === "skipped")).toBe(true);
    expect(result.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "PLAN_STALE", itemId: plan.items[1]!.id }),
      ])
    );
    expect(await effectsSnapshot()).toEqual(before);
  });

  it("rolls back plan rows and an insertion-triggered template change during post-admission", async () => {
    const candidate = await analyze();
    const before = await fullSnapshot();
    await sql
      .raw(
        `create trigger book_workbench_naming_drift after insert on workbench_plan_items
       when new.domain = 'book' begin
       update app_settings set value = ' {Title} ' where key = 'naming.bookFile'; end`
      )
      .execute(ctx.handle.db);
    try {
      const response = await persist(candidate);
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().message).toMatch(/naming|template|review/i);
      expect(await fullSnapshot()).toEqual(before);
    } finally {
      await sql`drop trigger book_workbench_naming_drift`.execute(ctx.handle.db);
    }
  });

  it("refuses analysis if configuration changes after the real analyzer produces its result", async () => {
    const before = await effectsSnapshot();
    const original = CandidateAnalyzer.prototype.analyze;
    let changed = false;
    const spy = vi.spyOn(CandidateAnalyzer.prototype, "analyze").mockImplementation(async function (
      this: CandidateAnalyzer,
      ...args: Parameters<CandidateAnalyzer["analyze"]>
    ) {
      const candidates = await original.apply(this, args);
      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.match?.domain).toBe("book");
      await saveBookFile(changedBookFile);
      changed = true;
      return candidates;
    });
    try {
      const response = await scan();
      expect(changed).toBe(true);
      expect(response.statusCode, response.body).toBe(409);
      expect(await effectsSnapshot()).toEqual(before);
      expect(await ctx.handle.db.selectFrom("workbench_plans").selectAll().execute()).toEqual([]);
      expect(await ctx.handle.db.selectFrom("workbench_plan_items").selectAll().execute()).toEqual(
        []
      );
    } finally {
      spy.mockRestore();
    }
  });
});

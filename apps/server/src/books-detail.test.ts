import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository, MetadataRepository } from "@mediarr/domain";
import { bookResourceRef } from "@mediarr/books";
import type { MetadataProvider } from "@mediarr/metadata";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let fixtureRoot: string;
let cookie: string;
let workId: string;

beforeAll(async () => {
  fixtureRoot = mkdtempSync(path.join(tmpdir(), "mediarr-books-detail-"));
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, {
    dataDir: fixtureRoot,
    appConfig: { allowPrivateHosts: [] },
  });
  app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: fixtureRoot,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(fixtureRoot, "no-dist"),
  });
  await app.ready();

  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((value) => value.name === "mediarr_session")!.value}`;

  const books = new BookRepository(dbCtx.handle.db);
  const authorId = await books.createAuthor({ name: "Ursula K. Le Guin" });
  workId = await books.addWork(authorId, {
    title: "A Wizard of Earthsea",
    firstPublishedYear: 1968,
  });
  const editionId = await books.addEdition(workId, {
    kind: "ebook",
    isbn: "9780547773742",
    language: "en",
    editionName: "50th Anniversary Edition",
  });
  const asset = await new FileAssetRepository(dbCtx.handle.db).upsertByPath({
    path: path.join(fixtureRoot, "media", "books", "A Wizard of Earthsea.epub"),
    sizeBytes: 2_048,
    importQuality: "EPUB",
  });
  await books.attachFormatAsset(editionId, asset.id, "epub");

  const metadata = new MetadataRepository(dbCtx.handle.db);
  await metadata.setField(workId, "title", "A Wizard of Earthsea", {
    provider: "openlibrary",
    confidence: 0.95,
  });
  await metadata.recordCandidate(workId, "title", "Wizard of Earthsea", "epub-opf", 0.85);
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("Books work detail", () => {
  it("reports deduplicated work and current edition disk totals without changing attachments", async () => {
    const db = dbCtx.handle.db;
    const books = new BookRepository(db);
    const author = await books.createAuthor({ name: "Disk evidence author" });
    const work = await books.addWork(author, { title: "Disk evidence work" });
    const known = await books.addEdition(work, { kind: "ebook", editionName: "Known" });
    const sharedEdition = await books.addEdition(work, { kind: "ebook", editionName: "Shared asset" });
    const unknown = await books.addEdition(work, { kind: "ebook", editionName: "Unknown" });
    const empty = await books.addEdition(work, { kind: "ebook", editionName: "Empty" });
    const files = new FileAssetRepository(db);
    const shared = await files.upsertByPath({ path: path.join(fixtureRoot, "shared.epub"), sizeBytes: 100 });
    const second = await files.upsertByPath({ path: path.join(fixtureRoot, "second.pdf"), sizeBytes: 250 });
    const missing = await files.upsertByPath({ path: path.join(fixtureRoot, "missing.epub"), sizeBytes: 1000 });
    const invalid = await files.upsertByPath({ path: path.join(fixtureRoot, "unknown.epub"), sizeBytes: -1 });
    await books.attachFormatAsset(known, shared.id, "epub");
    await books.attachFormatAsset(sharedEdition, shared.id, "epub");
    await books.attachFormatAsset(known, second.id, "pdf");
    await books.attachFormatAsset(known, missing.id, "epub");
    await books.attachFormatAsset(unknown, invalid.id, "epub");
    await db.updateTable("file_assets").set({ missing_since: "2026-01-01T00:00:00.000Z" }).where("id", "=", missing.id).execute();
    const attachments = await db.selectFrom("edition_format_assets").selectAll().execute();
    const read = async () => {
      const response = await app.inject({ method: "GET", url: `/api/v1/books/works/${work}`, headers: { cookie } });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().work as { sizeBytes?: number | null; editions: { id: string; sizeBytes?: number | null }[] };
    };
    const first = await read();
    const rows = first.editions;
    expect(first.sizeBytes).toBeNull();
    expect(rows.find((edition) => edition.id === known)?.sizeBytes).toBe(350);
    expect(rows.find((edition) => edition.id === sharedEdition)?.sizeBytes).toBe(100);
    expect(rows.find((edition) => edition.id === unknown)?.sizeBytes).toBeNull();
    expect(rows.find((edition) => edition.id === empty)?.sizeBytes).toBe(0);
    await db.updateTable("file_assets").set({ size_bytes: 0 }).where("id", "=", invalid.id).execute();
    const zero = await read();
    expect(zero.editions.find((edition) => edition.id === unknown)?.sizeBytes).toBe(0);
    expect(zero.sizeBytes).toBe(350);
    expect(await db.selectFrom("edition_format_assets").selectAll().execute()).toEqual(attachments);
  });
  it("registers provider enrichment as a governed background workload", () => {
    expect(runtime.engine.hasHandler("books.enrich")).toBe(true);
    const profile = runtime.governor.profileFor({
      type: "books.enrich",
      payload: JSON.stringify({ provider: "openlibrary", workIdentityId: workId }),
      workload: null,
    });
    expect(profile).toMatchObject({ workload: "enrichment", resourceClass: "net" });
    expect(profile.keys).toContain("provider:openlibrary");
  });

  it("returns Edition/files plus selected and conflicting provenance in bounded form", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/books/works/${workId}`,
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as {
      work: {
        editions: {
          isbn: string | null;
          assets: { format: string; file: { path: string; size_bytes: number } }[];
        }[];
      };
      metadata: {
        field: string;
        value: unknown;
        sourceProvider: string;
        candidates: { value: unknown; sourceProvider: string }[];
      }[];
    };

    expect(body.work.editions).toHaveLength(1);
    expect(body.work.editions[0]).toMatchObject({ isbn: "9780547773742" });
    expect(body.work.editions[0]!.assets[0]).toMatchObject({
      format: "epub",
      file: { size_bytes: 2_048 },
    });
    expect(body.metadata).toEqual([
      expect.objectContaining({
        field: "title",
        value: "A Wizard of Earthsea",
        sourceProvider: "openlibrary",
        candidates: [
          expect.objectContaining({ value: "Wizard of Earthsea", sourceProvider: "epub-opf" }),
        ],
      }),
    ]);
  });

  it("durably enqueues one idempotent enrichment job and provider failure cannot roll back import", async () => {
    const localRoot = mkdtempSync(path.join(tmpdir(), "mediarr-books-runtime-enrichment-"));
    const localDb = await createSqliteTestDb();
    let providerCalls = 0;
    const offlineOpenLibrary: MetadataProvider = {
      key: "openlibrary",
      domains: ["book", "audiobook"],
      async fetch() {
        providerCalls++;
        throw new Error("offline Open Library fixture");
      },
    };
    const localRuntime = createRuntime(localDb.handle.db, {
      pollMs: 10,
      dataDir: localRoot,
      appConfig: { allowPrivateHosts: [] },
      testOpenLibraryProvider: offlineOpenLibrary,
    });
    let started = false;
    try {
      const books = new BookRepository(localDb.handle.db);
      const authorId = await books.createAuthor({ name: "Runtime Author" });
      const localWorkId = await books.addWork(authorId, {
        title: "Runtime Book",
        firstPublishedYear: 2026,
      });
      const downloadDir = path.join(localRoot, "downloads");
      mkdirSync(downloadDir, { recursive: true });
      const sourcePath = path.join(downloadDir, "Runtime Author - Runtime Book.pdf");
      writeFileSync(sourcePath, Buffer.from("%PDF-1.7\nruntime fixture\n%%EOF"));
      await localDb.handle.db
        .insertInto("download_clients")
        .values({
          id: "runtime-books-client",
          name: "runtime books fixture",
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
          settings: JSON.stringify({
            pathMappings: [{ remotePrefix: downloadDir, localPrefix: downloadDir }],
          }),
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      const grabId = randomUUID();
      await localDb.handle.db
        .insertInto("grabs")
        .values({
          id: grabId,
          release_title: "Runtime Author - Runtime Book (pdf)",
          resource_ref: bookResourceRef(localWorkId, null),
          indexer_id: null,
          download_client_id: "runtime-books-client",
          external_client_job_id: null,
          status: "completed",
          grabbed_at: nowIso(),
          completed_at: nowIso(),
          import_plan_id: null,
          correlation_id: randomUUID(),
          stall_strikes: null,
          last_progress: 1,
          last_progress_at: nowIso(),
          failure_reason: null,
          output_path: sourcePath,
          representation_slot: "pdf",
          representation_slot_id: null,
          representation_slot_key: "pdf",
          idempotency_key: `runtime-book:${localWorkId}:pdf`,
        })
        .execute();

      const imported = await localRuntime.orchestrator.importCompleted(grabId);
      expect(imported.status, imported.reason ?? "").toBe("imported");
      expect(imported.importedFiles).toHaveLength(1);
      expect(existsSync(imported.importedFiles[0]!)).toBe(true);

      const jobsBeforeFailure = await localDb.handle.db
        .selectFrom("jobs")
        .selectAll()
        .where("type", "=", "books.enrich")
        .execute();
      expect(jobsBeforeFailure).toHaveLength(1);
      expect(jobsBeforeFailure[0]).toMatchObject({
        idempotency_key: `book-enrich:${localWorkId}`,
        resource_ref: `book-work:${localWorkId}`,
        workload: "enrichment",
        status: "queued",
      });
      const attachmentBefore = await localDb.handle.db
        .selectFrom("edition_format_assets")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(attachmentBefore.format).toBe("pdf");

      await localRuntime.start();
      started = true;
      const deadline = Date.now() + 8_000;
      let attempted = jobsBeforeFailure[0]!;
      while (Date.now() < deadline) {
        attempted = await localDb.handle.db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", jobsBeforeFailure[0]!.id)
          .executeTakeFirstOrThrow();
        if (attempted.attempt >= 1 && attempted.status !== "running") break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(providerCalls).toBeGreaterThan(0);
      expect(attempted.attempt).toBeGreaterThanOrEqual(1);
      expect(attempted.status).toBe("queued");
      expect(attempted.error).toContain("temporarily unavailable");

      const [attachmentAfter, jobsAfterFailure] = await Promise.all([
        localDb.handle.db
          .selectFrom("edition_format_assets")
          .selectAll()
          .where("edition_id", "=", attachmentBefore.edition_id)
          .where("file_asset_id", "=", attachmentBefore.file_asset_id)
          .executeTakeFirstOrThrow(),
        localDb.handle.db
          .selectFrom("jobs")
          .selectAll()
          .where("type", "=", "books.enrich")
          .execute(),
      ]);
      expect(attachmentAfter).toEqual(attachmentBefore);
      expect(existsSync(imported.importedFiles[0]!)).toBe(true);
      expect(jobsAfterFailure).toHaveLength(1);

      expect((await localRuntime.orchestrator.importCompleted(grabId)).status).toBe("imported");
      expect(
        await localDb.handle.db
          .selectFrom("jobs")
          .select("id")
          .where("type", "=", "books.enrich")
          .execute()
      ).toHaveLength(1);
    } finally {
      if (started) await localRuntime.stop();
      await localDb.cleanup();
      rmSync(localRoot, { recursive: true, force: true });
    }
  });
});

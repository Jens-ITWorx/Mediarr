import { mkdtemp, writeFile, rm, readFile, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "../app.js";
import { createRuntime } from "./runtime.js";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { OwnershipGraph, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import { analyzeBookDocumentFile, projectBookDocumentFacts } from "./bookFileFacts.js";
import { inspectBookPdfFacts } from "./bookPdfFacts.js";
import * as BookFileFacts from "./bookFileFacts.js";
let directory: string | undefined;
let ctx: TestDbContext | undefined;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});
function pdf(encrypted = false) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Resources << >> >>",
  ];
  if (encrypted)
    objects.push(
      `<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${"00".repeat(32)}> /U <${"00".repeat(32)}> >>`
    );
  let text = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${encrypted ? `/Encrypt 4 0 R /ID [<${"00".repeat(16)}> <${"00".repeat(16)}>]` : ""} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}
async function fixture() {
  directory = await mkdtemp(path.join(os.tmpdir(), "mediarr-book-pdf-facts-"));
  const file = path.join(directory, "book.pdf");
  await writeFile(file, pdf());
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const books = new BookRepository(db);
  const author = await books.createAuthor({ name: "Author" });
  const work = await books.addWork(author, { title: "Book" });
  const edition = await books.addEdition(work, { kind: "ebook" });
  const identity = await statIdentity(file);
  const asset = await new FileAssetRepository(db).upsertByPath({
    path: file,
    ...identity,
    mediaInfo: { retained: "other metadata" },
  });
  await books.attachFormatAsset(edition, asset.id, "pdf");
  await new OwnershipGraph(db).ingestLibraryFile(asset.id, file, identity);
  const roots: RegisteredRoot[] = [
    { id: "book-root", kind: "library", domain: "book", path: directory, writable: true },
  ];
  return { db, asset, roots, file, work };
}
it("uses the isolated actual PDF parser for page tree/encryption evidence and refuses unsupported/corrupt inputs", async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "mediarr-book-pdf-inspect-"));
  const file = path.join(directory, "book.pdf");
  await writeFile(file, pdf());
  expect(await inspectBookPdfFacts(file)).toMatchObject({
    status: "verified",
    pageCount: 1,
    pageCountSource: "pdf-page-tree",
    drm: { status: "clear" },
  });
  await writeFile(file, pdf(true));
  expect(await inspectBookPdfFacts(file)).toMatchObject({
    pageCount: null,
    drm: { status: "detected", evidence: "pdf-password-required" },
  });
  await writeFile(file, "%PDF-1.4\nnot a valid document");
  expect((await inspectBookPdfFacts(file)).drm.status).toBe("unknown");
});
it("runs actual governed book analysis, preserves metadata and projects only current evidence through the authenticated API", async () => {
  const { db, asset, roots, file, work } = await fixture();
  const before = await readFile(file);
  const beforeStat = await lstat(file);
  expect(
    await analyzeBookDocumentFile(db, asset, {
      roots: () => roots,
      assertActive: async () => undefined,
    })
  ).toEqual({ handled: true, analyzed: true });
  const raw = await db
    .selectFrom("file_assets")
    .select("media_info")
    .where("id", "=", asset.id)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(raw.media_info!).retained).toBe("other metadata");
  expect((await projectBookDocumentFacts(db, [asset], () => roots)).get(asset.id)).toMatchObject({
    status: "verified",
    pageCount: 1,
    drm: { status: "clear" },
  });
  expect(await readFile(file)).toEqual(before);
  expect((await lstat(file)).mtimeMs).toBe(beforeStat.mtimeMs);
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_DATA_DIR: path.join(directory!, "app-data"),
    MEDIARR_BOOK_ROOT: directory!,
  });
  const ffprobe = vi.fn(async () => {
    throw new Error("Document must not use ffprobe");
  });
  const runtime = createRuntime(db, {
    dataDir: config.dataDir,
    appConfig: config,
    pollMs: 10,
    ffprobeRunner: ffprobe,
  });
  runtime.governor.setExternalPressure(null);
  await runtime.mode.setObserve(false);
  const jobId = await runtime.engine.enqueue("media.analyze", { paths: [file] });
  await runtime.engine.start();
  try {
    await expect
      .poll(async () => (await runtime.engine.get(jobId))?.status, { timeout: 10000, interval: 20 })
      .toBe("succeeded");
    expect(ffprobe).not.toHaveBeenCalled();
    expect(
      await db
        .selectFrom("jobs")
        .select("id")
        .where("parent_job_id", "=", jobId)
        .where("type", "=", "media.integrity")
        .execute()
    ).toEqual([]);
    expect(JSON.parse((await runtime.engine.get(jobId))!.result!).documentsAnalyzed).toBe(1);
  } finally {
    await runtime.engine.stop();
  }
  const app = await buildApp({ config, dbHandle: ctx!.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "disposable-fixture-password" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/books/works/${work}`,
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    const projected = response.json().work.editions[0].assets[0].file;
    expect(projected).toMatchObject({
      sizeBytes: asset.size_bytes,
      documentFacts: { pageCount: 1, drm: { status: "clear" } },
    });
    expect(JSON.parse(projected.media_info)).toEqual({ retained: "other metadata" });
    expect(response.json().work.editions[0].matchingFileFormats).toEqual(["pdf"]);
    // Another edition with an uninspected current PDF prevents a guessed unique-file recommendation.
    const books = new BookRepository(db), otherEdition = await books.addEdition(work, { kind: "ebook", editionName: "Uninspected variant" });
    const otherPath = path.join(directory!, "uninspected.pdf"); await writeFile(otherPath, pdf());
    const otherIdentity = await statIdentity(otherPath);
    const otherAsset = await new FileAssetRepository(db).upsertByPath({ path: otherPath, ...otherIdentity });
    await books.attachFormatAsset(otherEdition, otherAsset.id, "pdf");
    await new OwnershipGraph(db).ingestLibraryFile(otherAsset.id, otherPath, otherIdentity);
    const ambiguous = await app.inject({ method: "GET", url: `/api/v1/books/works/${work}`, headers: { cookie } });
    expect(ambiguous.statusCode, ambiguous.body).toBe(200);
    expect(ambiguous.json().work.editions.every((edition: { matchingFileFormats: string[] }) => edition.matchingFileFormats.length === 0)).toBe(true);
    const original = BookFileFacts.projectBookDocumentFacts;
    const revoked = vi
      .spyOn(BookFileFacts, "projectBookDocumentFacts")
      .mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        await db
          .updateTable("users")
          .set({ disabled_at: new Date().toISOString() })
          .where("id", "=", setup.json().user.id)
          .execute();
        return result;
      });
    try {
      const denied = await app.inject({
        method: "GET",
        url: `/api/v1/books/works/${work}`,
        headers: { cookie },
      });
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.json().work).toBeUndefined();
    } finally {
      revoked.mockRestore();
    }
  } finally {
    await app.close();
  }
  expect(
    (
      await projectBookDocumentFacts(db, [asset], () => [
        ...roots,
        {
          id: "library:adult",
          kind: "library",
          domain: "adult",
          path: directory!,
          writable: false,
        },
      ])
    ).get(asset.id)?.drm.status
  ).toBe("unknown");
  await db
    .updateTable("ownership_claims")
    .set({ active: 0 })
    .where("owner_ref", "=", asset.id)
    .execute();
  expect((await projectBookDocumentFacts(db, [asset], () => roots)).get(asset.id)?.drm.status).toBe(
    "unknown"
  );
  await writeFile(file, Buffer.concat([await readFile(file), Buffer.from("\n% changed bytes\n")]));
  const changed = await statIdentity(file);
  await new FileAssetRepository(db).upsertByPath({ path: file, ...changed });
  await new OwnershipGraph(db).ingestLibraryFile(asset.id, file, changed);
  expect((await projectBookDocumentFacts(db, [asset], () => roots)).get(asset.id)).toMatchObject({
    status: "unknown",
    reason: "document-source-changed",
    drm: { status: "unknown" },
  });
});
it.each(["changed-bytes", "metadata-cas", "processing-hold"])(
  "refuses stale %s analysis without overwriting current metadata",
  async (change) => {
    const { db, asset, roots, file } = await fixture();
    let calls = 0;
    const active = async () => {
      if (++calls === 2) {
        if (change === "changed-bytes") await writeFile(file, "replaced document");
        else if (change === "metadata-cas")
          await db
            .updateTable("file_assets")
            .set({ media_info: JSON.stringify({ retained: "new observation" }) })
            .where("id", "=", asset.id)
            .execute();
        else
          await db
            .updateTable("file_assets")
            .set({ post_processing_until: new Date(Date.now() + 60_000).toISOString() })
            .where("id", "=", asset.id)
            .execute();
      }
    };
    await expect(
      analyzeBookDocumentFile(db, asset, { roots: () => roots, assertActive: active })
    ).rejects.toThrow(/changed/);
    const row = await db
      .selectFrom("file_assets")
      .select("media_info")
      .where("id", "=", asset.id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.media_info!).documentFacts).toBeUndefined();
    expect(JSON.parse(row.media_info!).retained).toBe(
      change === "metadata-cas" ? "new observation" : "other metadata"
    );
  }
);

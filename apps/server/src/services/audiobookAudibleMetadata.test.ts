import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { AudiobookRepository, getAudiobookChapterMetadata } from "@mediarr/audiobooks";
import { OwnershipGraph, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import { loadConfig } from "@mediarr/config";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
import { analyzeCurrentMediaAsset } from "./mediaAnalysisEvidence.js";
import {
  previewAudiobookAudibleMetadata,
  saveAudiobookAudibleMetadata,
} from "./audiobookAudibleMetadata.js";
import { approvedAudibleCover } from "./artwork-selection-evidence.js";
const asin = "B002V0QK4C",
  chapters = [
    { idx: 0, title: "Chapter 1", startSeconds: 0, endSeconds: 60 },
    { idx: 1, title: "Chapter 2", startSeconds: 60, endSeconds: 120 },
  ];
const metadata = {
  asin,
  title: "Exact provider title",
  subtitle: null,
  narrator: "Exact narrator credit",
  cover: "https://m.media-amazon.com/images/I/81E153-vqwL.jpg",
  runtimeSeconds: 120,
  chapters: chapters.map((chapter, idx) => ({
    ...chapter,
    title: ["Beginning", "A choice"][idx]!,
  })),
};
let ctx: TestDbContext | undefined, directory: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx?.cleanup();
  ctx = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});
async function fixture() {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  directory = await mkdtemp(path.join(os.tmpdir(), "mediarr-audible-"));
  const books = new BookRepository(db),
    author = await books.createAuthor({ name: "Author" }),
    work = await books.addWork(author, { title: "Book" });
  const repo = new AudiobookRepository(db),
    edition = await repo.createEdition({
      workIdentityId: work,
      totalDurationSeconds: 120,
      identifiers: [{ type: "audible-asin", value: asin, provider: "manual" }],
    });
  const representation = await repo.createRepresentation({
    editionIdentityId: edition,
    kind: "single-file",
    source: "acquired",
    isDefault: true,
  });
  const file = path.join(directory, "book.m4b");
  await writeFile(file, "disposable unchanged audiobook");
  const asset = await new FileAssetRepository(db).upsertByPath({
    path: file,
    ...(await statIdentity(file)),
  });
  await new OwnershipGraph(db).ingestLibraryFile(asset.id, file);
  await repo.addPart({
    representationId: representation,
    part: 1,
    status: "present",
    fileAssetId: asset.id,
    durationSeconds: 120,
  });
  await repo.setRepresentationStatus(representation, "filled", {
    partCount: 1,
    totalDurationSeconds: 120,
  });
  await repo.setChapters(
    edition,
    chapters.map((chapter) => ({
      ...chapter,
      source: "manual",
      locked: true,
      provenance: "fixture",
    }))
  );
  await analyzeCurrentMediaAsset(
    db,
    asset,
    { signal: new AbortController().signal, assertActive: async () => undefined },
    async () =>
      JSON.stringify({
        format: { duration: "120" },
        streams: [{ codec_type: "audio", codec_name: "aac" }],
      })
  );
  const integrationId = randomUUID(),
    now = nowIso();
  await db
    .insertInto("integrations")
    .values({
      id: integrationId,
      kind: "audiobookshelf",
      name: "ABS",
      settings: "{}",
      enabled: 1,
      last_health: null,
      last_health_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  const roots: RegisteredRoot[] = [
      { id: "audio", kind: "library", domain: "audiobook", path: directory, writable: true },
    ],
    input = { integrationId, asin, representationId: representation };
  return {
    db,
    repo,
    edition,
    representation,
    file,
    asset,
    roots,
    input,
    read: vi.fn(async () => metadata),
  };
}
it("reviews exact source-bound metadata, preserves bytes, canonical identity and non-generic titles, and saves selected facts via existing manual writers", async () => {
  const f = await fixture(),
    original = await readFile(f.file);
  await f.repo.setChapters(
    f.edition,
    chapters.map((chapter, idx) => ({
      ...chapter,
      title: idx ? "My retained title" : chapter.title,
      source: "manual",
      locked: true,
      provenance: "fixture",
    }))
  );
  const result = await previewAudiobookAudibleMetadata(
    f.db,
    f.edition,
    f.input,
    "actor",
    () => f.roots,
    f.read
  );
  expect(result).toMatchObject({
    status: "ready",
    chapterChanges: [{ idx: 0, title: "Beginning" }],
    narratorChanged: true,
    coverChanged: true,
    proposed: { coverAvailable: true },
  });
  expect(result.proposed?.coverUrl).toMatch(/^\/api\/v1\/artwork\/search\//);
  expect(JSON.stringify(result)).not.toContain("m.media-amazon.com");
  const request = {
    previewToken: result.previewToken!,
    applyNarrator: true,
    applyChapterTitles: true,
    applyCover: true,
  };
  await expect(
    saveAudiobookAudibleMetadata(
      f.db,
      f.edition,
      request,
      "other-actor",
      () => f.roots,
      async () => undefined
    )
  ).rejects.toThrow(/changed/);
  const saved = await saveAudiobookAudibleMetadata(
    f.db,
    f.edition,
    request,
    "actor",
    () => f.roots,
    async () => undefined
  );
  expect(saved).toMatchObject({
    narratorApplied: true,
    chapterTitlesApplied: true,
    coverApplied: true,
  });
  expect(saved.coverUrl).toMatch(/^\/api\/v1\/artwork\/poster\//);
  expect(
    (await getAudiobookChapterMetadata(f.db, f.edition)).chapters.map((chapter) => [
      chapter.title,
      chapter.startSeconds,
      chapter.endSeconds,
      chapter.provenance,
    ])
  ).toEqual([
    ["Beginning", 0, 60, "api:reviewed-audible-titles"],
    ["My retained title", 60, 120, "api:reviewed-audible-titles"],
  ]);
  expect(await f.repo.listNarrators(f.edition)).toEqual(["Exact narrator credit"]);
  expect(await readFile(f.file)).toEqual(original);
  expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  expect(f.read).toHaveBeenCalledTimes(1);
  await expect(
    saveAudiobookAudibleMetadata(
      f.db,
      f.edition,
      request,
      "actor",
      () => f.roots,
      async () => undefined
    )
  ).rejects.toThrow(/changed/);
});
it("refuses missing alias, provider/timeline mismatch, current ownership and config drift; never promotes request ASIN or overwrites locked covers implicitly", async () => {
  const f = await fixture();
  const controller = new AbortController();
  await expect(
    previewAudiobookAudibleMetadata(
      f.db,
      f.edition,
      f.input,
      "actor",
      () => f.roots,
      async () => {
        controller.abort();
        return metadata;
      },
      controller.signal
    )
  ).rejects.toThrow();
  const preview = () =>
    previewAudiobookAudibleMetadata(f.db, f.edition, f.input, "actor", () => f.roots, f.read);
  f.read.mockResolvedValueOnce({ ...metadata, asin: "B000000000" });
  expect((await preview()).reasonCodes).toContain("exact-provider-asin-unavailable");
  f.read.mockResolvedValueOnce({ ...metadata, runtimeSeconds: 121 });
  expect((await preview()).chapterReasonCodes).toContain("exact-provider-timeline-unavailable");
  const p = await preview();
  await f.db.updateTable("integrations").set({ settings: '{"changed":true}' }).execute();
  await expect(
    saveAudiobookAudibleMetadata(
      f.db,
      f.edition,
      { previewToken: p.previewToken!, applyNarrator: true, applyChapterTitles: false },
      "actor",
      () => f.roots,
      async () => undefined
    )
  ).rejects.toThrow(/changed/);
  const beforeSidecar = await preview();
  const sidecar = path.join(directory!, "cover.jpg");
  await writeFile(sidecar, "new current local cover");
  await expect(
    saveAudiobookAudibleMetadata(
      f.db,
      f.edition,
      {
        previewToken: beforeSidecar.previewToken!,
        applyNarrator: false,
        applyChapterTitles: false,
        applyCover: true,
      },
      "actor",
      () => f.roots,
      async () => undefined
    )
  ).rejects.toThrow(/cover changed/);
  await rm(sidecar);
  const now = nowIso();
  await f.db
    .insertInto("metadata_fields")
    .values({
      identity_id: f.edition,
      field: "poster",
      value: JSON.stringify("https://covers.openlibrary.org/b/id/1-L.jpg"),
      source_provider: "manual",
      source_id: "manual:fixture",
      fetched_at: now,
      confidence: 1,
      locked: 1,
      locked_at: now,
      stale: 0,
    })
    .execute();
  const locked = await preview();
  expect(locked.coverLocked).toBe(true);
  await expect(
    saveAudiobookAudibleMetadata(
      f.db,
      f.edition,
      {
        previewToken: locked.previewToken!,
        applyNarrator: false,
        applyChapterTitles: false,
        applyCover: true,
      },
      "actor",
      () => f.roots,
      async () => undefined
    )
  ).rejects.toThrow(/locked/);
  expect(
    (
      await saveAudiobookAudibleMetadata(
        f.db,
        f.edition,
        {
          previewToken: locked.previewToken!,
          applyNarrator: false,
          applyChapterTitles: false,
          applyCover: true,
          replaceLockedCover: true,
        },
        "actor",
        () => f.roots,
        async () => undefined
      )
    ).coverApplied
  ).toBe(true);
  await f.db
    .updateTable("ownership_claims")
    .set({ active: 0 })
    .where("owner_ref", "=", f.asset.id)
    .execute();
  expect((await preview()).reasonCodes).toContain("source-ownership-unverified");
  await new OwnershipGraph(f.db).ingestLibraryFile(f.asset.id, f.file);
  const current = await preview();
  await writeFile(f.file, "changed current bytes");
  await expect(
    saveAudiobookAudibleMetadata(
      f.db,
      f.edition,
      { previewToken: current.previewToken!, applyNarrator: false, applyChapterTitles: true },
      "actor",
      () => f.roots,
      async () => undefined
    )
  ).rejects.toThrow(/changed/);
  await f.db.deleteFrom("external_aliases").where("namespace", "=", "audible.asin").execute();
  expect((await preview()).reasonCodes).toContain("exact-edition-asin-required");
  for (const cover of [
    "https://m.media-amazon.com.evil/images/I/x.jpg",
    "https://other.amazon.com/images/I/x.jpg",
    "http://m.media-amazon.com/images/I/x.jpg",
    "https://m.media-amazon.com/images/I/x.jpg?redirect=x",
    "https://m.media-amazon.com/private/x.jpg",
  ])
    expect(approvedAudibleCover(cover)).toBeNull();
});
it("keeps actual API preview read-only under Observe, rejects media writes and re-proves current actor after provider read", async () => {
  const f = await fixture(),
    config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DATA_DIR: path.join(directory!, "app-data"),
      MEDIARR_AUDIOBOOK_ROOT: directory!,
    });
  const runtime = createRuntime(f.db, { dataDir: config.dataDir, appConfig: config });
  const read = vi.spyOn(runtime, "audiobookAudibleMetadata").mockImplementation(f.read);
  const app = await buildApp({ config, dbHandle: ctx!.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "disposable-audible-password" },
      }),
      headers = {
        cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
      },
      url = `/api/v1/audiobooks/${f.edition}/audible-proposal`;
    await runtime.mode.setObserve(true);
    const p = await app.inject({
      method: "POST",
      url: `${url}/preview`,
      headers,
      payload: f.input,
    });
    expect(p.statusCode, p.body).toBe(200);
    expect(p.json().status).toBe("ready");
    expect(await f.repo.listNarrators(f.edition)).toEqual([]);
    expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect([403, 503]).toContain(
      (
        await app.inject({
          method: "PUT",
          url,
          headers,
          payload: {
            previewToken: p.json().previewToken,
            applyNarrator: true,
            applyChapterTitles: true,
          },
        })
      ).statusCode
    );
    await runtime.mode.setObserve(false);
    const saved = await app.inject({
      method: "PUT",
      url,
      headers,
      payload: {
        previewToken: p.json().previewToken,
        applyNarrator: true,
        applyChapterTitles: true,
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    read.mockImplementationOnce(async () => {
      await f.db.updateTable("users").set({ disabled_at: nowIso() }).execute();
      return metadata;
    });
    expect(
      (await app.inject({ method: "POST", url: `${url}/preview`, headers, payload: f.input }))
        .statusCode
    ).toBe(403);
  } finally {
    await app.close();
  }
});

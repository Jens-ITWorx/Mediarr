import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm, mkdir, link } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { OwnershipGraph, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import { loadConfig } from "@mediarr/config";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
import {
  previewReaderBinding,
  saveReaderBinding,
  readReaderProgress,
  type ReaderProgressRead,
} from "./readingProgress.js";
let ctx: TestDbContext | undefined, dir: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx?.cleanup();
  ctx = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});
async function fixture() {
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(os.tmpdir(), "mediarr-reader-status-"));
  const db = ctx.handle.db,
    books = new BookRepository(db),
    author = await books.createAuthor({ name: "Author" }),
    work = await books.addWork(author, { title: "Book" }),
    edition = await books.addEdition(work, { kind: "ebook" });
  const file = path.join(dir, "book.epub");
  await writeFile(file, "disposable unchanged book");
  const identity = await statIdentity(file),
    asset = await new FileAssetRepository(db).upsertByPath({ path: file, ...identity });
  await books.attachFormatAsset(edition, asset.id, "epub");
  await new OwnershipGraph(db).ingestLibraryFile(asset.id, file, identity);
  const integrationId = randomUUID(),
    now = nowIso(),
    settings = {
      url: "https://reader.example",
      apiKey: "private-key",
      userId: "user-1",
      pathMappings: [{ mediarrPath: dir, serverPath: "/server/books" }],
    };
  await db
    .insertInto("integrations")
    .values({
      id: integrationId,
      kind: "komga",
      name: "Household reader",
      settings: JSON.stringify(settings),
      enabled: 1,
      last_health: null,
      last_health_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  const remote = {
    account: { id: "user-1", name: "private@example.invalid" },
    item: {
      id: "remote-book",
      files: [
        {
          path: "/server/books/book.epub",
          sizeBytes: Number(asset.size_bytes),
          modifiedAt: new Date(Math.floor(Date.parse(identity.mtime!) / 1000) * 1000).toISOString(),
        },
      ],
      state: "reading" as const,
      pagesRead: 25,
      pagesTotal: 100,
      observedModifiedAt: "2026-11-16T10:00:00Z",
    },
  };
  const read = vi.fn<ReaderProgressRead>(async () => remote),
    roots: RegisteredRoot[] = [
      { id: "book-root", kind: "library", domain: "book", path: dir, writable: true },
    ];
  return { db, books, work, edition, file, asset, integrationId, settings, remote, read, roots };
}
it("saves only reviewed exact source/account mappings, retains null-to-created CAS and reuses current binding without media or watched-state writes", async () => {
  const f = await fixture(),
    original = await readFile(f.file),
    preview = () =>
      previewReaderBinding(
        f.db,
        f.integrationId,
        f.asset.id,
        "remote-book",
        "actor",
        () => f.roots,
        f.read
      ),
    before = await preview(),
    parallel = await preview();
  expect(before).toMatchObject({
    status: "ready",
    existingRevision: null,
    source: { domain: "book", identityId: f.edition, parentId: f.work },
    progress: { state: "reading", pagesRead: 25, pagesTotal: 100 },
  });
  expect(JSON.stringify(before)).not.toMatch(/private-key|private@example|user-1|server\/books/);
  expect(await f.db.selectFrom("reader_item_bindings").selectAll().execute()).toEqual([]);
  await expect(
    saveReaderBinding(
      f.db,
      f.integrationId,
      before.previewToken!,
      "other-actor",
      () => f.roots,
      f.read,
      async () => undefined
    )
  ).rejects.toThrow(/changed/);
  await saveReaderBinding(
    f.db,
    f.integrationId,
    before.previewToken!,
    "actor",
    () => f.roots,
    f.read,
    async () => undefined
  );
  await expect(
    saveReaderBinding(
      f.db,
      f.integrationId,
      parallel.previewToken!,
      "actor",
      () => f.roots,
      f.read,
      async () => undefined
    )
  ).rejects.toThrow(/changed/);
  const read = await readReaderProgress(f.db, f.integrationId, f.asset.id, () => f.roots, f.read);
  expect(read).toMatchObject({
    reasonCode: null,
    progress: { state: "reading", pagesRead: 25, pagesTotal: 100 },
  });
  expect(JSON.stringify(read)).not.toMatch(
    /private-key|private@example|user-1|remote-book|server\/books/
  );
  const update = await preview();
  await f.db
    .updateTable("reader_item_bindings")
    .set({ updated_at: "2030-01-01T00:00:00Z" })
    .execute();
  await expect(
    saveReaderBinding(
      f.db,
      f.integrationId,
      update.previewToken!,
      "actor",
      () => f.roots,
      f.read,
      async () => undefined
    )
  ).rejects.toThrow(/changed/);
  expect(await f.db.selectFrom("media_server_play_states").selectAll().execute()).toEqual([]);
  expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  expect(await readFile(f.file)).toEqual(original);
});
it("holds provider/account/path ambiguity and current config, physical ownership, privacy aliases and source drift", async () => {
  const f = await fixture(),
    preview = () =>
      previewReaderBinding(
        f.db,
        f.integrationId,
        f.asset.id,
        "remote-book",
        "actor",
        () => f.roots,
        f.read
      );
  for (const remote of [
    { ...f.remote, account: { id: "wrong-user", name: null } },
    { ...f.remote, item: { ...f.remote.item, id: "other-book" } },
    {
      ...f.remote,
      item: { ...f.remote.item, files: [...f.remote.item.files, ...f.remote.item.files] },
    },
    {
      ...f.remote,
      item: {
        ...f.remote.item,
        files: [{ ...f.remote.item.files[0]!, path: "/server/books-extra/book.epub" }],
      },
    },
  ]) {
    f.read.mockResolvedValueOnce(remote);
    expect(await preview()).toMatchObject({
      status: "unknown",
      reasonCode: "exact-reader-source-unverified",
      previewToken: null,
      progress: { state: "unknown" },
    });
  }
  await f.db
    .updateTable("integrations")
    .set({
      settings: JSON.stringify({
        ...f.settings,
        pathMappings: [
          ...f.settings.pathMappings,
          { mediarrPath: path.join(dir!, "elsewhere"), serverPath: "/server/books" },
        ],
      }),
    })
    .execute();
  expect((await preview()).status).toBe("unknown");
  await f.db
    .updateTable("integrations")
    .set({ settings: JSON.stringify(f.settings) })
    .execute();
  const p = await preview();
  await saveReaderBinding(
    f.db,
    f.integrationId,
    p.previewToken!,
    "actor",
    () => f.roots,
    f.read,
    async () => undefined
  );
  await f.db
    .updateTable("integrations")
    .set({ settings: JSON.stringify({ ...f.settings, apiKey: "rotated-key" }) })
    .execute();
  expect(
    await readReaderProgress(f.db, f.integrationId, f.asset.id, () => f.roots, f.read)
  ).toMatchObject({ reasonCode: "binding-needs-review", progress: { state: "unknown" } });
  await f.db
    .updateTable("integrations")
    .set({ settings: JSON.stringify(f.settings) })
    .execute();
  const kavita = {
    account: { id: "7", name: "private-reader" },
    item: {
      ...f.remote.item,
      id: "42",
      files: f.remote.item.files.map((file) => ({ ...file, modifiedAt: null })),
    },
  };
  await f.db
    .updateTable("integrations")
    .set({ kind: "kavita", settings: JSON.stringify({ ...f.settings, userId: "7" }) })
    .execute();
  f.read.mockResolvedValue(kavita);
  const kp = await previewReaderBinding(
    f.db,
    f.integrationId,
    f.asset.id,
    "42",
    "actor",
    () => f.roots,
    f.read
  );
  expect(kp.status).toBe("ready");
  await saveReaderBinding(
    f.db,
    f.integrationId,
    kp.previewToken!,
    "actor",
    () => f.roots,
    f.read,
    async () => undefined
  );
  expect(
    (await readReaderProgress(f.db, f.integrationId, f.asset.id, () => f.roots, f.read)).progress
      .state
  ).toBe("reading");
  f.read.mockResolvedValueOnce({
    ...kavita,
    item: { ...kavita.item, files: [...kavita.item.files, ...kavita.item.files] },
  });
  expect(
    (await readReaderProgress(f.db, f.integrationId, f.asset.id, () => f.roots, f.read)).reasonCode
  ).toBe("exact-reader-source-unverified");
  await f.db
    .updateTable("integrations")
    .set({ kind: "komga", settings: JSON.stringify(f.settings) })
    .execute();
  f.read.mockResolvedValue(f.remote);
  await f.db
    .updateTable("ownership_claims")
    .set({ active: 0 })
    .where("owner_ref", "=", f.asset.id)
    .execute();
  expect(
    (await readReaderProgress(f.db, f.integrationId, f.asset.id, () => f.roots, f.read)).reasonCode
  ).toBe("source-ownership-unverified");
  await new OwnershipGraph(f.db).ingestLibraryFile(f.asset.id, f.file);
  const privateDir = path.join(dir!, "adult");
  await mkdir(privateDir);
  const privateFile = path.join(privateDir, "private.epub");
  await link(f.file, privateFile);
  await new FileAssetRepository(f.db).upsertByPath({
    path: privateFile,
    ...(await statIdentity(privateFile)),
  });
  f.roots.push({
    id: "private-root",
    kind: "library",
    domain: "adult",
    path: privateDir,
    writable: true,
  });
  expect(
    (await readReaderProgress(f.db, f.integrationId, f.asset.id, () => f.roots, f.read)).reasonCode
  ).toBe("source-visibility-unavailable");
  await f.db.deleteFrom("file_assets").where("path", "=", privateFile).execute();
  await rm(privateFile);
  f.roots.pop();
  await writeFile(f.file, "changed current book bytes");
  expect(
    (await readReaderProgress(f.db, f.integrationId, f.asset.id, () => f.roots, f.read)).reasonCode
  ).toBe("source-identity-changed");
});
it("uses actual API readonly previews/status under Observe, guarded binding, ordinary library readers and current actor reproof", async () => {
  const f = await fixture(),
    config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DATA_DIR: path.join(dir!, "app-data"),
      MEDIARR_BOOK_ROOT: dir!,
    }),
    runtime = createRuntime(f.db, { dataDir: config.dataDir, appConfig: config });
  const provider = vi.spyOn(runtime, "readerProgress").mockImplementation(f.read),
    app = await buildApp({ config, dbHandle: ctx!.handle, runtime });
  try {
    await app.ready();
    const password = "disposable-reading-password",
      setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password },
      }),
      headers = {
        cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
      },
      url = `/api/v1/integrations/${f.integrationId}`;
    await runtime.mode.setObserve(true);
    const preview = await app.inject({
      method: "POST",
      url: `${url}/reading-progress/preview`,
      headers,
      payload: { fileAssetId: f.asset.id, remoteItemId: "remote-book" },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().status).toBe("ready");
    expect([403, 503]).toContain(
      (
        await app.inject({
          method: "PUT",
          url: `${url}/reading-progress-binding`,
          headers,
          payload: { previewToken: preview.json().previewToken },
        })
      ).statusCode
    );
    expect(await f.db.selectFrom("reader_item_bindings").selectAll().execute()).toEqual([]);
    await runtime.mode.setObserve(false);
    const saved = await app.inject({
      method: "PUT",
      url: `${url}/reading-progress-binding`,
      headers,
      payload: { previewToken: preview.json().previewToken },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    await runtime.mode.setObserve(true);
    const read = await app.inject({
      method: "POST",
      url: `${url}/reading-progress/read`,
      headers,
      payload: { fileAssetId: f.asset.id },
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      progress: { state: "reading", pagesRead: 25, pagesTotal: 100 },
    });
    expect(read.headers["cache-control"]).toContain("no-store");
    expect(read.body).not.toMatch(/private-key|private@example|user-1|remote-book|server\/books/);
    await f.db.updateTable("users").set({ role: "user" }).execute();
    const login = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "admin", password },
      }),
      viewer = {
        cookie: `mediarr_session=${login.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
      };
    const connections=await app.inject({url:"/api/v1/reading-progress/connections",headers:viewer});
    expect(connections.statusCode,connections.body).toBe(200);
    expect(connections.json()).toEqual({connections:[{id:f.integrationId,kind:"komga",name:"Household reader"}],incomplete:false});
    expect(connections.body).not.toMatch(/private-key|user-1|server\/books|reader\.example/);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${url}/reading-progress/read`,
          headers: viewer,
          payload: { fileAssetId: f.asset.id },
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${url}/reading-progress/preview`,
          headers: viewer,
          payload: { fileAssetId: f.asset.id, remoteItemId: "remote-book" },
        })
      ).statusCode
    ).toBe(403);
    provider.mockImplementationOnce(async () => {
      await f.db.updateTable("users").set({ disabled_at: nowIso() }).execute();
      return f.remote;
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${url}/reading-progress/read`,
          headers: viewer,
          payload: { fileAssetId: f.asset.id },
        })
      ).statusCode
    ).toBe(403);
    expect(await f.db.selectFrom("media_server_play_states").selectAll().execute()).toEqual([]);
    expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  } finally {
    await app.close();
  }
});

import { randomUUID } from "node:crypto";
import path from "node:path";
import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import {
  deliverReaderLibraryRefresh,
  postImportIntegrations,
  READER_LIBRARY_REFRESH_TOPIC,
} from "./services/readerLibraryRefresh.js";
import { readMediaServerScans } from "./services/mediaServerScans.js";
import { createRuntime } from "./services/runtime.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const BOOK = path.posix.join("/library/manga", "Berserk", "Berserk v01.cbz");
const LIBRARIES = {
  kavita: [{ id: 1, name: "Comics", folders: ["/srv/comics"] }, { id: 2, name: "Manga", folders: ["/srv/manga"] }],
  komga: [{ id: "0A", name: "Comics", root: "/srv/comics" }, { id: "0B", name: "Manga", root: "/srv/manga" }],
  booklore: [{ id: 5, name: "Comics", paths: [{ path: "/srv/comics" }] }, { id: 6, name: "Manga", paths: [{ path: "/srv/manga" }] }],
} as const;
type Kind = keyof typeof LIBRARIES;

async function fixture() {
  const database = await createSqliteTestDb();
  cleanup.push(database.cleanup);
  const db = database.handle.db, at = nowIso();
  await db.insertInto("file_assets").values({ id: randomUUID(), path: BOOK, size_bytes: 100, mtime: null,
    media_info: null, discovered_at: at, verified_at: at, missing_since: null, created_at: at, updated_at: at,
    device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null,
    import_revision: null, post_processing_until: null }).execute();
  return db;
}

async function integration(db: Db, kind: Kind, extra: Record<string, unknown> = {}, enabled = 1) {
  const id = randomUUID(), at = nowIso();
  await db.insertInto("integrations").values({ id, kind, name: `${kind}-${id.slice(0, 8)}`, enabled, last_health: null, last_health_at: null,
    settings: JSON.stringify({ url: `http://${kind}.lan`, apiKey: "synthetic-key", userId: "",
      pathMappings: [{ mediarrPath: "/library", serverPath: "/srv" }], ...extra }),
    created_at: at, updated_at: at }).execute();
  return id;
}

function fakeHttp(kind: Kind, failScan = false) {
  const calls: string[] = [];
  const request = vi.fn<HttpRequester["request"]>(async (url, options = {}) => {
    const method = options.method ?? "GET";
    calls.push(`${method} ${String(url)}`);
    if (method !== "GET" && failScan) throw new Error("synthetic scan rejected");
    const value = method === "GET" ? LIBRARIES[kind] : {};
    return { statusCode: 200, headers: {}, url: String(url), body: Buffer.from(JSON.stringify(value)),
      text: () => JSON.stringify(value), json: () => value } satisfies SafeResponse;
  });
  return { http: { request }, calls };
}
const passthrough = <T>(work: () => Promise<T>) => work();

describe("reader library refresh after import", () => {
  it.each([
    ["kavita", { refreshAfterImport: true }, ["GET http://kavita.lan/api/Library", "POST http://kavita.lan/api/Library/scan-folder"]],
    ["komga", { refreshAfterImport: true }, ["GET http://komga.lan/api/v1/libraries", "POST http://komga.lan/api/v1/libraries/0B/scan"]],
    ["booklore", {}, ["GET http://booklore.lan/api/v1/libraries", "PUT http://booklore.lan/api/v1/libraries/6/refresh"]],
  ] as const)("%s: maps the path, rescans only the library that holds it and records the outcome", async (kind, extra, expected) => {
    const db = await fixture(), id = await integration(db, kind, extra), server = fakeHttp(kind);
    const outcome = await deliverReaderLibraryRefresh({ db, http: server.http, cipher: undefined, send: passthrough },
      { integrationId: id, paths: [BOOK] });
    expect(outcome).toEqual({ status: "refreshed", libraries: ["Manga"] });
    expect(server.calls).toEqual(expected);
    expect((await readMediaServerScans(db)).get(id)).toMatchObject({ kind: "targeted", ok: true, target: "Manga" });
  });

  it("records a failed refresh as the visible last scan and rethrows it for outbox retry and Attention", async () => {
    const db = await fixture(), id = await integration(db, "komga", { refreshAfterImport: true });
    const server = fakeHttp("komga", true);
    await expect(deliverReaderLibraryRefresh({ db, http: server.http, cipher: undefined, send: passthrough },
      { integrationId: id, paths: [BOOK] })).rejects.toThrow("synthetic scan rejected");
    expect((await readMediaServerScans(db)).get(id)).toMatchObject({ ok: false });
  });

  it("refuses an unmapped path without any scan request, and records it as failed", async () => {
    const db = await fixture(), id = await integration(db, "booklore", { pathMappings: [] });
    const server = fakeHttp("booklore");
    await expect(deliverReaderLibraryRefresh({ db, http: server.http, cipher: undefined, send: passthrough },
      { integrationId: id, paths: [BOOK] })).rejects.toThrow(/No booklore library contains/);
    expect(server.calls).toEqual(["GET http://booklore.lan/api/v1/libraries"]);
    expect((await readMediaServerScans(db)).get(id)).toMatchObject({ ok: false });
  });

  it("sends nothing when the effect gate refuses, when not opted in, disabled, or the file is gone", async () => {
    const db = await fixture();
    const optedIn = await integration(db, "kavita", { refreshAfterImport: true });
    const server = fakeHttp("kavita");
    await expect(deliverReaderLibraryRefresh({ db, http: server.http, cipher: undefined,
      send: async () => { throw new Error("effect denied"); } }, { integrationId: optedIn, paths: [BOOK] }))
      .rejects.toThrow("effect denied");
    const deps = { db, http: server.http, cipher: undefined, send: passthrough };
    expect(await deliverReaderLibraryRefresh(deps, { integrationId: await integration(db, "kavita"), paths: [BOOK] }))
      .toEqual({ status: "skipped", reason: "not-enabled" });
    expect(await deliverReaderLibraryRefresh(deps, { integrationId: await integration(db, "komga", { refreshAfterImport: true }, 0), paths: [BOOK] }))
      .toEqual({ status: "skipped", reason: "integration-unavailable" });
    await db.updateTable("file_assets").set({ missing_since: nowIso() }).where("path", "=", BOOK).execute();
    expect(await deliverReaderLibraryRefresh(deps, { integrationId: optedIn, paths: [BOOK] }))
      .toEqual({ status: "skipped", reason: "no-current-files" });
    expect(server.calls).toEqual([]);
    expect((await readMediaServerScans(db)).size).toBe(0);
  });

  it("offers only opted-in reader servers to post-import planning", async () => {
    const db = await fixture();
    const kavita = await integration(db, "kavita", { refreshAfterImport: true });
    const komga = await integration(db, "komga");
    const booklore = await integration(db, "booklore");
    const rows = await postImportIntegrations(db, undefined);
    expect(rows.find((row) => row.id === kavita)).toEqual({ id: kavita, kind: "kavita", libraryRefresh: true });
    expect(rows.find((row) => row.id === komga)).toEqual({ id: komga, kind: "komga" });
    expect(rows.find((row) => row.id === booklore)).toEqual({ id: booklore, kind: "booklore", libraryRefresh: true });
    expect(JSON.stringify(rows)).not.toContain("synthetic-key");
  });

  it("is a registered outbox delivery that deny-all withholds", async () => {
    const db = await fixture(), dir = await mkdtemp(path.join(tmpdir(), "mediarr-reader-refresh-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const runtime = createRuntime(db, { dataDir: dir }); cleanup.push(() => runtime.stop());
    await db.updateTable("app_settings").set({ value: "1" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    const held = await runtime.outbox.enqueue(READER_LIBRARY_REFRESH_TOPIC, { integrationId: randomUUID(), paths: [BOOK] });
    await runtime.outbox.dispatchOnce();
    expect((await runtime.outbox.get(held))!.status).toBe("pending");
    await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    await runtime.outbox.dispatchOnce();
    // the integration does not exist, so the registered deliverer completes without any request
    expect((await runtime.outbox.get(held))!.status).toBe("delivered");
  });
});

describe("Calibre handoff after import", () => {
  async function calibreFixture(files: Record<string, number>, extra: Record<string, unknown> = {}) {
    const db = await fixture(), dir = await mkdtemp(path.join(tmpdir(), "mediarr-calibre-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const paths: string[] = [];
    for (const [name, size] of Object.entries(files)) {
      const file = path.join(dir, name), at = nowIso();
      await writeFile(file, Buffer.alloc(size, 7));
      await db.insertInto("file_assets").values({ id: randomUUID(), path: file, size_bytes: size, mtime: null,
        media_info: null, discovered_at: at, verified_at: at, missing_since: null, created_at: at, updated_at: at,
        device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null,
        import_revision: null, post_processing_until: null }).execute();
      paths.push(file);
    }
    const id = randomUUID(), at = nowIso();
    await db.insertInto("integrations").values({ id, kind: "calibre", name: "Calibre", enabled: 1, last_health: null, last_health_at: null,
      settings: JSON.stringify({ url: "http://calibre.lan:8080", username: "mediarr", password: "synthetic-pass",
        libraryId: "", maxSizeMiB: 1, addAfterImport: true, ...extra }), created_at: at, updated_at: at }).execute();
    return { db, id, paths };
  }
  function fakeCalibre(duplicateOf: string[] = []) {
    const calls: string[] = [], bodies: number[] = [];
    const request = vi.fn<HttpRequester["request"]>(async (url, options = {}) => {
      const method = options.method ?? "GET";
      calls.push(`${method} ${String(url)}`);
      if (method === "POST") bodies.push(Buffer.isBuffer(options.body) ? options.body.length : -1);
      const name = decodeURIComponent(String(url).split("/").at(-2) ?? "");
      const value = method === "GET"
        ? { library_map: { Calibre_Library: "Calibre Library" }, default_library: "Calibre_Library" }
        : duplicateOf.includes(name) ? { title: name, duplicates: [{ title: name, authors: [] }] } : { book_id: calls.length, title: name };
      return { statusCode: 200, headers: {}, url: String(url), body: Buffer.from(JSON.stringify(value)),
        text: () => JSON.stringify(value), json: () => value } satisfies SafeResponse;
    });
    return { http: { request }, calls, bodies };
  }

  it("uploads every imported ebook (not the audiobook) to the default library and records the outcome", async () => {
    const { db, id, paths } = await calibreFixture({ "Dune.epub": 300, "Dune.m4b": 200, "Saga 001.cbz": 400 });
    const server = fakeCalibre(["Saga 001.cbz"]);
    const outcome = await deliverReaderLibraryRefresh({ db, http: server.http, cipher: undefined, send: passthrough },
      { integrationId: id, paths });
    expect(outcome).toEqual({ status: "handed-off", library: "Calibre Library", added: 1, duplicates: 1 });
    expect(server.calls).toEqual([
      "GET http://calibre.lan:8080/ajax/library-info",
      "POST http://calibre.lan:8080/cdb/add-book/1/n/Dune.epub/Calibre_Library",
      "POST http://calibre.lan:8080/cdb/add-book/2/n/Saga%20001.cbz/Calibre_Library",
    ]);
    expect(server.bodies).toEqual([300, 400]);
    expect((await readMediaServerScans(db)).get(id))
      .toMatchObject({ kind: "targeted", ok: true, target: "Calibre Library · 1 added · 1 already in Calibre" });
    // the library files are only read
    expect((await stat(paths[0]!)).size).toBe(300);
  });

  it("refuses the whole batch with a clear reason when one book is above the size cap, before any request", async () => {
    const { db, id, paths } = await calibreFixture({ "Small.epub": 100, "Huge.pdf": 1_048_577 });
    const server = fakeCalibre();
    await expect(deliverReaderLibraryRefresh({ db, http: server.http, cipher: undefined, send: passthrough },
      { integrationId: id, paths })).rejects.toThrow("Huge.pdf is 2 MiB, above the Calibre limit of 1 MiB; handoff refused");
    expect(server.calls).toEqual([]);
    expect((await readMediaServerScans(db)).get(id)).toMatchObject({ ok: false });
  });

  it("refuses a symlinked book instead of following it", async () => {
    const { db, id, paths } = await calibreFixture({ "Real.epub": 10 });
    const link = path.join(path.dirname(paths[0]!), "Link.epub");
    try { await symlink(paths[0]!, link); } catch { return; } // no symlink privilege on this host
    const at = nowIso();
    await db.insertInto("file_assets").values({ id: randomUUID(), path: link, size_bytes: 10, mtime: null,
      media_info: null, discovered_at: at, verified_at: at, missing_since: null, created_at: at, updated_at: at,
      device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null,
      import_revision: null, post_processing_until: null }).execute();
    const server = fakeCalibre();
    await expect(deliverReaderLibraryRefresh({ db, http: server.http, cipher: undefined, send: passthrough },
      { integrationId: id, paths: [link] })).rejects.toThrow(/not a regular file/);
    expect(server.calls).toEqual([]);
  });

  it("sends nothing when the effect gate refuses, when not opted in, or when only audiobooks were imported", async () => {
    const { db, id, paths } = await calibreFixture({ "Dune.epub": 10, "Dune.m4b": 10 });
    const server = fakeCalibre();
    await expect(deliverReaderLibraryRefresh({ db, http: server.http, cipher: undefined,
      send: async () => { throw new Error("effect denied"); } }, { integrationId: id, paths })).rejects.toThrow("effect denied");
    const deps = { db, http: server.http, cipher: undefined, send: passthrough };
    expect(await deliverReaderLibraryRefresh(deps, { integrationId: id, paths: [paths[1]!] }))
      .toEqual({ status: "skipped", reason: "no-current-files" });
    const off = await calibreFixture({ "Other.epub": 10 }, { addAfterImport: false });
    expect(await deliverReaderLibraryRefresh({ ...deps, db: off.db }, { integrationId: off.id, paths: off.paths }))
      .toEqual({ status: "skipped", reason: "not-enabled" });
    expect(server.calls).toEqual([]);
  });

  it("offers Calibre to post-import planning only once the owner opts in", async () => {
    const on = await calibreFixture({});
    expect((await postImportIntegrations(on.db, undefined)).find((row) => row.id === on.id))
      .toEqual({ id: on.id, kind: "calibre", libraryRefresh: true });
    const off = await calibreFixture({}, { addAfterImport: false });
    const rows = await postImportIntegrations(off.db, undefined);
    expect(rows.find((row) => row.id === off.id)).toEqual({ id: off.id, kind: "calibre" });
    expect(JSON.stringify(rows)).not.toContain("synthetic-pass");
  });
});

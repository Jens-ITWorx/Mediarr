import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository, RootFolderRepository } from "@mediarr/domain";
import { MediaServerClient } from "@mediarr/integrations";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

it("checks an unsaved media server in Observe without retaining credentials or exposing remote library names", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-media-server-preview-"));
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const runtime = createRuntime(db, { dataDir: dir });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
  const url = "/api/v1/integrations/media-server/preview";
  const payload = {
    kind: "plex", url: "http://media.example:32400", token: "preview-token",
    pathMapping: { serverPath: "/Media", mediarrPath: "/library" },
  };
  try {
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    const cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
    await new RootFolderRepository(db).create({ domain: "movie", label: "Movies", path: "/library/Films" });
    await new RootFolderRepository(db).create({ domain: "series", label: "Series", path: "/library/Series" });
    await runtime.mode.setObserve(true);
    const libraries = vi.spyOn(MediaServerClient.prototype, "libraries").mockResolvedValue([
      { id: "1", name: "Private remote label", kind: "movie", paths: ["/Media/Films"] },
      { id: "2", name: "Wrong type", kind: "movie", paths: ["/Media/Series"] },
    ]);
    expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(401);
    expect(libraries).not.toHaveBeenCalled();
    const headers = { cookie, "idempotency-key": "repeatable-preview-fixture" };
    const malformed = await app.inject({ method: "POST", url, headers, payload: { ...payload, url: "http://secret@media.example" } });
    expect(malformed.statusCode).toBe(400);
    expect(libraries).not.toHaveBeenCalled();
    const response = await app.inject({ method: "POST", url, headers, payload });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.json()).toMatchObject({ roots: [
      { path: "/library/Films", state: "covered" }, { path: "/library/Series", state: "wrong-kind" },
    ] });
    expect(response.body).not.toMatch(/preview-token|Private remote label|Wrong type/);
    expect(await db.selectFrom("integrations").select("id").execute()).toEqual([]);
    expect((await sql`select request_key from browser_mutation_receipts`.execute(db)).rows).toEqual([]);
    libraries.mockRejectedValueOnce(new Error("internal error containing preview-token"));
    const unavailable = await app.inject({ method: "POST", url, headers, payload });
    expect(unavailable.statusCode).toBe(502);
    expect(unavailable.body).not.toContain("preview-token");
    libraries.mockImplementationOnce(async () => {
      await db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
      return [];
    });
    expect((await app.inject({ method: "POST", url, headers: { cookie }, payload })).statusCode).toBe(403);
  } finally {
    vi.restoreAllMocks(); await runtime.stop(); await app.close(); await ctx.cleanup(); await rm(dir, { recursive: true, force: true });
  }
});

it("keeps title evidence authenticated, read-only in Observe and private-scope safe", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-server-evidence-")), ctx = await createSqliteTestDb();
  const db = ctx.handle.db, runtime = createRuntime(db, { dataDir: dir });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    const cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
    const movies = new MovieRepository(db), movie = await movies.create({ title: "Exact" }), aggregate = await movies.get(movie);
    const file = await new FileAssetRepository(db).upsertByPath({ path: "/movies/exact.mkv", sizeBytes: 1, mtime: nowIso() });
    await movies.attachFile(aggregate!.editions[0]!.id, file.id);
    const integration = randomUUID(), at = nowIso();
    await db.insertInto("integrations").values({ id: integration, kind: "jellyfin", name: "Server", settings: JSON.stringify({ url: "https://media.example", token: "secret", pathMappings: [{ mediarrPath: "/movies", serverPath: "/srv" }] }), enabled: 1, last_health: null, last_health_at: null, created_at: at, updated_at: at }).execute();
    const listing = vi.spyOn(MediaServerClient.prototype, "itemsPage").mockResolvedValue({ items: [{ id: "42", title: "Never returned", year: null, paths: ["/srv/exact.mkv"], tmdb: null, imdb: null, played: null, lastPlayedAt: null }], next: null });
    const link = vi.spyOn(MediaServerClient.prototype, "itemWebLink").mockResolvedValue("https://media.example/web/index.html#/details?id=42&serverId=server");
    const url = `/api/v1/integrations/${integration}/title-evidence?kind=movie&identityId=${movie}`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect(listing).not.toHaveBeenCalled();
    await runtime.mode.setObserve(true);
    const result = await app.inject({ url, headers: { cookie } });
    expect(result.statusCode).toBe(200);
    expect(result.headers["cache-control"]).toContain("no-store");
    expect(result.json()).toMatchObject({ status: "present", reason: "exact", matchedFiles: 1, totalFiles: 1 });
    expect(result.body).not.toMatch(/secret|Never returned|\/srv\/|\/movies\//);
    link.mockImplementationOnce(async () => {
      await db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
      return "https://media.example/web/index.html#/details?id=42&serverId=server";
    });
    const revoked = await app.inject({ url, headers: { cookie } });
    expect(revoked.statusCode).toBe(403);
    expect(revoked.body).not.toContain("serverId=server");
    await db.updateTable("users").set({ role: "admin" }).where("username", "=", "admin").execute();
    // A stale current canonical binding cannot keep yesterday's presence or link.
    await db.updateTable("file_assets").set({ missing_since: nowIso() }).where("id", "=", file.id).execute();
    listing.mockClear();
    expect((await app.inject({ url, headers: { cookie } })).json()).toMatchObject({ status: "unknown", reason: "no-assets", href: null });
    expect(listing).not.toHaveBeenCalled();
    await db.updateTable("file_assets").set({ missing_since: null, path: path.join(dir, "media", "adult", "private.mkv").replace(/\\/g, "/") }).where("id", "=", file.id).execute();
    expect((await app.inject({ url, headers: { cookie } })).json()).toMatchObject({ status: "unknown", reason: "no-assets", totalFiles: 0, href: null });
    expect(listing).not.toHaveBeenCalled();
    // Session role changes are applied by the server before any remote inventory read.
    await db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
    expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(403);
    expect(listing).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks(); await runtime.stop(); await app.close(); await ctx.cleanup(); await rm(dir, { recursive: true, force: true });
  }
});

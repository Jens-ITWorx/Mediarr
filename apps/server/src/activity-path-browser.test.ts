import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { browseActivityFolder, locateActivityFolder } from "./services/activityPathBrowser.js";
import type { RegisteredRoot } from "@mediarr/workbench";

it("locates actual folders and file parents, excludes nested private roots and refuses link/unknown targets", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "mediarr-folder-view-"));
  try {
    const media = path.join(directory, "media"), privateRoot = path.join(media, "private"), folder = path.join(media, "downloads");
    await mkdir(privateRoot, { recursive: true }); await mkdir(folder);
    const file = path.join(folder, "fixture.mkv"); await writeFile(file, "disposable fixture");
    const roots: RegisteredRoot[] = [{ id: "public", path: media, kind: "library", domain: "movie", writable: false }, { id: "private", path: privateRoot, kind: "library", domain: "adult", writable: false }];
    expect(await locateActivityFolder(roots, file, false)).toEqual({ rootId: "public", relative: "downloads" });
    expect(await locateActivityFolder(roots, folder, false)).toEqual({ rootId: "public", relative: "downloads" });
    expect((await browseActivityFolder(roots, "public", "", 0, false)).entries.map(entry => entry.name)).toEqual(["downloads"]);
    await expect(locateActivityFolder(roots, privateRoot, false)).rejects.toMatchObject({ statusCode: 404 });
    await expect(locateActivityFolder(roots, directory, false)).rejects.toThrow();
    await expect(locateActivityFolder(roots, "downloads", false)).rejects.toThrow();
    await symlink(folder, path.join(media, "link"), "junction");
    await expect(locateActivityFolder(roots, path.join(media, "link"), false)).rejects.toThrow();
    expect((await locateActivityFolder(roots, privateRoot, true)).rootId).toBe("private");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("opens registered-root evidence in Observe through authenticated read-only APIs", async () => {
  const context = await createSqliteTestDb(), directory = await mkdtemp(path.join(tmpdir(), "mediarr-folder-api-"));
  const media = path.join(directory, "movies"); await mkdir(media); await writeFile(path.join(media, "fixture.mkv"), "unchanged fixture");
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: path.join(directory, "data"), MEDIARR_MOVIE_ROOT: media });
  const runtime = createRuntime(context.handle.db, { dataDir: config.dataDir, appConfig: config });
  const app = await buildApp({ config, dbHandle: context.handle, runtime });
  try {
    await app.ready(); const url = `/api/v1/activity/path-location?path=${encodeURIComponent(media)}`;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-folder-password" } });
    const cookie = `mediarr_session=${setup.cookies.find(entry => entry.name === "mediarr_session")!.value}`;
    const before = await context.handle.db.selectFrom("jobs").select("id").execute();
    const location = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(location.statusCode, location.body).toBe(200);
    const page = await app.inject({ method: "GET", url: `/api/v1/workbench/browse?rootId=${encodeURIComponent(location.json().rootId)}&relative=&offset=0`, headers: { cookie } });
    expect(page.statusCode, page.body).toBe(200); expect(page.json().entries.map((entry: { name: string }) => entry.name)).toEqual(["fixture.mkv"]);
    expect(await context.handle.db.selectFrom("jobs").select("id").execute()).toEqual(before);
    await context.handle.db.updateTable("users").set({ role: "user" }).where("id", "=", setup.json().user.id).execute();
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/v1/workbench/browse?rootId=library-movie&relative=&offset=0", headers: { cookie } })).statusCode).toBe(403);
  } finally { await app.close(); await context.cleanup(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { buildApp } from "./app.js";

describe("deployment-owned read-only Workbench download roots", () => {
  let dir: string;
  let ctx: TestDbContext;
  let runtime: Runtime | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "mediarr-download-roots-"));
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await runtime?.stop();
    runtime = undefined;
    await app?.close();
    app = undefined;
    await ctx.cleanup();
    expect(path.dirname(path.resolve(dir))).toBe(path.resolve(tmpdir()));
    expect(path.basename(dir)).toMatch(/^mediarr-download-roots-/);
    rmSync(dir, { recursive: true, force: true });
  });
  const config = (roots?: string[]) =>
    loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: path.join(dir, "config"),
      ...(roots ? { MEDIARR_DOWNLOAD_ROOTS_JSON: JSON.stringify(roots) } : {}),
    });

  it("wires full production AppConfig without direct importRoots injection or creating folders", async () => {
    const roots = [path.join(dir, "Downloading"), path.join(dir, "books-downloads")];
    const loaded = config(roots);
    runtime = createRuntime(ctx.handle.db, { appConfig: loaded, dataDir: loaded.dataDir });
    expect(runtime.workbench.roots().filter((root) => root.kind === "downloads")).toMatchObject(
      roots.map((p, i) => ({ id: `downloads:${i}`, kind: "downloads", path: p, writable: false }))
    );
    const { existsSync } = await import("node:fs");
    expect(roots.every((p) => !existsSync(p))).toBe(true);
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("ownership_claims").selectAll().execute()).toEqual([]);
  });

  it("keeps Workbench roots read-only even when a root is explicitly opted in for orphan recycle", () => {
    const downloads = path.join(dir, "managed-downloads");
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: path.join(dir, "config"),
      MEDIARR_DOWNLOAD_ROOTS_JSON: JSON.stringify([downloads]),
      MEDIARR_ORPHAN_RECYCLE_DOWNLOAD_ROOTS_JSON: JSON.stringify([downloads]),
    });
    runtime = createRuntime(ctx.handle.db, { appConfig: loaded, dataDir: loaded.dataDir });
    expect(runtime.workbench.roots().filter((root) => root.kind === "downloads")).toMatchObject([
      { id: "downloads:0", path: downloads, writable: false },
    ]);
    expect(existsSync(downloads)).toBe(false);
  });

  it("places an opted-in managed download recycle on that root while Workbench remains read-only", async () => {
    const downloads = path.join(dir, "managed-downloads");
    mkdirSync(downloads);
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: path.join(dir, "config"),
      MEDIARR_DOWNLOAD_ROOTS_JSON: JSON.stringify([downloads]),
      MEDIARR_ORPHAN_RECYCLE_DOWNLOAD_ROOTS_JSON: JSON.stringify([downloads]),
    });
    runtime = createRuntime(ctx.handle.db, { appConfig: loaded, dataDir: loaded.dataDir });
    const source = path.join(downloads, "own-fixture.bin");
    writeFileSync(source, "disposable native destination fixture");
    const recycled = await runtime.recycleBin.recycleFile(
      source,
      "fixture managed download destination"
    );
    expect(
      path.relative(path.join(downloads, ".mediarr-recycle"), recycled.recycle_path)
    ).not.toMatch(/^\.\./);
    expect(readFileSync(recycled.recycle_path, "utf8")).toBe(
      "disposable native destination fixture"
    );
    expect(existsSync(source)).toBe(false);
    expect(runtime.workbench.roots().find((root) => root.path === downloads)?.writable).toBe(false);
  });

  it("retains empty defaults for existing production configs", () => {
    const loaded = config();
    runtime = createRuntime(ctx.handle.db, { appConfig: loaded, dataDir: loaded.dataDir });
    expect(runtime.workbench.roots().filter((root) => root.kind === "downloads")).toEqual([]);
  });

  it("refuses a source-root alias into app data at request time without browsing it", async () => {
    const downloadAlias = path.join(dir, "download-alias");
    const loaded = config([downloadAlias]);
    symlinkSync(loaded.dataDir, downloadAlias, process.platform === "win32" ? "junction" : "dir");
    runtime = createRuntime(ctx.handle.db, { appConfig: loaded, dataDir: loaded.dataDir });
    await expect(runtime.workbench.discover(downloadAlias, null)).rejects.toMatchObject({
      code: "ROOT_UNAVAILABLE",
    });
    expect(await ctx.handle.db.selectFrom("ownership_claims").selectAll().execute()).toEqual([]);
  });

  it("exposes only explicit admin source browsing while Observe still denies all import effects", async () => {
    const downloads = path.join(dir, "Downloading");
    const books = path.join(dir, "books-downloads");
    const outside = path.join(dir, "unregistered");
    for (const p of [downloads, books, outside]) mkdirSync(p);
    const source = path.join(downloads, "synthetic.epub");
    const bytes = Buffer.from("synthetic-only-source-bytes");
    writeFileSync(source, bytes);
    writeFileSync(path.join(outside, "unregistered.epub"), bytes);
    symlinkSync(
      outside,
      path.join(downloads, "outside-link"),
      process.platform === "win32" ? "junction" : "dir"
    );
    const loaded = config([downloads, books]);
    runtime = createRuntime(ctx.handle.db, { appConfig: loaded, dataDir: loaded.dataDir });
    app = await buildApp({
      config: loaded,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-dist"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: {
        username: "download-root-admin",
        password: "synthetic-correct-horse-battery",
      },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(true);
    const get = (route: string) =>
      app!.inject({ method: "GET", url: `/api/v1${route}`, headers: { cookie } });
    expect((await app.inject({ method: "GET", url: "/api/v1/workbench/roots" })).statusCode).toBe(
      401
    );
    const listed = await get("/workbench/roots");
    expect(listed.statusCode, listed.body).toBe(200);
    const sourceRoots = listed.json().roots.filter((r: { kind: string }) => r.kind === "downloads");
    expect(sourceRoots).toEqual([
      { id: "downloads:0", kind: "downloads", domain: null, path: downloads, writable: false },
      { id: "downloads:1", kind: "downloads", domain: null, path: books, writable: false },
    ]);
    const browse = await get("/workbench/browse?rootId=downloads:0");
    expect(browse.statusCode, browse.body).toBe(200);
    expect(browse.json().entries.map((e: { name: string }) => e.name)).toEqual(["synthetic.epub"]);
    const discovery = await get(`/workbench/discover?path=${encodeURIComponent(downloads)}`);
    expect(discovery.statusCode, discovery.body).toBe(200);
    expect(discovery.json().rootId).toBe("downloads:0");
    expect(discovery.json().files.map((f: { path: string }) => f.path)).toEqual([source]);
    for (const route of [
      "/workbench/browse?rootId=downloads:0&relative=..",
      "/workbench/browse?rootId=downloads:0&relative=outside-link",
      `/workbench/discover?path=${encodeURIComponent(outside)}`,
    ]) {
      const refused = await get(route);
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.body).not.toContain(outside);
    }
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/plans",
      headers: { cookie },
      payload: {
        items: [
          {
            filePath: source,
            targetPath: path.join(books, "new.epub"),
            domain: "book",
            strategy: "copy",
            sizeBytes: bytes.length,
            preserveSource: true,
            ownershipExpectation: "unknown:0",
          },
        ],
      },
    });
    expect(denied.statusCode, denied.body).toBe(400);
    expect(denied.body).toContain("ROOT_UNAVAILABLE");
    // Planning remains available in Observe; only a writable registered library is a target.
    const target = path.join(loaded.dataDir, "media", "movies", "synthetic.mkv");
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/plans",
      headers: { cookie },
      payload: {
        items: [
          {
            filePath: source,
            targetPath: target,
            domain: "movie",
            strategy: "copy",
            sizeBytes: bytes.length,
            preserveSource: true,
            ownershipExpectation: "unknown:0",
          },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().safeModeAtReview).toBe(true);
    const execute = await app.inject({
      method: "POST",
      url: `/api/v1/workbench/plans/${created.json().id}/execute`,
      headers: { cookie },
    });
    expect(execute.statusCode, execute.body).toBe(503);
    expect(execute.json().code ?? execute.json().error).toMatch(/EFFECT_DENIED/);
    expect(existsSync(target)).toBe(false);
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("ownership_claims").selectAll().execute()).toEqual([]);
    expect(readFileSync(source)).toEqual(bytes);
    expect(
      await ctx.handle.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "runtime.denyAllSideEffects")
        .executeTakeFirst()
    ).toEqual({ value: "1" });
    await ctx.handle.db
      .updateTable("users")
      .set({ role: "user" })
      .where("username", "=", "download-root-admin")
      .execute();
    for (const route of [
      "/workbench/roots",
      "/workbench/browse?rootId=downloads:0",
      `/workbench/discover?path=${encodeURIComponent(downloads)}`,
    ]) {
      expect((await get(route)).statusCode).toBe(403);
    }
  });

  it.each([
    "inside-config",
    "contains-config",
    "inside-library",
    "contains-library",
    "equal-library",
  ])(
    "refuses configured download registration that overlaps protected namespaces: %s",
    (scenario) => {
      const appData = path.join(dir, "config");
      const library = path.join(dir, "library");
      const target = {
        "inside-config": path.join(appData, "downloads"),
        "contains-config": dir,
        "inside-library": path.join(library, "downloads"),
        "contains-library": dir,
        "equal-library": library,
      }[scenario]!;
      const loaded = config([target]);
      expect(() =>
        createRuntime(ctx.handle.db, {
          appConfig: { ...loaded, mediaRoots: { book: library } },
          dataDir: appData,
        })
      ).toThrow(/download root/i);
    }
  );
});

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { buildApp } from "./app.js";
import { ignoredAncestor, normalizeIgnoredRelative } from "./services/workbenchIgnoredFolders.js";

describe("OP102 ignored Workbench folders", () => {
  it("normalizes root-relative paths and refuses the root or an escape", () => {
    expect(normalizeIgnoredRelative("junk\\sub/")).toBe("junk/sub");
    expect(normalizeIgnoredRelative("./junk")).toBe("junk");
    expect(normalizeIgnoredRelative("")).toBeNull();
    expect(normalizeIgnoredRelative("/")).toBeNull();
    expect(normalizeIgnoredRelative("junk/../..")).toBeNull();
  });

  it("treats a folder inside an ignored folder as ignored, never a sibling with a shared prefix", () => {
    const rows = [{ relativePath: "junk" }, { relativePath: "junk/deeper" }];
    expect(ignoredAncestor("junk", rows)).toEqual({ relativePath: "junk" });
    expect(ignoredAncestor("junk/deeper/x", rows)).toEqual({ relativePath: "junk/deeper" });
    expect(ignoredAncestor("junkyard", rows)).toBeNull();
    expect(ignoredAncestor("", rows)).toBeNull();
  });

  describe("routes", () => {
    let dir: string;
    let ctx: TestDbContext;
    let runtime: Runtime | undefined;
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    beforeEach(async () => {
      dir = mkdtempSync(path.join(tmpdir(), "mediarr-ignored-folders-"));
      ctx = await createSqliteTestDb();
    });
    afterEach(async () => {
      await runtime?.stop();
      runtime = undefined;
      await app?.close();
      app = undefined;
      await ctx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    });

    it("hides a folder only in bookkeeping, stays blocked in Observe and can be undone", async () => {
      const downloads = path.join(dir, "Downloading");
      mkdirSync(path.join(downloads, "junk", "sub"), { recursive: true });
      mkdirSync(path.join(downloads, "movie"), { recursive: true });
      const loaded = loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: path.join(dir, "config"),
        MEDIARR_DOWNLOAD_ROOTS_JSON: JSON.stringify([downloads]),
      });
      runtime = createRuntime(ctx.handle.db, { appConfig: loaded, dataDir: loaded.dataDir });
      app = await buildApp({ config: loaded, dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-dist") });
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "ignore-admin", password: "synthetic-correct-horse-battery" },
      });
      expect(setup.statusCode, setup.body).toBe(200);
      const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const call = (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) =>
        app!.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(payload ? { payload } : {}) });

      await runtime.mode.setObserve(true);
      const denied = await call("POST", "/workbench/ignored-folders", { rootId: "downloads:0", relativePath: "junk" });
      expect(denied.statusCode, denied.body).not.toBe(201);
      expect(await ctx.handle.db.selectFrom("workbench_ignored_folders").selectAll().execute()).toEqual([]);

      await runtime.mode.setObserve(false);
      expect((await call("POST", "/workbench/ignored-folders", { rootId: "downloads:0", relativePath: "" })).statusCode).toBe(400);
      expect((await call("POST", "/workbench/ignored-folders", { rootId: "nope", relativePath: "junk" })).statusCode).toBe(400);
      const added = await call("POST", "/workbench/ignored-folders", { rootId: "downloads:0", relativePath: "junk" });
      expect(added.statusCode, added.body).toBe(201);
      const again = await call("POST", "/workbench/ignored-folders", { rootId: "downloads:0", relativePath: "junk/" });
      expect(again.json().folder.id).toBe(added.json().folder.id);

      const browse = await call("GET", "/workbench/browse?rootId=downloads:0");
      expect(browse.statusCode, browse.body).toBe(200);
      expect(browse.json().ignored).toBeNull();
      expect(browse.json().entries.map((e: { name: string; ignored: boolean }) => [e.name, e.ignored])).toEqual([
        ["junk", true],
        ["movie", false],
      ]);
      const inside = await call("GET", "/workbench/browse?rootId=downloads:0&relative=junk%2Fsub");
      expect(inside.json().ignored).toEqual({ id: added.json().folder.id, relativePath: "junk" });

      const listed = await call("GET", "/workbench/ignored-folders");
      expect(listed.json().folders).toMatchObject([{ rootId: "downloads:0", relativePath: "junk", rootPath: downloads }]);

      const removed = await call("DELETE", `/workbench/ignored-folders/${added.json().folder.id}`);
      expect(removed.statusCode, removed.body).toBe(200);
      expect((await call("DELETE", `/workbench/ignored-folders/${added.json().folder.id}`)).statusCode).toBe(404);
      expect((await call("GET", "/workbench/ignored-folders")).json().folders).toEqual([]);
      // nothing on disk changed
      expect(readdirSync(downloads).sort()).toEqual(["junk", "movie"]);
    });
  });
});

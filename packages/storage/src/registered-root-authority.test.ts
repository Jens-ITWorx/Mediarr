import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { containPath, containWritablePath, type RegisteredRoot } from "./target-containment.js";

describe("registered root authority survives aliases and overlaps", () => {
  let fixture: string;
  beforeEach(() => {
    fixture = mkdtempSync(path.join(tmpdir(), "mediarr-root-authority-"));
  });
  afterEach(() => {
    expect(path.dirname(path.resolve(fixture))).toBe(path.resolve(tmpdir()));
    expect(path.basename(fixture)).toMatch(/^mediarr-root-authority-/);
    rmSync(fixture, { recursive: true, force: true });
  });
  const root = (id: string, rootPath: string, writable: boolean): RegisteredRoot => ({
    id,
    kind: writable ? "library" : "downloads",
    path: rootPath,
    writable,
  });
  const linkDirectory = (target: string, link: string) =>
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

  it("does not promote a read-only alias to an earlier writable library root", async () => {
    const library = path.join(fixture, "library");
    const downloads = path.join(fixture, "downloads-alias");
    mkdirSync(library);
    writeFileSync(path.join(library, "source.epub"), "synthetic-owned-fixture");
    linkDirectory(library, downloads);
    const roots = [root("library", library, true), root("downloads", downloads, false)];
    const source = await containPath(path.join(downloads, "source.epub"), roots);
    expect(source.root).toEqual(roots[1]);
    expect(source.relativePath).toBe("source.epub");
    await expect(
      containWritablePath(path.join(downloads, "new.epub"), roots)
    ).rejects.toMatchObject({
      code: "ROOT_UNAVAILABLE",
    });
    expect((await containWritablePath(path.join(library, "approved.epub"), roots)).root).toEqual(
      roots[0]
    );
  });

  it("prefers an explicit read-only path over an earlier library's real-path alias", async () => {
    const downloads = path.join(fixture, "downloads");
    const libraryAlias = path.join(fixture, "library-alias");
    mkdirSync(downloads);
    linkDirectory(downloads, libraryAlias);
    const roots = [root("library", libraryAlias, true), root("downloads", downloads, false)];
    expect((await containPath(path.join(downloads, "new.epub"), roots)).root).toEqual(roots[1]);
    await expect(
      containWritablePath(path.join(downloads, "new.epub"), roots)
    ).rejects.toMatchObject({
      code: "ROOT_UNAVAILABLE",
    });
  });

  it("rejects an explicit source alias into a protected namespace at each use", async () => {
    const protectedDir = path.join(fixture, "app-data");
    const alias = path.join(fixture, "source-alias");
    mkdirSync(protectedDir);
    linkDirectory(protectedDir, alias);
    const source = { ...root("downloads", alias, false), excludedPaths: [protectedDir] };
    await expect(containPath(path.join(alias, "synthetic.key"), [source])).rejects.toMatchObject({
      code: "ROOT_UNAVAILABLE",
    });
  });

  it.each([false, true])(
    "keeps an overlapping read-only declaration restrictive (reversed=%s)",
    async (reversed) => {
      const library = path.join(fixture, "library");
      const downloads = path.join(library, "downloads");
      mkdirSync(downloads, { recursive: true });
      const roots = [root("library", library, true), root("downloads", downloads, false)];
      if (reversed) roots.reverse();
      expect((await containPath(path.join(downloads, "new.epub"), roots)).root.id).toBe(
        "downloads"
      );
      await expect(
        containWritablePath(path.join(downloads, "new.epub"), roots)
      ).rejects.toMatchObject({
        code: "ROOT_UNAVAILABLE",
      });
    }
  );

  it("refuses a link that escapes its selected declaration even into another registered root", async () => {
    const downloads = path.join(fixture, "downloads");
    const library = path.join(fixture, "library");
    mkdirSync(downloads);
    mkdirSync(library);
    linkDirectory(library, path.join(downloads, "escape"));
    await expect(
      containPath(path.join(downloads, "escape", "new.epub"), [
        root("library", library, true),
        root("downloads", downloads, false),
      ])
    ).rejects.toMatchObject({ code: "SYMLINK_ESCAPE" });
  });

  it("retains legitimate root aliases, missing targets and intentional library domain duplicates", async () => {
    const library = path.join(fixture, "library");
    const alias = path.join(fixture, "library-alias");
    mkdirSync(library);
    linkDirectory(library, alias);
    const roots = [root("series", alias, true), root("episode", alias, true)];
    for (const candidate of [
      path.join(alias, "season", "new.mkv"),
      path.join(library, "season", "new.mkv"),
    ]) {
      const target = await containWritablePath(candidate, roots);
      expect(target.root).toEqual(roots[0]);
      expect(target.relativePath).toBe("season/new.mkv");
      expect(target.realPath).toBe(path.join(library, "season", "new.mkv"));
    }
  });
});

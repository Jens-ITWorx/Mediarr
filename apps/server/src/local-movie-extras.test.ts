import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extraFileKind, extraFolderKind, localMovieExtras } from "./services/localMovieExtras.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("FS034 local movie extras", () => {
  it("recognises extras by folder and by file suffix only", () => {
    expect(extraFolderKind("Behind The Scenes")).toBe("behindthescenes");
    expect(extraFolderKind("Featurettes")).toBe("featurette");
    expect(extraFolderKind("Subs")).toBeNull();
    expect(extraFileKind("Dune (2021)-featurette.mkv")).toBe("featurette");
    expect(extraFileKind("Dune.deletedscene.mp4")).toBe("deleted");
    expect(extraFileKind("Dune (2021).mkv")).toBeNull();
    expect(extraFileKind("Dune-trailer.srt")).toBeNull();
  });

  it("lists extras beside the feature inside a registered root without touching anything", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mediarr-extras-"));
    dirs.push(root);
    const movie = path.join(root, "Dune (2021)");
    mkdirSync(path.join(movie, "Featurettes"), { recursive: true });
    mkdirSync(path.join(movie, "Subs"), { recursive: true });
    writeFileSync(path.join(movie, "Dune (2021).mkv"), "feature");
    writeFileSync(path.join(movie, "Dune (2021)-trailer.mp4"), "trailer!");
    writeFileSync(path.join(movie, "Featurettes", "Making of.mkv"), "making");
    writeFileSync(path.join(movie, "Featurettes", "notes.txt"), "x");
    writeFileSync(path.join(movie, "Subs", "Dune.featurette.mkv"), "no");
    const before = readdirSync(movie).sort();
    const result = await localMovieExtras(
      [path.join(movie, "Dune (2021).mkv")],
      [{ id: "movies", kind: "library", path: root, writable: false }],
      async (file) => (file.endsWith("Making of.mkv") ? 1234 : null)
    );
    expect(result.folders).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.extras).toEqual([
      { name: "Making of.mkv", relativePath: "Featurettes/Making of.mkv", kind: "featurette", sizeBytes: 6, durationSeconds: 1234 },
      { name: "Dune (2021)-trailer.mp4", relativePath: "Dune (2021)-trailer.mp4", kind: "trailer", sizeBytes: 8, durationSeconds: null },
    ]);
    expect(readdirSync(movie).sort()).toEqual(before);
  });

  it("reads nothing outside a registered root", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-extras-out-"));
    const root = mkdtempSync(path.join(tmpdir(), "mediarr-extras-root-"));
    dirs.push(outside, root);
    writeFileSync(path.join(outside, "x-trailer.mkv"), "t");
    const result = await localMovieExtras(
      [path.join(outside, "x.mkv")],
      [{ id: "movies", kind: "library", path: root, writable: false }],
      async () => null
    );
    expect(result).toEqual({ folders: 0, extras: [], truncated: false });
  });
});

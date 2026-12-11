import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { browseImportFolder } from "./services/import-browser.js";

const fixtures: string[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediarr-import-browser-"));
  fixtures.push(dir);
  return { dir, roots: [{ id: "fixture", kind: "import" as const, path: dir, writable: false }] };
}
describe("mounted import folder browser", () => {
  it("never offers the per-root recycle bin as a manual-import source (S2)", async () => {
    const { dir, roots } = await fixture();
    await mkdir(path.join(dir, ".mediarr-recycle", "2026-10-29"), { recursive: true });
    await writeFile(path.join(dir, "movie.mkv"), "fixture");
    const root = await browseImportFolder(roots, "fixture");
    expect(root.entries.map((item) => item.name)).toEqual(["movie.mkv"]);
    await expect(
      browseImportFolder(roots, "fixture", path.join(".mediarr-recycle", "2026-10-29"))
    ).rejects.toMatchObject({ code: "ROOT_UNAVAILABLE" });
  });
  it("shows only the current level and navigates back to its registered root", async () => {
    const { dir, roots } = await fixture();
    await mkdir(path.join(dir, "Season 1"));
    await writeFile(path.join(dir, "Season 1", "episode.mkv"), "fixture");
    await writeFile(path.join(dir, "movie.mkv"), "fixture");
    const root = await browseImportFolder(roots, "fixture");
    expect(root.parent).toBeNull();
    expect(root.entries.map((item) => item.name)).toEqual(["Season 1", "movie.mkv"]);
    const child = await browseImportFolder(roots, "fixture", "Season 1");
    expect(child.parent).toBe("");
    expect(child.entries[0]?.name).toBe("episode.mkv");
  });
  it("paginates a large directory without dropping entries", async () => {
    const { dir, roots } = await fixture();
    await Promise.all(
      Array.from({ length: 205 }, (_, index) =>
        writeFile(path.join(dir, `${index}.mkv`), "fixture")
      )
    );
    const first = await browseImportFolder(roots, "fixture");
    const second = await browseImportFolder(roots, "fixture", "", first.nextOffset!);
    expect(first.entries).toHaveLength(200);
    expect(second.entries).toHaveLength(5);
    expect(second.nextOffset).toBeNull();
    expect(new Set([...first.entries, ...second.entries].map((item) => item.path)).size).toBe(205);
  });
  it("requires a configured root and rejects paths outside that root", async () => {
    const { roots } = await fixture();
    await expect(browseImportFolder(roots, "missing")).rejects.toMatchObject({
      code: "ROOT_NOT_REGISTERED",
    });
    await expect(browseImportFolder(roots, "fixture", "..")).rejects.toMatchObject({
      code: "ROOT_NOT_REGISTERED",
    });
  });
});

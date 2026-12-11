import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, mkdir, rename, rm, symlink } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import type { RegisteredRoot } from "@mediarr/storage";
import {
  browseDownloadMoveTarget,
  captureDownloadMoveTarget,
  inverseDownloadMoveMapping,
  verifyDownloadMoveTarget,
} from "./downloadMoveTarget.js";
const fixtures: string[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await rm(fixture, { recursive: true, force: true });
});
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-download-target-"));
  fixtures.push(dir);
  const downloads = path.join(dir, "downloads"),
    complete = path.join(downloads, "complete");
  await mkdir(complete, { recursive: true });
  const roots: RegisteredRoot[] = [
    { id: "downloads:0", kind: "downloads", path: downloads, writable: false },
  ];
  const mappings = [{ localPrefix: downloads, remotePrefix: "/client/downloads" }];
  return {
    dir,
    downloads,
    complete,
    roots,
    mappings,
    selection: { rootId: "downloads:0", relativePath: "complete" },
  };
}
it("OP041 proves a unique configured namespace without widening Workbench source-only roots", async () => {
  const f = await fixture(),
    before = JSON.stringify(f.roots),
    witness = await captureDownloadMoveTarget(f.roots, f.mappings, f.selection);
  expect(witness.remotePath).toBe("/client/downloads/complete");
  expect(witness.localPath).toBe(f.complete);
  expect(await verifyDownloadMoveTarget(witness, f.roots, f.mappings)).toBe(true);
  expect(JSON.stringify(f.roots)).toBe(before);
  expect(f.roots[0]!.writable).toBe(false);
  await rename(f.complete, path.join(f.downloads, "old-complete"));
  await mkdir(f.complete);
  expect(await verifyDownloadMoveTarget(witness, f.roots, f.mappings)).toBe(false);
});
it("OP041 refuses ambiguous inverse mappings and shadowed roundtrips instead of choosing a path", async () => {
  const f = await fixture();
  expect(() =>
    inverseDownloadMoveMapping(
      [...f.mappings, { localPrefix: f.complete, remotePrefix: "/other" }],
      f.complete
    )
  ).toThrow();
  try {
    inverseDownloadMoveMapping(
      [...f.mappings, { localPrefix: f.complete, remotePrefix: "/other" }],
      f.complete
    );
  } catch (error) {
    expect(error).toMatchObject({ reason: "mapping-ambiguous" });
  }
  expect(() =>
    inverseDownloadMoveMapping(
      [
        ...f.mappings,
        { localPrefix: path.join(f.dir, "different"), remotePrefix: "/client/downloads/complete" },
      ],
      f.complete
    )
  ).toThrow();
  await expect(captureDownloadMoveTarget(f.roots, [], f.selection)).rejects.toMatchObject({
    reason: "mapping-unavailable",
  });
});
it("OP041 folder browsing omits files/protected namespaces/absolute host paths and selected private targets remain unavailable", async () => {
  const f = await fixture(),
    library = path.join(f.downloads, "library");
  await mkdir(library);
  const roots = [
    ...f.roots,
    {
      id: "library:movie",
      kind: "library" as const,
      path: library,
      writable: true,
      domain: "movie",
    },
  ];
  const page = await browseDownloadMoveTarget(roots, f.mappings, {
    rootId: "downloads:0",
    relativePath: "",
  });
  expect(page.entries.map((entry) => entry.name)).toEqual(["complete"]);
  expect(JSON.stringify(page)).not.toContain(f.dir);
  expect(page.selectable).toBe(false);
  expect(page.blockedReason).toBe("protected-namespace");
  await expect(
    captureDownloadMoveTarget(roots, f.mappings, { rootId: "downloads:0", relativePath: "library" })
  ).rejects.toMatchObject({ reason: "protected-namespace" });
  await expect(
    captureDownloadMoveTarget(roots, f.mappings, { rootId: "library:movie", relativePath: "" })
  ).rejects.toMatchObject({ reason: "root-unavailable" });
  const witness = await captureDownloadMoveTarget(roots, f.mappings, f.selection);
  expect(
    await verifyDownloadMoveTarget(
      witness,
      [
        ...roots,
        { id: "new-private", kind: "library", domain: "adult", path: f.complete, writable: false },
      ],
      f.mappings
    )
  ).toBe(false);
});
it("OP041 refuses traversal and symlink aliases even when they resolve back into a registered download root", async () => {
  const f = await fixture();
  await symlink(f.complete, path.join(f.downloads, "link"), "junction");
  await expect(
    captureDownloadMoveTarget(f.roots, f.mappings, { rootId: "downloads:0", relativePath: "link" })
  ).rejects.toMatchObject({ reason: "root-unavailable" });
  await expect(
    captureDownloadMoveTarget(f.roots, f.mappings, { rootId: "downloads:0", relativePath: "../" })
  ).rejects.toMatchObject({ reason: "root-unavailable" });
  expect(() =>
    inverseDownloadMoveMapping(
      [{ localPrefix: f.downloads, remotePrefix: "C:relative" }],
      f.complete
    )
  ).toThrow();
});

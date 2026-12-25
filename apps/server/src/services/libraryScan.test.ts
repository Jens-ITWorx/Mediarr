import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { proveMissingAttachment, scanIntegrityRoots, scanLibraryRoots } from "./libraryScan.js";

const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const tmp = await fs.mkdtemp(path.join(tmpdir(), "mediarr-library-scan-"));
  cleanup.push(tmp);
  const root = path.join(tmp, "movies");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "present.mkv"), "fixture");
  return { tmp, root };
}

describe("library scan absence evidence", () => {
  it("rechecks attachment absence and compares only previously indexed physical identities", async () => {
    const { root } = await fixture();
    const file = path.join(root, "present.mkv");
    const stat = await fs.lstat(file);
    const device = String(stat.dev);
    const gone = path.join(root, "gone.mkv");
    expect(await proveMissingAttachment(gone, device)).toBe(true);
    expect(await proveMissingAttachment(gone, device + "1")).toBe(false);
    await fs.writeFile(gone, "new");
    expect(await proveMissingAttachment(gone, device)).toBe(false);
    const scan = await scanIntegrityRoots([root], new AbortController().signal);
    try {
      const row = { path: file, device_id: device, inode: String(stat.ino),
        size_bytes: stat.size, link_count: stat.nlink };
      expect(scan.device(file)).toBe(stat.dev);
      expect(await scan.unchanged(row)).toBe(true);
      expect(await scan.unchanged({ ...row, size_bytes: stat.size + 1 })).toBe(false);
      expect(await scan.unchanged({ ...row, path: file + ".moved" })).toBe(false);
    } finally {
      await scan.close();
    }
  });

  it("S2: never reports the per-root recycle bin as library media", async () => {
    const { root } = await fixture();
    const recycled = path.join(root, ".mediarr-recycle", "2026-10-29");
    await fs.mkdir(recycled, { recursive: true });
    await fs.writeFile(path.join(recycled, "intent-Old (2019).mkv"), "fixture");
    const scan = await scanLibraryRoots([root]);
    expect([...scan.onDisk]).toEqual([path.join(root, "present.mkv")]);
  });
  it("does not treat an absent mount's underlying device as missing media", async () => {
    const { root } = await fixture();
    const scan = await scanLibraryRoots([root]);
    const device = String((await fs.lstat(root)).dev);
    expect(await scan.classify(path.join(root, "gone.mkv"), device)).toBe("missing");
    expect(await scan.classify(path.join(root, "gone.mkv"), `${device}1`)).toBe("unknown");
    expect(
      scan.unavailable.some((item) => item.reason === "expected-storage-device-unavailable")
    ).toBe(true);
  });
  it("recognizes real missing paths but excludes sibling prefixes and offline roots", async () => {
    const { tmp, root } = await fixture();
    const scan = await scanLibraryRoots([root, path.join(tmp, "offline")]);
    expect(await scan.classify(path.join(root, "present.mkv"))).toBe("present");
    expect(await scan.classify(path.join(root, "missing.mkv"))).toBe("missing");
    expect(await scan.classify(path.join(root, "removed-folder", "old.mkv"))).toBe("missing");
    expect(await scan.classify(path.join(tmp, "movies-old", "old.mkv"))).toBe("outside");
    expect(await scan.classify(path.join(tmp, "offline", "old.mkv"))).toBe("unknown");
    expect(scan.unavailable.some((item) => item.path === path.join(tmp, "offline"))).toBe(true);
  });
  it("does not traverse a directory symlink loop", async () => {
    const { root } = await fixture();
    await fs.symlink(
      root,
      path.join(root, "loop"),
      process.platform === "win32" ? "junction" : "dir"
    );
    const scan = await scanLibraryRoots([root]);
    expect(scan.onDisk.size).toBe(1);
    expect(await scan.classify(path.join(root, "loop", "anything.mkv"))).toBe("unknown");
    expect(scan.unavailable.some((item) => item.reason === "symlink-not-traversed")).toBe(true);
  });
  it("refuses missing classification beneath an unreadable subtree", async () => {
    const { root } = await fixture();
    const unavailable = path.join(root, "unavailable");
    await fs.mkdir(unavailable);
    await fs.writeFile(path.join(unavailable, "hidden.mkv"), "fixture");
    // Permission injection is deterministic on Windows/admin CI where chmod cannot revoke reads.
    const readdir = (async (directory: string) => {
      if (directory === unavailable)
        throw Object.assign(new Error("access denied"), { code: "EACCES" });
      return fs.readdir(directory);
    }) as typeof fs.readdir;
    const scan = await scanLibraryRoots([root], { fs: { lstat: fs.lstat, readdir } });
    expect(await scan.classify(path.join(unavailable, "hidden.mkv"))).toBe("unknown");
    expect(await scan.classify(path.join(unavailable, "missing.mkv"))).toBe("unknown");
    expect(await scan.classify(path.join(root, "missing.mkv"))).toBe("missing");
  });
  it("cancels during traversal without producing a usable absence snapshot", async () => {
    const { root } = await fixture();
    const controller = new AbortController();
    const readdir = (async (directory: string) => {
      const entries = await fs.readdir(directory);
      controller.abort(new Error("cancelled by operator"));
      return entries;
    }) as typeof fs.readdir;
    await expect(
      scanLibraryRoots([root], { signal: controller.signal, fs: { lstat: fs.lstat, readdir } })
    ).rejects.toThrow("cancelled by operator");
  });
  it("fences a root replaced after the scan and a directory changed after observation", async () => {
    const { tmp, root } = await fixture();
    const scan = await scanLibraryRoots([root]);
    await fs.rename(root, path.join(tmp, "original"));
    await fs.mkdir(root);
    expect(await scan.classify(path.join(root, "present.mkv"))).toBe("unknown");
    expect(await scan.classify(path.join(root, "missing.mkv"))).toBe("unknown");
    const next = await scanLibraryRoots([root]);
    await fs.mkdir(path.join(root, "new-directory"));
    expect(await next.classify(path.join(root, "missing.mkv"))).toBe("unknown");
  });
  it("does not infer absence from unchanged timestamps when directory entries changed", async () => {
    const { root } = await fixture();
    const original = await fs.lstat(root);
    const lstat = (async (filePath: string) =>
      filePath === root ? original : fs.lstat(filePath)) as typeof fs.lstat;
    const scan = await scanLibraryRoots([root], { fs: { lstat, readdir: fs.readdir } });
    expect(await scan.classify(path.join(root, "missing.mkv"))).toBe("missing");
    // Simulate a filesystem with coarse timestamps without sleeping or changing the clock.
    await fs.rename(path.join(root, "present.mkv"), path.join(root, "renamed.mkv"));
    expect(await scan.classify(path.join(root, "missing.mkv"))).toBe("unknown");
    expect(scan.unavailable).toContainEqual({
      path: root,
      reason: "directory-changed-after-scan",
    });
  });
  it("rechecks directory entries after the absent component lookup", async () => {
    const { root } = await fixture();
    const original = await fs.lstat(root);
    const missing = path.join(root, "missing.mkv");
    const lstat = (async (filePath: string) => {
      if (filePath === root) return original;
      if (filePath === missing) {
        await fs.mkdir(path.join(root, "new-directory"));
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      return fs.lstat(filePath);
    }) as typeof fs.lstat;
    const scan = await scanLibraryRoots([root], { fs: { lstat, readdir: fs.readdir } });
    expect(await scan.classify(missing)).toBe("unknown");
  });
  it("keeps absence unknown when re-reading directory entries fails", async () => {
    const { root } = await fixture();
    let readable = true;
    const readdir = (async (directory: string) => {
      if (!readable) throw Object.assign(new Error("access denied"), { code: "EACCES" });
      return fs.readdir(directory);
    }) as typeof fs.readdir;
    const scan = await scanLibraryRoots([root], { fs: { lstat: fs.lstat, readdir } });
    readable = false;
    expect(await scan.classify(path.join(root, "missing.mkv"))).toBe("unknown");
    expect(scan.unavailable).toContainEqual({ path: root, reason: "EACCES" });
  });
  it("cancels while re-reading absence evidence", async () => {
    const { root } = await fixture();
    const controller = new AbortController();
    let scanned = false;
    const readdir = (async (directory: string) => {
      const entries = await fs.readdir(directory);
      if (scanned) controller.abort(new Error("cancelled by operator"));
      return entries;
    }) as typeof fs.readdir;
    const scan = await scanLibraryRoots([root], {
      signal: controller.signal,
      fs: { lstat: fs.lstat, readdir },
    });
    scanned = true;
    await expect(scan.classify(path.join(root, "missing.mkv"))).rejects.toThrow(
      "cancelled by operator"
    );
  });
  it("rejects a root replaced while its directory is being enumerated", async () => {
    const { tmp, root } = await fixture();
    const readdir = (async (directory: string) => {
      const entries = await fs.readdir(directory);
      if (directory === root) {
        await fs.rename(root, path.join(tmp, "replaced-during-scan"));
        await fs.mkdir(root);
      }
      return entries;
    }) as typeof fs.readdir;
    const scan = await scanLibraryRoots([root], { fs: { lstat: fs.lstat, readdir } });
    expect(await scan.classify(path.join(root, "present.mkv"))).toBe("unknown");
    expect(scan.unavailable.some((entry) => entry.reason === "root-changed-during-scan")).toBe(
      true
    );
  });

  it("keeps scan order while resolving normalized paths against the deepest root", async () => {
    const { root } = await fixture();
    const nested = path.join(root, "offline");
    const deeper = path.join(nested, "mount");
    const scan = await scanLibraryRoots([root, nested, deeper]);
    expect(scan.unavailable.map((entry) => entry.path)).toEqual([nested, deeper]);
    expect(await scan.classify(deeper + path.sep + "./old.mkv")).toBe("unknown");
    expect(await scan.classify(path.join(root, "offline-old", "old.mkv"))).toBe("missing");
    expect(await scan.classify(path.join(root, "present.mkv"))).toBe("present");
  });

  it("does not fall back to a parent when a nested registered root is offline", async () => {
    const { root } = await fixture();
    const nested = path.join(root, "offline-mount");
    const scan = await scanLibraryRoots([root, nested]);
    expect(await scan.classify(path.join(nested, "old.mkv"))).toBe("unknown");
  });

  it("S12: memoizes present classifications, re-proves absence, records file stats", async () => {
    const { root } = await fixture();
    let lstats = 0;
    const lstat = (async (filePath: string) => {
      lstats++;
      return fs.lstat(filePath);
    }) as typeof fs.lstat;
    const scan = await scanLibraryRoots([root], { fs: { lstat, readdir: fs.readdir } });
    const present = path.join(root, "present.mkv");
    expect(scan.fileStats.get(present)?.isFile()).toBe(true);
    lstats = 0;
    expect(await scan.classify(present)).toBe("present");
    const first = lstats;
    expect(await scan.classify(present)).toBe("present");
    expect(lstats).toBe(first); // second classification is free
    expect(await scan.classify(path.join(root, "gone.mkv"))).toBe("missing");
    const afterMissing = lstats;
    expect(await scan.classify(path.join(root, "gone.mkv"))).toBe("missing");
    expect(lstats).toBeGreaterThan(afterMissing); // absence re-proven every time
  });
  it("S12: dedupes repeated issues", async () => {
    const { root } = await fixture();
    for (let i = 0; i < 50; i++) await fs.mkdir(path.join(root, `d${i}`));
    const lstat = (async (filePath: string) => {
      if (path.basename(filePath).startsWith("d"))
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      return fs.lstat(filePath);
    }) as typeof fs.lstat;
    const scan = await scanLibraryRoots([root], { fs: { lstat, readdir: fs.readdir } });
    await scan.classify(path.join(root, "d1", "x.mkv"));
    await scan.classify(path.join(root, "d1", "x.mkv"));
    const issues = scan.unavailable.map((issue) => `${issue.path}|${issue.reason}`);
    expect(new Set(issues).size).toBe(issues.length);
    for (let i = 0; i < 50; i++)
      expect(scan.unavailable).toContainEqual({ path: path.join(root, `d${i}`), reason: "EACCES" });
  });
  it("preserves collision chains and failed entry order across stat batches", async () => {
    const { root } = await fixture();
    const names = Array.from({ length: 1025 }, (_, i) => String(i));
    names[0] = "Ame\u0301lie";
    names[512] = "AM\u00c9LIE";
    names[1024] = "am\u00e9lie";
    const readdir = (async () => names) as unknown as typeof fs.readdir;
    const scan = await scanLibraryRoots([root], { fs: { readdir, lstat: fs.lstat } });
    const paths = names.map((name) => path.join(root, name));
    expect(scan.unavailable.map((item) => item.path)).toEqual(paths);
    expect(scan.collisions).toEqual([
      { a: paths[0], b: paths[512] },
      { a: paths[512], b: paths[1024] },
    ]);
  });

  it("S18: reports NFC-equivalent case-fold collisions", async () => {
    const { root } = await fixture();
    await fs.writeFile(path.join(root, "Ame\u0301lie.mkv"), "a");
    await fs.writeFile(path.join(root, "AM\u00c9LIE.mkv"), "b");
    const names = await fs.readdir(root);
    // a filesystem that itself normalizes or case-folds names cannot hold both
    if (!names.includes("AM\u00c9LIE.mkv") || !names.includes("Ame\u0301lie.mkv")) return;
    const scan = await scanLibraryRoots([root]);
    expect(scan.collisions).toHaveLength(1);
  });
});

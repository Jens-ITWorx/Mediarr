import type * as FsPromises from "node:fs/promises";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectAddFolder } from "./add-folder-evidence.js";

// chmod(000) remains readable to a root runner. Inject the actual filesystem error at
// exactly one disposable path; every other operation still uses the real filesystem.
const access = vi.hoisted(() => ({ deniedPath: null as string | null, deniedCalls: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    opendir: (...args: Parameters<typeof actual.opendir>) => {
      if (args[0] === access.deniedPath) {
        access.deniedCalls++;
        return Promise.reject(Object.assign(new Error("Fixture permission denied"), { code: "EACCES" }));
      }
      return actual.opendir(...args);
    },
  };
});

describe("FS052 add folder evidence", () => {
  let base: string;
  afterEach(async () => {
    access.deniedPath = null;
    access.deniedCalls = 0;
    if (base) await rm(base, { recursive: true, force: true });
  });
  it("distinguishes populated, empty and missing folders", async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "fs052-"));
    await mkdir(path.join(base, "pop"));
    await mkdir(path.join(base, "empty"));
    await writeFile(path.join(base, "pop", "movie.mkv"), "synthetic");
    expect(await inspectAddFolder(base, "pop")).toMatchObject({
      state: "contains_video",
      totalObserved: 1,
      truncated: false,
    });
    expect(await inspectAddFolder(base, "empty")).toMatchObject({
      state: "empty",
      totalObserved: 0,
    });
    expect(await inspectAddFolder(base, "absent")).toEqual({
      state: "missing",
      reason: "missing_folder",
    });
  });
  it("refuses parent traversal and symlink escape", async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "fs052-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "fs052-out-"));
    await symlink(outside, path.join(base, "linked"), "junction");
    expect(await inspectAddFolder(base, "../outside")).toMatchObject({
      state: "unknown",
      reason: "unsafe_root",
    });
    expect(await inspectAddFolder(base, "linked")).toMatchObject({
      state: "unknown",
      reason: "unsafe_root",
    });
    await rm(outside, { recursive: true, force: true });
  });
  it("does not turn unreadable evidence into empty", async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "fs052-"));
    await mkdir(path.join(base, "locked"));
    access.deniedPath = path.join(base, "locked");
    const result = await inspectAddFolder(base, "locked");
    expect(access.deniedCalls).toBe(1);
    expect(result).toMatchObject({ state: "unknown", reason: "unreadable" });
  });
  it("finds nested Series media and refuses to call a depth-limited scan empty", async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "fs052-"));
    await mkdir(path.join(base, "series", "Season 01"), { recursive: true });
    await writeFile(path.join(base, "series", "Season 01", "episode.mkv"), "synthetic");
    expect(await inspectAddFolder(base, "series")).toMatchObject({
      state: "contains_video",
      totalObserved: 2,
      truncated: false,
    });
    await mkdir(path.join(base, "deep", "a", "b", "c", "d"), { recursive: true });
    expect(await inspectAddFolder(base, "deep")).toEqual({
      state: "unknown",
      reason: "incomplete",
    });
  });
  it("returns unknown when the declared root is offline", async () => {
    base = path.join(os.tmpdir(), `fs052-missing-${Date.now()}`);
    expect(await inspectAddFolder(base, "movie")).toEqual({
      state: "unknown",
      reason: "unreadable",
    });
  });
  it("returns unknown when the bounded scan has unseen entries", async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "fs052-"));
    await mkdir(path.join(base, "large"));
    for (let index = 0; index < 501; index++)
      await writeFile(path.join(base, "large", `entry-${index}.txt`), "");
    expect(await inspectAddFolder(base, "large")).toEqual({
      state: "unknown",
      reason: "incomplete",
    });
  });
});

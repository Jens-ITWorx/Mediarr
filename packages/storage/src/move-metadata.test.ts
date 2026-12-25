import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preserveOwnerOnHandle, verifiedCrossDeviceMove, verifiedMove } from "./fsops.js";

/**
 * Release matrix "Bestandsdatum, eigenaar, groepsrechten en alle nevenbestanden": a move that has to
 * copy (another filesystem) keeps the file's times, permissions, owner and group like a rename does,
 * and a move that fails before it commits leaves the source exactly as it was.
 */
const posix = process.platform !== "win32";
const stamp = new Date("2019-04-05T06:07:08.000Z");
const directories: string[] = [];

function fresh(root = tmpdir()): string {
  const dir = mkdtempSync(path.join(root, "mediarr-move-metadata-"));
  directories.push(dir);
  return dir;
}

function seed(file: string): void {
  writeFileSync(file, "movie bytes that must arrive unchanged");
  if (posix) chmodSync(file, 0o640);
  utimesSync(file, stamp, stamp);
}

function metadata(file: string) {
  const stats = statSync(file);
  return {
    mtime: stats.mtime.toISOString(),
    ...(posix ? { mode: stats.mode & 0o7777, uid: stats.uid, gid: stats.gid } : {}),
  };
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a copying move keeps the file's metadata", () => {
  let dir: string;
  beforeEach(() => {
    dir = fresh();
  });

  it("keeps time, permissions, owner and group on the placed file", async () => {
    const source = path.join(dir, "Alien (1979).mkv");
    const target = path.join(dir, "moved", "Alien (1979).mkv");
    seed(source);
    const before = metadata(source);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.dirname(target));
    await verifiedCrossDeviceMove(source, target);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("movie bytes that must arrive unchanged");
    expect(metadata(target)).toEqual(before);
  });

  it("rolls back before the commit and leaves the source untouched", async () => {
    const source = path.join(dir, "Alien (1979).mkv");
    const target = path.join(dir, "Alien (1979) moved.mkv");
    seed(source);
    const before = metadata(source);
    await expect(
      verifiedCrossDeviceMove(source, target, {
        afterPlace: async () => {
          throw new Error("disk went away");
        },
      })
    ).rejects.toThrow("disk went away");
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("movie bytes that must arrive unchanged");
    expect(metadata(source)).toEqual(before);
  });
});

describe("owner and group follow what the process may set", () => {
  const source = { uid: 1000n, gid: 100n };

  it("keeps both when allowed", async () => {
    const calls: [number, number][] = [];
    const result = await preserveOwnerOnHandle(
      { chown: async (uid: number, gid: number) => void calls.push([uid, gid]) },
      source
    );
    expect(result).toBe("kept");
    expect(calls).toEqual([[1000, 100]]);
  });

  it("keeps the group when the owner may not be given away", async () => {
    const calls: [number, number][] = [];
    const result = await preserveOwnerOnHandle(
      {
        chown: async (uid: number, gid: number) => {
          calls.push([uid, gid]);
          if (uid !== -1) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
        },
      },
      source
    );
    expect(result).toBe("group-only");
    expect(calls).toEqual([
      [1000, 100],
      [-1, 100],
    ]);
  });

  it("reports when neither may be set, and never hides other failures", async () => {
    const denied = {
      chown: async () => Promise.reject(Object.assign(new Error("no"), { code: "EPERM" })),
    };
    expect(await preserveOwnerOnHandle(denied, source)).toBe("not-permitted");
    const broken = {
      chown: async () => Promise.reject(Object.assign(new Error("io"), { code: "EIO" })),
    };
    await expect(preserveOwnerOnHandle(broken, source)).rejects.toThrow("io");
  });
});

describe.runIf(process.platform === "linux" && existsSync("/dev/shm"))(
  "a move between two real filesystems",
  () => {
    it("keeps time, permissions, owner and group, and removes the source only after placing", async () => {
      const from = fresh();
      const to = fresh("/dev/shm");
      expect(statSync(from).dev).not.toBe(statSync(to).dev);
      const source = path.join(from, "Episode.S01E01.mkv");
      const target = path.join(to, "Episode.S01E01.mkv");
      seed(source);
      const before = metadata(source);
      await verifiedMove(source, target);
      expect(existsSync(source)).toBe(false);
      expect(metadata(target)).toEqual(before);
    });
  }
);

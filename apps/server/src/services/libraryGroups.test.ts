import { expect, it, vi } from "vitest";
import { decodeGroups, encodeGroups, rustGroups } from "./libraryGroups.js";
import { scanLibraryRoots } from "./libraryScan.js";
import * as fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

const names = Array.from({ length: 256 }, (_, i) => (i % 2 ? "Ame\u0301lie" : "AM\u00c9LIE"));
const fold = (s: string) => s.normalize("NFC").toLowerCase();

it("rejects incomplete, repeated, reversed and out-of-range helper indices", () => {
  const keys = encodeGroups(["b", "a", "a"], fold)!;
  const order = (...indices: number[]) => {
    const bytes = Buffer.alloc(indices.length * 4);
    indices.forEach((v, i) => bytes.writeUInt32LE(v, 4 * i));
    return decodeGroups(keys, bytes);
  };
  expect(order(1, 2, 0)).toEqual(Int32Array.of(-1, -1, 1));
  for (const invalid of [
    [1, 2],
    [1, 1, 0],
    [2, 1, 0],
    [0, 1, 2],
    [1, 2, 3],
  ])
    expect(order(...invalid)).toBeUndefined();
});

it("compares UTF-8 ranges without crossing separators or losing Unicode ties", () => {
  const batch = encodeGroups(["ab", "a", "\u00c9", "e\u0301", "a\n"], fold)!;
  expect(batch.input.toString()).toBe("ab\0a\0\u00e9\0\u00e9\0a\n\0");
  const reply = Buffer.alloc(20);
  [1, 4, 0, 2, 3].forEach((index, i) => reply.writeUInt32LE(index, i * 4));
  expect(decodeGroups(batch, reply)).toEqual(Int32Array.of(-1, -1, -1, 2, -1));
  for (const key of ["", "a\0b", "\ud800"]) expect(encodeGroups([key], fold)).toBeUndefined();
});

it("rejects alternate executables before preparing any input", async () => {
  const prepare = vi.fn(fold);
  expect(await rustGroups(process.execPath, names, prepare)).toBeUndefined();
  expect(prepare).not.toHaveBeenCalled();
});

const binary = process.env.MEDIARR_RUST_GROUPS;
it.skipIf(!binary)("accepts the configured Rust binary without fallback", async () => {
  expect(await rustGroups(binary!, names, fold)).toEqual(Int32Array.from(names, (_, i) => i - 1));
});

it("preserves collision and error order without replaying reads on helper failure", async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "mediarr-groups-"));
  try {
    const entries = [...names.slice(0, 3), ...names.slice(3).map((_, i) => String(i))];
    const read = vi.fn(async () => entries);
    const io = { readdir: read as unknown as typeof fs.readdir, lstat: fs.lstat };
    vi.stubEnv("MEDIARR_RUST_GROUPS", "");
    const baseline = await scanLibraryRoots([root], { fs: io });
    expect(baseline.collisions).toHaveLength(2);
    for (const helper of [path.join(root, "missing-helper"), ...(binary ? [binary] : [])]) {
      vi.stubEnv("MEDIARR_RUST_GROUPS", helper);
      read.mockClear();
      const scan = await scanLibraryRoots([root], { fs: io });
      expect(read).toHaveBeenCalledTimes(1);
      expect(scan.collisions).toEqual(baseline.collisions);
      expect(scan.unavailable).toEqual(baseline.unavailable);
    }
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});

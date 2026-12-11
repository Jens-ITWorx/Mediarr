import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  assertMusicRenameDirectory,
  createMusicRenameDirectoryReview,
} from "./musicRenameDirectory.js";

const io = vi.hoisted(() => ({
  calls: [] as string[],
  names: undefined as string[] | undefined,
  failAt: 0,
  yielded: 0,
  closed: 0,
  afterEntries: undefined as (() => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      io.calls.push(String(args[0]));
      if (io.calls.length === io.failAt) throw new Error("Disposable directory read failure");
      if (io.names) {
        const names = io.names;
        return {
          async *[Symbol.asyncIterator]() {
            try {
              for (const name of names) {
                io.yielded++;
                yield { name };
              }
              io.afterEntries?.();
            } finally {
              io.closed++;
            }
          },
        };
      }
      return actual.opendir(...args);
    },
  };
});

let directory: string;
let source: string;
beforeEach(() => {
  io.calls = [];
  io.names = undefined;
  io.failAt = 0;
  io.yielded = 0;
  io.closed = 0;
  io.afterEntries = undefined;
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-music-directory-"));
  source = path.join(directory, "song.flac");
  writeFileSync(source, "Unchanged synthetic source bytes");
});
afterEach(() => {
  expect(readFileSync(source, "utf8")).toBe("Unchanged synthetic source bytes");
  if (
    path.dirname(path.resolve(directory)) !== path.resolve(tmpdir()) ||
    !path.basename(directory).startsWith("mediarr-music-directory-")
  )
    throw new Error("Unsafe directory witness fixture cleanup");
  rmSync(directory, { recursive: true, force: true });
});

it("checks basename-specific holds independently against one shared complete witness", async () => {
  writeFileSync(path.join(directory, "song.lrc"), "Disposable lyrics");
  const review = createMusicRenameDirectoryReview();
  await expect(review.assert(path.join(directory, "other.flac"))).resolves.toBeUndefined();
  await expect(review.assert(source)).rejects.toMatchObject({ statusCode: 409 });
  await expect(review.assert(path.join(directory, "other.flac"))).resolves.toBeUndefined();
  await review.verify();
  expect(io.calls).toEqual([directory, directory]);
});

it("keeps NFC and case-insensitive basename matching without normalizing witness names", async () => {
  io.names = ["Caf\u00e9.FLAC", "Cafe\u0301.LRC"];
  await expect(
    assertMusicRenameDirectory(path.join(directory, "Caf\u00e9.FLAC"))
  ).rejects.toMatchObject({
    statusCode: 409,
  });
});

it.each(["JPG", "png", "AVIF", "mp3", "mka", "wv"])(
  "retains the existing allowed companion extension %s",
  async (extension) => {
    io.names = ["song.flac", `song.${extension}`, "unrelated.lrc"];
    await expect(assertMusicRenameDirectory(source)).resolves.toBeUndefined();
  }
);

it("excludes the exact source filename from its own basename-sidecar hold", async () => {
  io.names = ["song.lrc"];
  await expect(
    assertMusicRenameDirectory(path.join(directory, "song.lrc"))
  ).resolves.toBeUndefined();
});

it.each(["cue", "M3U", "m3u8", "PLS", "xspf"])(
  "retains the directory-wide %s hold regardless of source basename",
  async (extension) => {
    writeFileSync(path.join(directory, `unrelated.${extension}`), "Disposable playlist");
    const review = createMusicRenameDirectoryReview();
    await expect(review.assert(source)).rejects.toMatchObject({ statusCode: 409 });
    await expect(review.assert(path.join(directory, "other.flac"))).rejects.toMatchObject({
      statusCode: 409,
    });
    await review.verify();
    expect(io.calls).toHaveLength(2);
  }
);

it.each([2000, 2001])(
  "enforces the unchanged complete-directory boundary at %s entries",
  async (count) => {
    io.names = Array.from({ length: count }, (_, index) => `unrelated-${index}.txt`);
    const review = createMusicRenameDirectoryReview();
    if (count === 2000) {
      await review.assert(source);
      await review.verify();
      expect(io.calls).toHaveLength(2);
      expect(io.yielded).toBe(4000);
      expect(io.closed).toBe(2);
    } else {
      for (let index = 0; index < 250; index++)
        await expect(review.assert(source)).rejects.toMatchObject({ statusCode: 409 });
      await review.verify();
      expect(io.calls).toHaveLength(1);
      expect(io.yielded).toBe(2001);
      expect(io.closed).toBe(1);
    }
  }
);

it("retains a rejected first scan for all 250 sources without retrying it", async () => {
  io.failAt = 1;
  const review = createMusicRenameDirectoryReview();
  for (let index = 0; index < 250; index++)
    await expect(review.assert(source)).rejects.toThrow("Disposable directory read failure");
  await review.verify();
  expect(io.calls).toHaveLength(1);
});

it.each(["read-failure", "growth"])("refuses final directory %s", async (change) => {
  const review = createMusicRenameDirectoryReview();
  await review.assert(source);
  if (change === "read-failure") io.failAt = 2;
  else io.names = Array.from({ length: 2001 }, (_, index) => `unrelated-${index}.txt`);
  await expect(review.verify()).rejects.toMatchObject({ statusCode: 409 });
  expect(io.calls).toHaveLength(2);
});

it("compares complete exact names even when entry counts and normalized names agree", async () => {
  io.names = ["song.flac", "Caf\u00e9.txt"];
  const review = createMusicRenameDirectoryReview();
  await review.assert(source);
  io.names = ["song.flac", "Cafe\u0301.txt"];
  await expect(review.verify()).rejects.toMatchObject({ statusCode: 409 });
});

it("accepts enumeration-order changes without changing the complete name set", async () => {
  io.names = ["song.flac", "unrelated.txt"];
  const review = createMusicRenameDirectoryReview();
  await review.assert(source);
  io.names = ["unrelated.txt", "song.flac"];
  await review.verify();
  expect(io.calls).toHaveLength(2);
});

function mutateAndRestoreNames() {
  const before = statSync(directory, { bigint: true });
  const temporary = path.join(directory, "transient.txt");
  for (let attempt = 0; attempt < 100; attempt++) {
    writeFileSync(temporary, "Transient directory mutation");
    rmSync(temporary);
    const after = statSync(directory, { bigint: true });
    if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return;
  }
  throw new Error("The real directory mutation did not advance its timestamps");
}

it.each(["first-scan", "final-scan", "between-scans"] as const)(
  "refuses a real %s mutation even when names and directory identity are restored",
  async (phase) => {
    io.names = ["song.flac"];
    const review = createMusicRenameDirectoryReview();
    if (phase === "first-scan") io.afterEntries = mutateAndRestoreNames;
    if (phase === "first-scan") {
      await expect(review.assert(source)).rejects.toMatchObject({ statusCode: 409 });
      await review.verify();
      expect(io.calls).toHaveLength(1);
    } else {
      await review.assert(source);
      if (phase === "final-scan") io.afterEntries = mutateAndRestoreNames;
      else mutateAndRestoreNames();
      await expect(review.verify()).rejects.toMatchObject({ statusCode: 409 });
      expect(io.calls).toHaveLength(2);
    }
  }
);

it("takes two complete scans for each distinct source directory", async () => {
  const child = path.join(directory, "child");
  mkdirSync(child);
  writeFileSync(path.join(child, "second.flac"), "Second source");
  const review = createMusicRenameDirectoryReview();
  await review.assert(source);
  await review.assert(path.join(child, "second.flac"));
  await review.verify();
  expect(io.calls).toEqual([directory, child, directory, child]);
});

it("keeps both direct guards and independent requests fresh", async () => {
  await assertMusicRenameDirectory(source);
  const first = createMusicRenameDirectoryReview();
  await first.assert(source);
  await first.verify();
  writeFileSync(path.join(directory, "album.cue"), "New cue sheet");
  await expect(assertMusicRenameDirectory(source)).rejects.toMatchObject({ statusCode: 409 });
  await expect(createMusicRenameDirectoryReview().assert(source)).rejects.toMatchObject({
    statusCode: 409,
  });
  expect(io.calls).toHaveLength(5);
});

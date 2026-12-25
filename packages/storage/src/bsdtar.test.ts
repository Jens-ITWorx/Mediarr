import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RAR_FIXTURES, SHOW_BYTES } from "./rar-fixtures.js";
import { readRarFacts } from "./rar-headers.js";
import { testWriteAuthorizer } from "./testing.js";
import {
  parseBsdtarListing,
  prepareImportOutput,
  rarVolumes,
  SystemArchiveTool,
  SystemBsdtarTool,
  type ExternalArchiveTool,
} from "./unpack.js";

// Windows ships bsdtar as tar.exe; a Linux machine without libarchive-tools skips the real runs.
const command =
  process.platform === "win32"
    ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "bsdtar";
const installed = spawnSync(command, ["--version"], { encoding: "utf8" }).stdout?.startsWith("bsdtar") ?? false;
const tool = new SystemBsdtarTool(command);

let root: string;
beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "mediarr-bsdtar-"));
});
afterEach(async () => fsp.rm(root, { recursive: true, force: true }));

async function place(...names: (keyof typeof RAR_FIXTURES)[]): Promise<string> {
  for (const name of names)
    await fsp.writeFile(path.join(root, name), Buffer.from(RAR_FIXTURES[name], "base64"));
  return path.join(root, names[0]!);
}
const absent: ExternalArchiveTool = {
  available: async () => false,
  inspect: async () => [],
  extract: async () => undefined,
};
const unpack = async (first: string) =>
  prepareImportOutput(first, {
    stagingRoot: path.join(root, "staging"),
    authorizeWrite: testWriteAuthorizer(),
    minFreeBytes: 0,
    externalTool: new SystemArchiveTool(tool, absent, false),
  });

describe("RAR volumes", () => {
  it("orders both naming styles and keeps other files out", async () => {
    for (const name of ["a.part10.rar", "a.part9.rar", "b.part1.rar", "a.nfo"])
      await fsp.writeFile(path.join(root, name), "");
    for (let part = 1; part < 9; part++) await fsp.writeFile(path.join(root, `a.part${part}.rar`), "");
    const names = async (first: string) =>
      (await rarVolumes(path.join(root, first))).map((file) => path.basename(file));
    expect(await names("a.part1.rar")).toEqual(
      Array.from({ length: 10 }, (_, index) => `a.part${index + 1}.rar`)
    );
    expect(await names("b.part1.rar")).toEqual(["b.part1.rar"]);
    for (const name of ["old.r01", "old.r00", "old.rar", "older.r00"])
      await fsp.writeFile(path.join(root, name), "");
    expect(await names("old.rar")).toEqual(["old.rar", "old.r00", "old.r01"]);
    expect(await names("comic.cbr")).toEqual(["comic.cbr"]);
  });

  it("names the part that is missing in the middle", async () => {
    const first = await place("show5.part1.rar", "show5.part3.rar");
    await expect(rarVolumes(first)).rejects.toMatchObject({
      code: "EXTRACTION_FAILED",
      message: expect.stringContaining("show5.part3.rar"),
    });
  });

  it.each([4, 5] as const)("reads what the headers of RAR %i say", async (version) => {
    const comic = await place(`comic${version}.rar`);
    const plain = await readRarFacts([comic]);
    expect(plain).toMatchObject({ solid: false, encrypted: false, incomplete: false, truncated: false });
    expect(plain.files.map((file) => file.size).sort((a, b) => a - b)).toEqual([12, 12, 44]);
    expect(plain.files.map((file) => file.crc)).toContain(
      crc32(Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.from("page-one")]))
    );
    expect((await readRarFacts([await place(`solid${version}.rar`)])).solid).toBe(true);
    const parts = [1, 2, 3].map((part) => `show${version}.part${part}.rar` as keyof typeof RAR_FIXTURES);
    await place(...parts);
    const set = parts.map((name) => path.join(root, name));
    expect(await readRarFacts(set)).toMatchObject({
      incomplete: false,
      files: [{ size: SHOW_BYTES.length, crc: crc32(SHOW_BYTES) }],
    });
    expect(await readRarFacts(set.slice(0, 2))).toMatchObject({ incomplete: true, files: [] });
    await fsp.truncate(comic, 100);
    expect((await readRarFacts([comic])).truncated).toBe(true);
  });

  it("recognises a solid set that is only marked on its files", async () => {
    const archive = await place("solid4.rar");
    const bytes = await fsp.readFile(archive);
    bytes[10]! &= ~0x08; // clear the flag in the archive header; the file headers keep theirs
    await fsp.writeFile(archive, bytes);
    expect((await readRarFacts([archive])).solid).toBe(true);
  });

  it("recognises passwords on files and on the whole archive", async () => {
    for (const name of ["locked4.rar", "locked5.rar", "hidden4.rar", "hidden5.rar"] as const)
      expect((await readRarFacts([await place(name)])).encrypted, name).toBe(true);
  });
});

it("reads the listing, including escaped and spaced names", () => {
  expect(
    parseBsdtarListing(
      [
        "drwxr-xr-x  0 0      0           0 Dec 14 20:26 Sub",
        "-rw-r--r--  0 0      0       25000 Jan  1  1970 Sub/a [x]  b.txt",
        "-rw-r--r--  0 0      0           7 Dec 14 20:26 caf\\303\\251\\\\x.txt",
        "lrwxr-xr-x  0 0      0           0 Dec 14 20:26 link -> /etc/passwd",
        "",
      ].join("\n")
    )
  ).toEqual([
    { path: "Sub", uncompressedSize: 0, compressedSize: null, kind: "directory" },
    { path: "Sub/a [x]  b.txt", uncompressedSize: 25000, compressedSize: null, kind: "file" },
    { path: "café\\x.txt", uncompressedSize: 7, compressedSize: null, kind: "file" },
    { path: "link -> /etc/passwd", uncompressedSize: 0, compressedSize: null, kind: "symlink" },
  ]);
  expect(() => parseBsdtarListing("what is this")).toThrow(/unreadable/);
});

describe.skipIf(!installed)("real bsdtar", () => {
  // The Windows build does not read a RAR set from stdin; the Linux one in the image does.
  it.skipIf(process.platform === "win32").each([
    ["show4.part1.rar", "show4.part2.rar", "show4.part3.rar"],
    ["show5.part1.rar", "show5.part2.rar", "show5.part3.rar"],
    ["old4.rar", "old4.r00", "old4.r01"],
  ] as const)("joins the split set %s", async (...names) => {
    const prepared = await unpack(await place(...names));
    expect(prepared.archives).toHaveLength(1);
    expect(prepared.extractedFiles.map((file) => path.basename(file))).toEqual(["Show.mkv"]);
    expect((await fsp.readFile(prepared.extractedFiles[0]!)).equals(SHOW_BYTES)).toBe(true);
  });

  it.each([
    ["show4.part1.rar", "show4.part2.rar"],
    ["show5.part1.rar", "show5.part2.rar"],
    ["old4.rar", "old4.r00"],
  ] as const)("holds %s without its last part for review", async (...names) => {
    await expect(unpack(await place(...names))).rejects.toMatchObject({
      code: "EXTRACTION_FAILED",
      message: expect.stringMatching(/split archive is missing/),
    });
  });

  it("refuses solid archives instead of losing files, unless a 7z is there", async () => {
    for (const name of ["solid4.rar", "solid5.rar"] as const) {
      const archive = await place(name);
      await expect(unpack(archive)).rejects.toMatchObject({ code: "EXTRACTOR_UNAVAILABLE" });
      const used: string[] = [];
      const sevenZip: ExternalArchiveTool = {
        available: async () => true,
        inspect: async (file) => (used.push(file), []),
        extract: async () => undefined,
      };
      await new SystemArchiveTool(tool, sevenZip, false).inspect(archive);
      expect(used).toEqual([archive]);
    }
  });

  it.each(["comic4.rar", "comic5.rar"] as const)("reads one page of %s without writing", async (name) => {
    const archive = await place(name);
    const pick = (end: string) => (paths: string[]) => paths.find((entry) => entry.endsWith(end));
    const page = await tool.readEntry(archive, pick("002.jpg"), 1024);
    expect(page?.subarray(4).toString()).toBe("page-two");
    expect((await tool.readEntry(archive, pick("ComicInfo.xml"), 1024))?.toString()).toContain("Saga");
    expect(await tool.readEntry(archive, pick("002.jpg"), 4)).toBeNull();
    expect(await tool.readEntry(archive, pick("nope"), 1024)).toBeNull();
    expect(await fsp.readdir(root)).toEqual([name]);
  });

  it.each([
    ["comic4.rar", "page-one"],
    ["comic5.rar", "page-one"],
  ] as const)("fails on a damaged file that bsdtar itself accepts in %s", async (name, content) => {
    const archive = await place(name);
    const bytes = await fsp.readFile(archive);
    const at = bytes.indexOf(content);
    expect(at).toBeGreaterThan(0);
    bytes[at + 5]! ^= 0xff;
    await fsp.writeFile(archive, bytes);
    await expect(unpack(archive)).rejects.toMatchObject({
      code: "EXTRACTION_FAILED",
      message: expect.stringContaining("checksum"),
    });
  });

  it.skipIf(process.platform === "win32")("does not call an archive damaged when bsdtar lacks support for it", async () => {
    const archive = path.join(root, "x.7z");
    await fsp.writeFile(archive, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4]));
    const fake = path.join(root, "fake");
    await fsp.writeFile(fake, "#!/bin/sh\necho 'RAR solid archive support unavailable.' >&2\nexit 1\n", { mode: 0o755 });
    await expect(new SystemBsdtarTool(fake).inspect(archive)).rejects.toMatchObject({
      code: "EXTRACTOR_UNAVAILABLE",
    });
  });

  it("says so when an archive needs a password or ends too early", async () => {
    await expect(unpack(await place("locked5.rar"))).rejects.toThrow(/password/);
    const cut = await place("comic4.rar");
    await fsp.truncate(cut, 140);
    await expect(unpack(cut)).rejects.toThrow(/too early/);
  });
});

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testWriteAuthorizer } from "./testing.js";
import {
  cleanupPreparedImport,
  detectGeneralArchiveFormat,
  isPrimaryArchiveVolume,
  planZipArchive,
  parseSevenZipListing,
  prepareImportOutput,
  readZipArchiveEntryBounded,
  verifyZipArchiveEntries,
  type ExternalArchiveTool,
} from "./unpack.js";

describe("general unpack engine", () => {
  let root: string;
  let downloads: string;
  let staging: string;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "mediarr-unpack-test-"));
    downloads = path.join(root, "downloads");
    staging = path.join(root, "staging");
    await fsp.mkdir(downloads, { recursive: true });
  });
  afterEach(async () => fsp.rm(root, { recursive: true, force: true }));

  it("plans ZIP metadata and streams selected entries through CRC verification", async () => {
    const archive = path.join(downloads, "comic.cbz");
    const zip = new AdmZip();
    zip.addFile("page001.jpg", Buffer.from("page"));
    zip.addFile("ComicInfo.xml", Buffer.from("<ComicInfo/>"));
    zip.writeZip(archive);

    const plan = await planZipArchive(archive);
    await expect(verifyZipArchiveEntries(archive, plan, (name) => name.endsWith(".jpg"))).resolves.toBeUndefined();
    await expect(readZipArchiveEntryBounded(archive, plan, (name) => name === "ComicInfo.xml", 4)).rejects.toMatchObject({
      code: "ARCHIVE_BUDGET_EXCEEDED",
    });
    await expect(readZipArchiveEntryBounded(archive, plan, (name) => name === "ComicInfo.xml", 1024)).resolves.toEqual(Buffer.from("<ComicInfo/>"));
  });

  it("streams ZIP contents into isolated staging and preserves the downloaded archive", async () => {
    const archive = path.join(downloads, "Movie.Release.zip");
    const zip = new AdmZip();
    zip.addFile("Movie.Release/Movie.Release.mkv", Buffer.from("media-truth"));
    zip.addFile("Movie.Release/Movie.Release.en.srt", Buffer.from("subtitle"));
    zip.writeZip(archive);
    const before = await fsp.readFile(archive);
    const phases: string[] = [];

    const prepared = await prepareImportOutput(downloads, {
      stagingRoot: staging,
      authorizeWrite: testWriteAuthorizer(),
      minFreeBytes: 0,
      onProgress: (progress) => {
        phases.push(progress.phase);
      },
    });

    expect(prepared.staged).toBe(true);
    expect(prepared.archives).toEqual([{ path: archive, format: "zip", depth: 0 }]);
    expect(await fsp.readFile(archive)).toEqual(before);
    expect(
      await fsp.readFile(
        path.join(prepared.outputPath, "archive-000", "Movie.Release", "Movie.Release.mkv"),
        "utf8"
      )
    ).toBe("media-truth");
    expect(phases).toContain("EXTRACTING");
    expect(phases.at(-1)).toBe("COMPLETED");

    await cleanupPreparedImport(prepared, testWriteAuthorizer());
    await expect(fsp.stat(prepared.outputPath)).rejects.toThrow();
    expect(await fsp.readFile(archive)).toEqual(before);
  });

  it("does not create staging or a durable reservation when filesystem effects are denied", async () => {
    const archive = path.join(downloads, "denied.zip");
    const zip = new AdmZip();
    zip.addFile("movie.mkv", Buffer.from("movie"));
    zip.writeZip(archive);
    let reservationCreated = false;
    await expect(
      prepareImportOutput(archive, {
        stagingRoot: staging,
        authorizeWrite: async () => null,
        reservation: async () => {
          reservationCreated = true;
          throw new Error("must not run");
        },
      })
    ).rejects.toMatchObject({ code: "EXTRACTION_FAILED" });
    expect(reservationCreated).toBe(false);
    await expect(fsp.stat(staging)).rejects.toThrow();
  });

  it("refuses cleanup when an alleged stage is outside its ownership root", async () => {
    const outside = path.join(root, "outside");
    await fsp.mkdir(outside);
    await expect(
      cleanupPreparedImport(
        {
          sourcePath: "source",
          outputPath: outside,
          staged: true,
          archives: [],
          extractedFiles: [],
          totalUncompressedBytes: 0,
          cleanupRoot: outside,
          stagingRoot: staging,
        },
        testWriteAuthorizer()
      )
    ).rejects.toMatchObject({ code: "OUTPUT_VERIFICATION_FAILED" });
    await expect(fsp.stat(outside)).resolves.toBeDefined();
  });

  it("recursively extracts nested ZIPs and enforces the recursion ceiling", async () => {
    const inner = new AdmZip();
    inner.addFile("episode.mkv", Buffer.from("episode"));
    const outer = new AdmZip();
    outer.addFile("payload/inner.zip", inner.toBuffer());
    const archive = path.join(downloads, "pack.zip");
    outer.writeZip(archive);

    const prepared = await prepareImportOutput(archive, {
      stagingRoot: staging,
      authorizeWrite: testWriteAuthorizer(),
      minFreeBytes: 0,
      budget: { maxRecursionDepth: 1 },
    });
    expect(prepared.archives.map((item) => item.depth)).toEqual([0, 1]);
    expect(
      await fsp.readFile(path.join(prepared.outputPath, "archive-001", "episode.mkv"), "utf8")
    ).toBe("episode");

    await cleanupPreparedImport(prepared, testWriteAuthorizer());
    await expect(
      prepareImportOutput(archive, {
        stagingRoot: staging,
        authorizeWrite: testWriteAuthorizer(),
        minFreeBytes: 0,
        budget: { maxRecursionDepth: 0 },
      })
    ).rejects.toMatchObject({ code: "ARCHIVE_BUDGET_EXCEEDED" });
    expect(
      (await fsp.readdir(staging)).filter((name) => name.startsWith("mediarr-unpack-"))
    ).toEqual([]);
  });

  it("bounds the archive count even when archives themselves are empty", async () => {
    for (const name of ["a.zip", "b.zip"]) new AdmZip().writeZip(path.join(downloads, name));
    await expect(
      prepareImportOutput(downloads, {
        stagingRoot: staging,
        authorizeWrite: testWriteAuthorizer(),
        minFreeBytes: 0,
        budget: { maxArchives: 1 },
      })
    ).rejects.toMatchObject({ code: "ARCHIVE_BUDGET_EXCEEDED" });
  });

  it("uses one format-neutral safety plan for a RAR/7z-compatible external backend", async () => {
    const archive = path.join(downloads, "show.part01.rar");
    await fsp.writeFile(archive, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]));
    const tool: ExternalArchiveTool = {
      available: async () => true,
      inspect: async () => [
        { path: "Show/E01.mkv", uncompressedSize: 7, compressedSize: 5, kind: "file" },
      ],
      extract: async (_source, destination) => {
        await fsp.mkdir(path.join(destination, "Show"), { recursive: true });
        await fsp.writeFile(path.join(destination, "Show", "E01.mkv"), "episode");
      },
    };
    const prepared = await prepareImportOutput(downloads, {
      stagingRoot: staging,
      authorizeWrite: testWriteAuthorizer(),
      externalTool: tool,
      minFreeBytes: 0,
    });
    expect(prepared.archives[0]?.format).toBe("rar");
    expect(
      await fsp.readFile(path.join(prepared.outputPath, "archive-000", "Show", "E01.mkv"), "utf8")
    ).toBe("episode");
  });

  it("fails closed when an external extractor creates undeclared output", async () => {
    const archive = path.join(downloads, "bad.7z");
    await fsp.writeFile(archive, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 0]));
    const tool: ExternalArchiveTool = {
      available: async () => true,
      inspect: async () => [{ path: "expected.mkv", uncompressedSize: 1, compressedSize: 1 }],
      extract: async (_source, destination) => {
        await fsp.writeFile(path.join(destination, "unexpected.mkv"), "x");
      },
    };
    await expect(
      prepareImportOutput(archive, {
        stagingRoot: staging,
        authorizeWrite: testWriteAuthorizer(),
        externalTool: tool,
        minFreeBytes: 0,
      })
    ).rejects.toMatchObject({ code: "OUTPUT_VERIFICATION_FAILED" });
  });

  it("fences an archive replaced between inspection and extraction", async () => {
    const archive = path.join(downloads, "replace.part01.rar");
    const magic = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
    await fsp.writeFile(archive, magic);
    let extracted = false;
    const tool: ExternalArchiveTool = {
      available: async () => true,
      inspect: async () => {
        await fsp.writeFile(archive, Buffer.concat([magic, Buffer.from("replacement")]));
        return [{ path: "movie.mkv", uncompressedSize: 1, compressedSize: 1 }];
      },
      extract: async () => {
        extracted = true;
      },
    };
    await expect(
      prepareImportOutput(archive, {
        stagingRoot: staging,
        authorizeWrite: testWriteAuthorizer(),
        externalTool: tool,
        minFreeBytes: 0,
      })
    ).rejects.toMatchObject({ code: "OUTPUT_VERIFICATION_FAILED" });
    expect(extracted).toBe(false);
  });
});

describe("archive format and multipart helpers", () => {
  it.each([
    ["release.rar", true],
    ["release.part01.rar", true],
    ["release.part1.rar", true],
    ["release.part02.rar", false],
    ["release.r00", false],
    ["release.001", true],
    ["release.002", false],
    ["release.z01", false],
  ])("classifies %s primary=%s", (name, primary) => {
    expect(isPrimaryArchiveVolume(name)).toBe(primary);
  });

  it("detects magic bytes rather than trusting an extension", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mediarr-magic-test-"));
    try {
      const disguised = path.join(root, "movie.txt");
      await fsp.writeFile(disguised, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]));
      expect(await detectGeneralArchiveFormat(disguised)).toBe("7z");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("parses 7z technical listings without accepting link metadata", () => {
    const entries = parseSevenZipListing(
      `Path = Movie/file.mkv\nSize = 12\nPacked Size = 6\nAttributes = A\n\nPath = link\nSize = 0\nPacked Size = 0\nSymbolic Link = ../../escape\n`
    );
    expect(entries).toEqual([
      { path: "Movie/file.mkv", uncompressedSize: 12, compressedSize: 6, kind: "file" },
      { path: "link", uncompressedSize: 0, compressedSize: 0, kind: "symlink" },
    ]);
  });
});

import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import {
  convertCbrToCbz,
  detectArchiveFormat,
  finalizeArchive,
  fileHash,
  planCbrToCbz,
  readComicInfo,
  stageComicInfoUpdate,
  validateArchive,
  type RarExtractor,
} from "./archive.js";
import { testWriteAuthorizer } from "@mediarr/storage/testing";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-cbxtest-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Builds a real .cbz with N images + optional ComicInfo.xml. */
function makeCbz(name: string, pages: number, comicInfo?: string): string {
  const zip = new AdmZip();
  for (let i = 1; i <= pages; i++)
    zip.addFile(`page${String(i).padStart(3, "0")}.jpg`, Buffer.from(`img-${i}`));
  if (comicInfo) zip.addFile("ComicInfo.xml", Buffer.from(comicInfo, "utf8"));
  const p = path.join(tmp, name);
  zip.writeZip(p);
  return p;
}

/** A fake RAR extractor: "extracts" a predefined page set + ComicInfo into destDir. */
class FakeRar implements RarExtractor {
  constructor(
    private readonly present = true,
    private readonly pages = 3,
    private readonly withComicInfo = true
  ) {}
  available(): Promise<boolean> {
    return Promise.resolve(this.present);
  }
  inspect(): Promise<
    Array<{ path: string; uncompressedSize: number; compressedSize: number; kind: "file" }>
  > {
    const entries = Array.from({ length: this.pages }, (_, index) => ({
      path: `p${String(index + 1).padStart(3, "0")}.jpg`,
      uncompressedSize: Buffer.byteLength(`rar-img-${index + 1}`),
      compressedSize: Buffer.byteLength(`rar-img-${index + 1}`),
      kind: "file" as const,
    }));
    if (this.withComicInfo) {
      const metadata = "<ComicInfo><Series>From RAR</Series><Number>1</Number></ComicInfo>";
      entries.push({
        path: "ComicInfo.xml",
        uncompressedSize: Buffer.byteLength(metadata),
        compressedSize: Buffer.byteLength(metadata),
        kind: "file",
      });
    }
    return Promise.resolve(entries);
  }
  async extract(
    _archivePath: string,
    destDir: string,
    _signal?: AbortSignal,
    _maxOutputBytes?: number
  ): Promise<void> {
    await mkdir(destDir, { recursive: true });
    for (let i = 1; i <= this.pages; i++) {
      const f = path.join(destDir, `p${String(i).padStart(3, "0")}.jpg`);
      await writeFile(f, Buffer.from(`rar-img-${i}`));
    }
    if (this.withComicInfo) {
      const ci = path.join(destDir, "ComicInfo.xml");
      await writeFile(ci, "<ComicInfo><Series>From RAR</Series><Number>1</Number></ComicInfo>");
    }
  }
}

describe("format detection + integrity", () => {
  it("detects cbz by zip magic and cbr by rar magic (not extension)", () => {
    const cbz = makeCbz("a.cbz", 2);
    expect(detectArchiveFormat(cbz)).toBe("cbz");
    const cbr = path.join(tmp, "b.cbr");
    writeFileSync(
      cbr,
      Buffer.concat([Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]), Buffer.alloc(16)])
    );
    expect(detectArchiveFormat(cbr)).toBe("cbr");
    // a .cbz that is actually a rar is detected as cbr (content wins)
    const mislabeled = path.join(tmp, "c.cbz");
    writeFileSync(mislabeled, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    expect(detectArchiveFormat(mislabeled)).toBe("cbr");
  });

  it("validates a good cbz and flags an image-less one", async () => {
    const good = await validateArchive(
      makeCbz("good.cbz", 5, "<ComicInfo><Number>1</Number></ComicInfo>")
    );
    expect(good.ok).toBe(true);
    expect(good.inspected).toBe(true);
    expect(good.imageCount).toBe(5);
    expect(good.hasComicInfo).toBe(true);

    const empty = new AdmZip();
    empty.addFile("readme.txt", Buffer.from("no images"));
    const p = path.join(tmp, "empty.cbz");
    empty.writeZip(p);
    const bad = await validateArchive(p);
    expect(bad.ok).toBe(false);
    expect(bad.inspected).toBe(true); // zero is an observed count for a readable empty archive
    expect(bad.issues.join()).toMatch(/no image pages/);
  });

  it("reads ComicInfo.xml from a cbz", async () => {
    const p = makeCbz(
      "ci.cbz",
      1,
      "<ComicInfo><Series>Batman</Series><Number>404</Number></ComicInfo>"
    );
    const info = await readComicInfo(p);
    expect(info?.series).toBe("Batman");
    expect(info?.number).toBe("404");
  });

  it("rejects a CBZ compression bomb before decompressing it", async () => {
    const zip = new AdmZip();
    zip.addFile("page001.jpg", Buffer.alloc(2 * 1024 * 1024));
    const archive = path.join(tmp, "bomb.cbz");
    zip.writeZip(archive);

    const result = await validateArchive(archive);
    expect(result.ok).toBe(false);
    expect(result.issues.join()).toMatch(/BUDGET_COMPRESSION_RATIO/);
  });

  it("rejects oversized ComicInfo.xml before buffering it", async () => {
    const zip = new AdmZip();
    zip.addFile("page001.jpg", Buffer.from("image"));
    zip.addFile("ComicInfo.xml", randomBytes(2 * 1024 * 1024 + 1));
    const archive = path.join(tmp, "metadata.cbz");
    zip.writeZip(archive);
    await expect(readComicInfo(archive)).rejects.toThrow(/bounded read limit/);
  });
});

describe("CBR support degrades gracefully without an external tool", () => {
  it("validateArchive(cbr) reports the missing tool rather than crashing", async () => {
    const cbr = path.join(tmp, "x.cbr");
    writeFileSync(cbr, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    const res = await validateArchive(cbr, new FakeRar(false));
    expect(res.ok).toBe(false);
    expect(res.issues.join()).toMatch(/external unrar/);
  });

  it("convertCbrToCbz returns a clear reason when no tool is available", async () => {
    const cbr = path.join(tmp, "y.cbr");
    writeFileSync(cbr, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    const res = await convertCbrToCbz(cbr, { rar: new FakeRar(false) });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/not available/);
  });

  it("rejects an unsafe CBR listing without starting extraction", async () => {
    const cbr = path.join(tmp, "unsafe.cbr");
    writeFileSync(cbr, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    let extracted = false;
    const rar: RarExtractor = {
      available: async () => true,
      inspect: async () => [
        { path: "../outside.jpg", uncompressedSize: 8, compressedSize: 8, kind: "file" },
      ],
      extract: async () => {
        extracted = true;
      },
    };

    const result = await validateArchive(cbr, rar);
    expect(result.ok).toBe(false);
    expect(result.issues.join()).toMatch(/PATH_TRAVERSAL/);
    expect(extracted).toBe(false);
  });

  it("uses one private source snapshot and rejects undeclared extractor directories", async () => {
    const cbr = path.join(tmp, "manifest.cbr");
    writeFileSync(cbr, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    let inspectedPath = "";
    const rar: RarExtractor = {
      available: async () => true,
      inspect: async (archivePath) => {
        inspectedPath = archivePath;
        return [{ path: "page.jpg", uncompressedSize: 4, compressedSize: 4, kind: "file" }];
      },
      extract: async (archivePath, destination) => {
        expect(archivePath).toBe(inspectedPath);
        expect(archivePath).not.toBe(cbr);
        await mkdir(path.join(destination, "undeclared-empty-directory"), { recursive: true });
        await writeFile(path.join(destination, "page.jpg"), "page");
      },
    };

    const result = await validateArchive(cbr, rar);
    expect(result.ok).toBe(false);
    expect(result.issues.join()).toMatch(/undeclared directory/);
  });
});

describe("CBR -> CBZ conversion is dry-runnable, validated and non-destructive", () => {
  it("plans without touching anything", () => {
    const cbr = path.join(tmp, "z.cbr");
    writeFileSync(cbr, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    const plan = planCbrToCbz(cbr);
    expect(plan.willConvert).toBe(true);
    expect(plan.requiresExternalTool).toBe(true);
    expect(plan.targetPath.endsWith(".cbz")).toBe(true);
  });

  it("builds a validated staged cbz and leaves the original .cbr byte-identical", async () => {
    const cbr = path.join(tmp, "conv.cbr");
    writeFileSync(cbr, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    const before = await fileHash(cbr);
    const res = await convertCbrToCbz(cbr, { rar: new FakeRar(true, 4, true) });
    expect(res.ok).toBe(true);
    expect(res.imageCount).toBe(4);
    expect(res.hadComicInfo).toBe(true);
    expect(res.stagedPath && existsSync(res.stagedPath)).toBe(true);
    // original untouched
    expect(await fileHash(cbr)).toBe(before);
    // the staged cbz is a valid cbz with the pages + ComicInfo
    const check = await validateArchive(res.stagedPath!);
    expect(check.ok).toBe(true);
    expect(check.imageCount).toBe(4);
    expect(check.hasComicInfo).toBe(true);
  });
});

describe("ComicInfo write-back is non-destructive (new staged cbz)", () => {
  it("merges a patch, preserves images, and does not mutate the original", async () => {
    const original = makeCbz(
      "orig.cbz",
      3,
      "<ComicInfo><Series>Old</Series><Number>1</Number><Manga>Yes</Manga></ComicInfo>"
    );
    const before = await fileHash(original);
    const staged = await stageComicInfoUpdate(original, { publisher: "Image", series: "New" });
    expect(staged.ok).toBe(true);
    expect(await fileHash(original)).toBe(before); // original untouched
    const info = await readComicInfo(staged.stagedPath!);
    expect(info?.series).toBe("New"); // patched
    expect(info?.publisher).toBe("Image"); // added
    expect(info?.number).toBe("1"); // preserved
    expect(info?.extra?.Manga).toBe("Yes"); // unknown field preserved
    expect((await validateArchive(staged.stagedPath!)).imageCount).toBe(3);
  });

  it("rejects a serialized ComicInfo patch above the metadata budget", async () => {
    const original = makeCbz("large-patch.cbz", 1);
    const staged = await stageComicInfoUpdate(original, {
      summary: "x".repeat(2 * 1024 * 1024 + 1),
    });
    expect(staged.ok).toBe(false);
    expect(staged.reason).toMatch(/metadata byte budget/);
  });
});

describe("finalize places the staged archive through the File Operation Journal", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("places the converted cbz and recycles the original (reversible), never hard-deleting", async () => {
    const cbr = path.join(tmp, "final.cbr");
    writeFileSync(cbr, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    const conv = await convertCbrToCbz(cbr, { rar: new FakeRar(true, 2, false) });
    expect(conv.ok).toBe(true);

    const targetPath = path.join(tmp, "library", "Series", "Series 001.cbz");
    const recycleBin = testRecycler(new RecycleBin(ctx.handle.db, path.join(tmp, "recycle")));
    const result = await finalizeArchive(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      stagedPath: conv.stagedPath!,
      targetPath,
      originalPath: cbr,
      recycleBin,
      recycleReason: "converted to cbz",
    });
    expect(result.placed).toBe(true);
    expect(existsSync(targetPath)).toBe(true); // placed via the journal
    expect(existsSync(cbr)).toBe(false); // original moved to recycle
    expect(result.recycledOriginal).toBe(true);
    // recycle bin holds a restorable copy (soft delete, not gone)
    const recycled = await ctx.handle.db.selectFrom("recycle_items").selectAll().execute();
    expect(recycled.length).toBe(1);
  });
});

import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseComicInfo } from "@mediarr/comics";
import { readComicArchiveEntry } from "./services/local-artwork.js";
import { isComicInfoEntry, summarizeComicInfo } from "./routes/comicInfoCheck.js";

/** OM068: read-only ComicInfo.xml check of a comic archive. */
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-comicinfo-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const COMICINFO = `<?xml version="1.0"?><ComicInfo><Series>Saga</Series><Number>1</Number><Writer>Brian K. Vaughan</Writer><Year>2012</Year></ComicInfo>`;

describe("ComicInfo check", () => {
  it("finds ComicInfo.xml at the archive root or in one folder, never in __MACOSX", () => {
    expect(isComicInfoEntry("ComicInfo.xml")).toBe(true);
    expect(isComicInfoEntry("Saga 001/comicinfo.xml")).toBe(true);
    expect(isComicInfoEntry("__MACOSX/ComicInfo.xml")).toBe(false);
    expect(isComicInfoEntry("a/b/ComicInfo.xml")).toBe(false);
    expect(isComicInfoEntry("ComicInfo.xml.bak")).toBe(false);
  });

  it("reads the entry from a CBZ without changing the file", async () => {
    const file = path.join(dir, "Saga 001.cbz");
    const zip = new AdmZip();
    zip.addFile("001.png", Buffer.from("page"));
    zip.addFile("ComicInfo.xml", Buffer.from(COMICINFO));
    zip.writeZip(file);
    const before = await readFile(file);
    const bytes = await readComicArchiveEntry(file, isComicInfoEntry, 256 * 1024);
    expect(bytes?.toString("utf8")).toBe(COMICINFO);
    expect((await readFile(file)).equals(before)).toBe(true);
    const summary = summarizeComicInfo(parseComicInfo(bytes!.toString("utf8")));
    expect(summary.fields).toMatchObject({ series: "Saga", number: "1", writer: "Brian K. Vaughan", year: "2012" });
    expect(summary.missing).toEqual(expect.arrayContaining(["penciller", "publisher", "title"]));
  });

  it("reports no entry when the archive has no ComicInfo.xml or is not a ZIP", async () => {
    const bare = path.join(dir, "bare.cbz");
    const zip = new AdmZip();
    zip.addFile("001.png", Buffer.from("page"));
    zip.writeZip(bare);
    expect(await readComicArchiveEntry(bare, isComicInfoEntry, 1024)).toBeNull();
    const notZip = path.join(dir, "not.cbz");
    await (await import("node:fs/promises")).writeFile(notZip, "plain text");
    expect(await readComicArchiveEntry(notZip, isComicInfoEntry, 1024)).toBeNull();
  });
});

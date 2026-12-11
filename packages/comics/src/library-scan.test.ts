import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { ComicRepository } from "./repository.js";
import { importScannedComic, parseComicFilename, scanComicFile } from "./library-scan.js";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-scan-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function makeCbz(name: string, comicInfo?: string): string {
  const zip = new AdmZip();
  zip.addFile("001.jpg", Buffer.from("img"));
  zip.addFile("002.jpg", Buffer.from("img"));
  if (comicInfo) zip.addFile("ComicInfo.xml", Buffer.from(comicInfo, "utf8"));
  const p = path.join(tmp, name);
  zip.writeZip(p);
  return p;
}

describe("parseComicFilename", () => {
  it("does not invent an issue for an unnumbered title or a number inside the series name", () => {
    expect(parseComicFilename("Saga.cbz")).toBeNull();
    expect(parseComicFilename("Saga (2011).cbz")).toBeNull();
    expect(parseComicFilename("X-23.cbz")).toBeNull();
  });
  it("extracts series + issue + year from common filename shapes", () => {
    expect(parseComicFilename("Saga 012.cbz")).toEqual({ series: "Saga", issueIdentifier: "12", year: null });
    expect(parseComicFilename("Batman (2011) #7.cbz")).toEqual({ series: "Batman", issueIdentifier: "7", year: 2011 });
    expect(parseComicFilename("The Sandman 1.5.cbz")).toEqual({ series: "The Sandman", issueIdentifier: "1.5", year: null });
  });
});

describe("scanComicFile", () => {
  it("keeps incomplete embedded identity for review instead of inventing issue one", async () => {
    const p = makeCbz("Saga 001.cbz", "<ComicInfo><Series>Saga</Series></ComicInfo>");
    const scan = await scanComicFile(p);
    expect(scan).toMatchObject({ ok: true, series: "Saga", source: "comicinfo", issueIdentifier: null });
  });
  it("prefers embedded ComicInfo.xml for series/issue identity", async () => {
    const p = makeCbz("whatever.cbz", "<ComicInfo><Series>The Sandman</Series><Number>1.5</Number><Volume>1989</Volume><Publisher>DC</Publisher></ComicInfo>");
    const scan = await scanComicFile(p);
    expect(scan.ok).toBe(true);
    expect(scan.source).toBe("comicinfo");
    expect(scan.series).toBe("The Sandman");
    expect(scan.issueIdentifier).toBe("1.5");
    expect(scan.startYear).toBe(1989);
    expect(scan.publisher).toBe("DC");
  });

  it("falls back to the filename when no ComicInfo is present", async () => {
    const p = makeCbz("Invincible 025.cbz");
    const scan = await scanComicFile(p);
    expect(scan.source).toBe("filename");
    expect(scan.series).toBe("Invincible");
    expect(scan.issueIdentifier).toBe("25");
  });
});

describe("importScannedComic", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("refuses a competing file and preserves manual metadata on replay", async () => {
    const p = makeCbz("Saga 001.cbz", "<ComicInfo><Series>Saga</Series><Number>1</Number><Title>Embedded</Title></ComicInfo>");
    const scan = await scanComicFile(p);
    const fileId = await seedFileAsset(ctx.handle.db, p);
    const first = (await importScannedComic(ctx.handle.db, scan, fileId))!;
    const repo = new ComicRepository(ctx.handle.db);
    await repo.upsertIssue(first.seriesIdentityId, { issueIdentifier: "1", title: "Manual title" });
    const otherFileId = await seedFileAsset(ctx.handle.db, makeCbz("Saga 001 alternate.cbz"));
    expect(await importScannedComic(ctx.handle.db, scan, otherFileId)).toBeNull();
    expect(await repo.getIssue(first.issueIdentityId)).toMatchObject({ fileAssetId: fileId, title: "Manual title" });
    expect(await importScannedComic(ctx.handle.db, scan, fileId)).toMatchObject({ issueIdentityId: first.issueIdentityId, created: false });
    expect(await repo.getIssue(first.issueIdentityId)).toMatchObject({ fileAssetId: fileId, title: "Manual title" });
  });

  it("find-or-creates the series, upserts the issue, and links the file", async () => {
    const p = makeCbz("Saga 001.cbz", "<ComicInfo><Series>Saga</Series><Number>1</Number><Publisher>Image</Publisher></ComicInfo>");
    const scan = await scanComicFile(p);
    const fileId = await seedFileAsset(ctx.handle.db, p);

    const first = await importScannedComic(ctx.handle.db, scan, fileId);
    expect(first?.created).toBe(true);
    const repo = new ComicRepository(ctx.handle.db);
    const issues = await repo.listIssues(first!.seriesIdentityId);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.fileAssetId).toBe(fileId);
    expect(issues[0]?.wanted).toBe(false);

    // importing another issue of the SAME series reuses the series (no duplicate)
    const p2 = makeCbz("Saga 002.cbz", "<ComicInfo><Series>Saga</Series><Number>2</Number></ComicInfo>");
    const scan2 = await scanComicFile(p2);
    const fileId2 = await seedFileAsset(ctx.handle.db, p2);
    const second = await importScannedComic(ctx.handle.db, scan2, fileId2);
    expect(second?.created).toBe(false);
    expect(second?.seriesIdentityId).toBe(first?.seriesIdentityId);
  });
});

async function seedFileAsset(db: TestDbContext["handle"]["db"], filePath: string): Promise<string> {
  const id = randomUUID();
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id, path: filePath, size_bytes: 1024, mtime: now, media_info: null, discovered_at: now,
      verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: "d",
      inode: null, link_count: 1, quick_hash: "h", import_quality: null, post_processing_until: null,
    })
    .execute();
  return id;
}

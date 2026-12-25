import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { testWriteAuthorizer, testDomainImportAuthority } from "@mediarr/storage/testing";
import { GeneralUnpackError, SimulatedCrashError } from "@mediarr/storage";
import * as mounts from "../../storage/src/mount-boundary.js";
import * as fsops from "../../storage/src/fsops.js";
import { comicInfoPatch, importComicGrabFiles } from "./import.js";
import { parseComicInfo } from "./comicinfo.js";
import type { RarExtractor } from "./archive.js";
import { ComicRepository } from "./repository.js";

/** Master TODO 303 — ComicInfo tagging of the library copy on import; failures fail closed. */
let ctx: TestDbContext;
let tmp: string;
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  await ctx.handle.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-comicinfo-import-"));
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function cbz(dir: string, name: string, comicInfo?: string): string {
  mkdirSync(dir, { recursive: true });
  const zip = new AdmZip();
  zip.addFile("page001.jpg", Buffer.from("img-1"));
  zip.addFile("page002.jpg", Buffer.from("img-2"));
  if (comicInfo) zip.addFile("ComicInfo.xml", Buffer.from(comicInfo, "utf8"));
  const file = path.join(dir, name);
  zip.writeZip(file);
  return file;
}

async function seed() {
  const repo = new ComicRepository(ctx.handle.db);
  const seriesId = await repo.createSeries({
    title: "Saga",
    publisher: "Image",
    startYear: 2012,
    totalIssues: 54,
  });
  const issueId = await repo.upsertIssue(seriesId, {
    issueIdentifier: "7",
    title: "Chapter Seven",
    coverDate: "2012-12-01",
  });
  return { seriesId, issueId };
}

const options = (
  downloads: string,
  library: string,
  resourceRef: string,
  writeComicInfo: boolean
) => ({
  completionAuthority: testDomainImportAuthority(), authorizeWrite: testWriteAuthorizer(),
  outputPath: downloads,
  sourceRoot: downloads,
  resourceRef,
  libraryRoot: library,
  importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
  preserveSource: true,
  writeComicInfo,
  stageDir: tmp,
});

const RAR_HEADER = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 0x00]);
const rarTool = (over: Partial<RarExtractor> = {}): RarExtractor => ({
  available: async () => true,
  inspect: async () => [{ path: "page001.jpg", uncompressedSize: 5, compressedSize: 5, kind: "file" }],
  extract: async (_archive, destination) => writeFileSync(path.join(destination, "page001.jpg"), "img-1"),
  ...over,
});

it("imports a downloaded CBR with the RAR tool, and without one waits for review", async () => {
  const { issueId } = await seed();
  const downloads = path.join(tmp, "downloads"), library = path.join(tmp, "library");
  mkdirSync(downloads);
  writeFileSync(path.join(downloads, "Saga 7.cbr"), RAR_HEADER);
  const run = (rar?: RarExtractor) =>
    importComicGrabFiles(ctx.handle.db, {
      ...options(downloads, library, `comic-issue:${issueId}`, false),
      ...(rar ? { rar } : {}),
    });
  expect((await run()).status).toBe("review");
  expect((await run(rarTool({ available: async () => false }))).status).toBe("review");
  const unsupported = await run(rarTool({
    inspect: async () => { throw new GeneralUnpackError("solid compression", "EXTRACTOR_UNAVAILABLE"); },
  }));
  expect(unsupported).toMatchObject({ status: "review", reason: "solid compression" });
  const damaged = await run(rarTool({ extract: async () => { throw new Error("File CRC error"); } }));
  expect(damaged).toMatchObject({ status: "failed", reason: expect.stringContaining("File CRC error") });
  const imported = await run(rarTool());
  expect(imported.status, imported.reason ?? "").toBe("imported");
  expect(imported.importedFiles[0]).toMatch(/\.cbr$/);
  expect(await new ComicRepository(ctx.handle.db).getIssue(issueId)).toMatchObject({ detectedArchiveFormat: "cbr" });
});

it("recovers the original tagged library copy after domain-link failure without restaging or changing the seed archive", async () => {
  const { issueId } = await seed();
  const downloads = path.join(tmp, "downloads"), library = path.join(tmp, "library");
  const source = cbz(downloads, "issue.cbz"), before = sha(source);
  const opts = options(downloads, library, `comic-issue:${issueId}`, true);
  const original = ComicRepository.prototype.linkIssueFile;
  const fail = vi.spyOn(ComicRepository.prototype, "linkIssueFile").mockImplementationOnce(async function (this: ComicRepository, id, file, facts) {
    await original.call(this, id, file, facts); throw new Error("crash after comic link");
  });
  try {
    const first = await importComicGrabFiles(ctx.handle.db, opts);
    expect(first.status).toBe("review");
    const intent = await ctx.handle.db.selectFrom("domain_import_completions").select("plan_id").executeTakeFirstOrThrow();
    expect(first.reason).toContain(intent.plan_id);
    expect((await new ComicRepository(ctx.handle.db).getIssue(issueId))!.fileAssetId).toBeNull();
    expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
    const resumed = await importComicGrabFiles(ctx.handle.db, opts);
    expect(resumed.status).toBe("imported");
    expect(sha(source)).toBe(before);
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: intent.plan_id }]);
    expect(await ctx.handle.db.selectFrom("file_assets").select("path").execute()).toEqual([{ path: resumed.importedFiles[0] }]);
    const info = new AdmZip(resumed.importedFiles[0]!).readAsText("ComicInfo.xml");
    expect(parseComicInfo(info).title).toBe("Chapter Seven");
  } finally { fail.mockRestore(); }
});

it.runIf(process.platform === "linux")("resumes an original nonseed external cross-mount copy after placement without retiring client-owned bytes", async () => {
  const { issueId } = await seed();
  const downloads = path.join(tmp, "downloads"), library = path.join(tmp, "library");
  const source = cbz(downloads, "issue.cbz"), before = sha(source);
  const opts = { ...options(downloads, library, `comic-issue:${issueId}`, false),
    preserveSource: false, importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true } };
  const mount = vi.spyOn(mounts, "observeMountContext").mockImplementation(async (file, kind, expected) => {
    const current = await fsops.lstatSourceIdentity(file);
    if (expected && (expected.deviceId !== current.deviceId || expected.inode !== current.inode)) return null;
    return { deviceId: current.deviceId, inode: current.inode,
      key: kind === "file" ? "client-download-mount" : "library-mount" };
  });
  const placePartial = fsops.placePartial;
  const crash = vi.spyOn(fsops, "placePartial").mockImplementationOnce(async target => {
    await placePartial(target);
    throw new SimulatedCrashError(3); // Actual placed bytes; leave the original step unmarked.
  });
  try {
    await expect(importComicGrabFiles(ctx.handle.db, opts)).rejects.toThrow();
    const context = await ctx.handle.db.selectFrom("domain_import_completions").select(["plan_id", "payload"]).executeTakeFirstOrThrow();
    const plan = await ctx.handle.db.selectFrom("import_plans").select("plan").where("id", "=", context.plan_id).executeTakeFirstOrThrow();
    expect(JSON.parse(plan.plan)).toMatchObject({ preserveSource: false, files: [{ strategy: "copy", crossDevice: false }] });
    expect(JSON.parse(context.payload)).toMatchObject({ staging: null });
    const operations = await ctx.handle.db.selectFrom("file_operations").select(["kind", "state"]).where("plan_id", "=", context.plan_id).orderBy("step_index").execute();
    expect(operations.map(step => step.kind)).toEqual(["mkdir", "copy", "verify", "place", "verify"]);
    expect(operations[3]!.state).toBe("in_progress");
    expect(sha(source)).toBe(before);
    expect((await new ComicRepository(ctx.handle.db).getIssue(issueId))!.fileAssetId).toBeNull();
    const resumed = await importComicGrabFiles(ctx.handle.db, opts);
    expect(resumed.status).toBe("imported");
    expect(sha(resumed.importedFiles[0]!)).toBe(before);
    expect(sha(source)).toBe(before); // This is not owned staging; completion never cleans it.
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: context.plan_id }]);
    expect(await ctx.handle.db.selectFrom("file_assets").select("path").execute()).toEqual([{ path: resumed.importedFiles[0] }]);
    expect((await new ComicRepository(ctx.handle.db).getIssue(issueId))!.fileAssetId).toBeTruthy();
  } finally { crash.mockRestore(); mount.mockRestore(); }
});

describe("comicInfoPatch", () => {
  it("maps Mediarr's identity onto ComicInfo fields, only what is known", () => {
    expect(
      comicInfoPatch({
        series: { title: "Saga", publisher: "Image", start_year: 2012, total_issues: 54 },
        issue: { issueIdentifier: "7", title: null, coverDate: "2012-12-01" },
      })
    ).toEqual({
      series: "Saga",
      number: "7",
      publisher: "Image",
      count: 54,
      volume: 2012,
      year: 2012,
      month: 12,
    });
  });
});

describe("importComicGrabFiles with ComicInfo tagging", () => {
  it("ST023 enforces the selected CBZ profile on actual headers and still imports its native tagged CBZ", async () => {
    const { seriesId, issueId } = await seed(),
      id = randomUUID(),
      at = new Date().toISOString();
    await ctx.handle.db
      .insertInto("quality_profiles")
      .values({
        id,
        name: "Native CBZ",
        items: '["WEBDL-1080p"]',
        cutoff: "WEBDL-1080p",
        comic_policy: JSON.stringify({ version: 1, allowedFormats: ["cbz"] }),
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: at,
        updated_at: at,
      })
      .execute();
    await ctx.handle.db
      .updateTable("comic_series")
      .set({ quality_profile_id: id })
      .where("identity_id", "=", seriesId)
      .execute();
    const downloads = path.join(tmp, "download"),
      library = path.join(tmp, "library");
    mkdirSync(downloads);
    const rar = path.join(downloads, "Saga 7.cbr");
    writeFileSync(rar, Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 0x00]));
    expect(
      (
        await importComicGrabFiles(
          ctx.handle.db,
          options(downloads, library, `comic-issue:${issueId}`, true)
        )
      ).status
    ).toBe("review");
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    rmSync(rar);
    const file = cbz(
        downloads,
        "Saga 7.cbz",
        "<ComicInfo><Series>Saga</Series><Number>7</Number></ComicInfo>"
      ),
      original = sha(file);
    const result = await importComicGrabFiles(
      ctx.handle.db,
      options(downloads, library, `comic-issue:${issueId}`, true)
    );
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.importedFiles).toHaveLength(1);
    expect(sha(file)).toBe(original);
    const late=path.join(tmp,"late-source"),lateIssue=await new ComicRepository(ctx.handle.db).upsertIssue(seriesId,{issueIdentifier:"8"});
    const lateFile=cbz(late,"Saga 8.cbz","<ComicInfo><Series>Saga</Series><Number>8</Number></ComicInfo>"),lateHash=sha(lateFile);let changed=false;const authorize=testWriteAuthorizer();
    const held=await importComicGrabFiles(ctx.handle.db,{...options(late,library,`comic-issue:${lateIssue}`,false),authorizeWrite:async()=>{if(!changed){changed=true;await ctx.handle.db.updateTable("quality_profiles").set({comic_policy:JSON.stringify({version:1,allowedFormats:["cbr"]})}).where("id","=",id).execute();}return authorize();}});
    expect(held.status).toBe("review");expect(sha(lateFile)).toBe(lateHash);expect((await new ComicRepository(ctx.handle.db).getIssue(lateIssue))!.fileAssetId).toBeNull();
  });
  it("tags the library copy and leaves the seeding download byte-identical", async () => {
    const { issueId } = await seed();
    const downloads = path.join(tmp, "downloads");
    const source = cbz(
      downloads,
      "saga-007.cbz",
      "<ComicInfo><Writer>Brian K. Vaughan</Writer><PageCount>88</PageCount></ComicInfo>"
    );
    const before = sha(source);
    const result = await importComicGrabFiles(
      ctx.handle.db,
      options(downloads, path.join(tmp, "library"), `comic-issue:${issueId}`, true)
    );
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(sha(source)).toBe(before);
    const imported = result.importedFiles[0]!;
    const entry = new AdmZip(imported).getEntries().find((e) => e.entryName === "ComicInfo.xml")!;
    const info = parseComicInfo(entry.getData().toString("utf8"));
    expect(info).toMatchObject({
      series: "Saga",
      number: "7",
      title: "Chapter Seven",
      publisher: "Image",
      writer: "Brian K. Vaughan",
    });
    expect(
      new AdmZip(imported).getEntries().filter((e) => e.entryName.endsWith(".jpg"))
    ).toHaveLength(2);
    const issue = await new ComicRepository(ctx.handle.db).getIssue(issueId);
    expect(issue?.fileAssetId).toBeTruthy();
    expect(issue).toMatchObject({
      detectedArchiveFormat: "cbz",
      observedPageCount: 2,
      observedPageCountSource: "archive-image-entry-inspection",
      declaredPageCount: 88,
      declaredPageCountSource: "comicinfo-page-count",
    });
  });

  it("imports untouched when tagging is off", async () => {
    const { issueId } = await seed();
    const downloads = path.join(tmp, "downloads");
    const source = cbz(downloads, "saga-007.cbz");
    const result = await importComicGrabFiles(
      ctx.handle.db,
      options(downloads, path.join(tmp, "library"), `comic-issue:${issueId}`, false)
    );
    expect(result.status).toBe("imported");
    expect(sha(result.importedFiles[0]!)).toBe(sha(source));
    const issue = await new ComicRepository(ctx.handle.db).getIssue(issueId);
    expect(issue).toMatchObject({
      detectedArchiveFormat: "cbz",
      observedPageCount: 2,
      declaredPageCount: null,
    });
  });

  it("fails closed on a corrupt archive so the release can be blocklisted", async () => {
    const { issueId } = await seed();
    const downloads = path.join(tmp, "downloads");
    mkdirSync(downloads, { recursive: true });
    const broken = path.join(downloads, "saga-007.cbz");
    writeFileSync(
      broken,
      Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("not-a-zip")])
    );
    const result = await importComicGrabFiles(
      ctx.handle.db,
      options(downloads, path.join(tmp, "library"), `comic-issue:${issueId}`, true)
    );
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/validation|journal|archive/i);
    expect((await new ComicRepository(ctx.handle.db).getIssue(issueId))?.fileAssetId).toBeNull();
  });
});

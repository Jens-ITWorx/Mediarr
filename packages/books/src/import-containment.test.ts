import { createHash } from "node:crypto";
import {
  lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, rmdir, symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteDb, migrateToLatest, type DbHandle, type FileOperationsTable } from "@mediarr/database";
import { NamingEngine } from "@mediarr/naming";
import { ImportExecutor } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { BookImporter, type BookImportResult } from "./import.js";

const prefix = "mediarr-book-containment-";
let fixture: string, temporaryRoot: string, library: string, incoming: string, outside: string;
let source: string, original: Buffer, sourceIdentity: { device: string; inode: string; links: string };
let handle: DbHandle | undefined;

function checkedChild(candidate: string): string {
  const absolute = path.resolve(candidate);
  const relative = path.relative(fixture, absolute);
  if (!path.isAbsolute(candidate) || !relative || path.isAbsolute(relative) ||
      relative.split(path.sep).includes(".."))
    throw new Error("Containment fixture operation escaped its owned temporary directory");
  return absolute;
}

async function linkInsideFixture(link: string) {
  checkedChild(link);
  checkedChild(outside);
  expect(await realpath(outside)).toBe(outside);
  await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
  // Link creation failures are test failures, never an unsupported-platform skip.
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await realpath(link)).toBe(outside);
}

async function identity(file: string) {
  const stat = await lstat(file, { bigint: true });
  expect(stat.isFile()).toBe(true);
  return { device: String(stat.dev), inode: String(stat.ino), links: String(stat.nlink) };
}

async function outsideManifest() {
  const entries: { path: string; kind: string; bytes?: number; sha256?: string; target?: string }[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      const file = checkedChild(path.join(directory, name));
      const relative = path.relative(outside, file).split(path.sep).join("/");
      const stat = await lstat(file);
      if (stat.isSymbolicLink()) entries.push({ path: relative, kind: "link", target: await readlink(file) });
      else if (stat.isDirectory()) {
        entries.push({ path: relative, kind: "directory" });
        await walk(file);
      } else {
        expect(stat.isFile()).toBe(true);
        const bytes = await readFile(file);
        entries.push({ path: relative, kind: "file", bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex") });
      }
    }
  };
  await walk(outside);
  return entries;
}

async function bindings() {
  const db = handle!.db;
  return {
    identities: await db.selectFrom("media_identities").selectAll().execute(),
    aliases: await db.selectFrom("external_aliases").selectAll().execute(),
    titleAliases: await db.selectFrom("title_aliases").selectAll().execute(),
    assets: await db.selectFrom("file_assets").selectAll().execute(),
    physicalFiles: await db.selectFrom("physical_files").selectAll().execute(),
    formats: await db.selectFrom("edition_format_assets").selectAll().execute(),
    authors: await db.selectFrom("authors").selectAll().execute(),
    works: await db.selectFrom("works").selectAll().execute(),
    editions: await db.selectFrom("book_editions").selectAll().execute(),
  };
}

function importer() {
  return new BookImporter(handle!.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
    preserveSource: true,
    authorizeWrite: testWriteAuthorizer(),
    extractCover: false,
  });
}

function expectRefusal(result: BookImportResult) {
  expect.soft(["rejected", "failed"]).toContain(result.status);
  expect.soft(result.reason ?? "").toMatch(/contain|root|parent|escap|review/i);
  expect.soft(result.fileAssetId).toBeNull();
}

beforeEach(async () => {
  temporaryRoot = await realpath(tmpdir());
  fixture = await mkdtemp(path.join(temporaryRoot, prefix));
  expect(await realpath(fixture)).toBe(fixture);
  library = checkedChild(path.join(fixture, "library"));
  incoming = checkedChild(path.join(fixture, "incoming"));
  outside = checkedChild(path.join(fixture, "outside"));
  for (const directory of [library, incoming, outside]) await mkdir(directory);
  await writeFile(checkedChild(path.join(outside, "sentinel.txt")), "fixture-owned outside bytes\n");
  source = checkedChild(path.join(incoming, "Author - Title.epub"));
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile("META-INF/container.xml", Buffer.from(
    '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>' +
    '<rootfile full-path="content.opf" media-type="application/oebps-package+xml"/>' +
    '</rootfiles></container>'
  ));
  zip.addFile("content.opf", Buffer.from(
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    '<dc:title>Title</dc:title><dc:creator>Author</dc:creator><dc:language>en</dc:language>' +
    '</metadata></package>'
  ));
  await writeFile(source, zip.toBuffer());
  original = await readFile(source);
  sourceIdentity = await identity(source);
  handle = createSqliteDb(checkedChild(path.join(fixture, "test.db")));
  await migrateToLatest(handle.db);
});

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await handle?.destroy();
  } finally {
    handle = undefined;
    if (fixture) {
      if (!path.isAbsolute(fixture) || path.dirname(fixture) !== temporaryRoot ||
          !path.basename(fixture).startsWith(prefix) ||
          (await lstat(fixture)).isSymbolicLink() || await realpath(fixture) !== fixture)
        throw new Error("Unsafe disposable Book containment cleanup");
      await rm(fixture, { recursive: true, force: true });
    }
  }
});

it("refuses an existing author-folder link escape without a Workbench callback", async () => {
  const link = checkedChild(path.join(library, "Author"));
  await linkInsideFixture(link);
  const beforeOutside = await outsideManifest();
  const beforeBindings = await bindings();

  const result = await importer().import(source);

  expectRefusal(result);
  expect.soft(await outsideManifest()).toEqual(beforeOutside);
  expect.soft(await bindings()).toEqual(beforeBindings);
  expect.soft(await readFile(source)).toEqual(original);
  expect.soft(await identity(source)).toEqual(sourceIdentity);
  expect.soft(await realpath(link)).toBe(outside);
  expect.soft(await readlink(link)).toBeTruthy();
  expect.soft(await handle!.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
  expect.soft(await handle!.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
});

it("refuses root replacement immediately before actual execution and retains the COPY journal", async () => {
  const backup = checkedChild(path.join(fixture, "library-before-swap"));
  const beforeOutside = await outsideManifest();
  const beforeBindings = await bindings();
  const execute = ImportExecutor.prototype.execute;
  let planId: string | undefined;
  let materializedSteps: { id: string; plan_id: string; step_index: number; kind: string;
    source_path: string | null; target_path: string | null; expected: string }[] = [];
  const spy = vi.spyOn(ImportExecutor.prototype, "execute").mockImplementation(async function (
    this: ImportExecutor, id: string
  ) {
    expect(planId).toBeUndefined();
    planId = id;
    const row = await handle!.db.selectFrom("import_plans").selectAll()
      .where("id", "=", id).executeTakeFirstOrThrow();
    expect(row.status).toBe("planned");
    const plan = JSON.parse(row.plan);
    expect(plan.preserveSource).toBe(true);
    expect(plan.files).toEqual([expect.objectContaining({
      sourcePath: source, strategy: "copy", role: "media",
    })]);
    materializedSteps = await handle!.db.selectFrom("file_operations")
      .select(["id", "plan_id", "step_index", "kind", "source_path", "target_path", "expected"])
      .where("plan_id", "=", id).orderBy("step_index").execute();
    expect(materializedSteps.length).toBeGreaterThan(0);
    expect(materializedSteps.some((step) => step.kind === "copy")).toBe(true);
    checkedChild(library);
    checkedChild(backup);
    expect(await realpath(library)).toBe(library);
    expect((await lstat(library)).isDirectory()).toBe(true);
    await rename(library, backup);
    await linkInsideFixture(library);
    return execute.call(this, id);
  });

  const result = await importer().import(source);

  expect(spy).toHaveBeenCalledOnce();
  expectRefusal(result);
  expect.soft(await outsideManifest()).toEqual(beforeOutside);
  expect.soft(await bindings()).toEqual(beforeBindings);
  expect.soft(await readFile(source)).toEqual(original);
  expect.soft(await identity(source)).toEqual(sourceIdentity);
  expect.soft(await realpath(library)).toBe(outside);
  expect.soft(await realpath(backup)).toBe(backup);
  const plans = await handle!.db.selectFrom("import_plans").selectAll().execute();
  expect.soft(plans).toHaveLength(1);
  expect.soft(plans[0]?.id).toBe(planId);
  expect.soft(plans[0]?.status).toBe("needs_review");
  const steps = await handle!.db.selectFrom("file_operations").selectAll()
    .where("plan_id", "=", planId!).orderBy("step_index").execute();
  expect.soft(steps.map(({ id, plan_id, step_index, kind, source_path, target_path, expected }) =>
    ({ id, plan_id, step_index, kind, source_path, target_path, expected }))).toEqual(materializedSteps);
  expect.soft(steps.some((step) => step.state === "needs_review")).toBe(true);
  expect.soft(steps.some((step) => step.state === "done")).toBe(false);
});

it("refuses a foreign same-bytes target after completed execution and retains the actual artifact", async () => {
  const backup = checkedChild(path.join(fixture, "library-after-execution"));
  const target = checkedChild(path.normalize(new NamingEngine().book({
    author: "Author", title: "Title", language: "en", extension: ".epub",
  }).fullPath(library)));
  const relativeTarget = path.relative(library, target);
  expect(path.isAbsolute(relativeTarget)).toBe(false);
  expect(relativeTarget.split(path.sep)).not.toContain("..");
  const foreignTarget = checkedChild(path.join(outside, relativeTarget));
  const retainedTarget = checkedChild(path.join(backup, relativeTarget));
  await mkdir(checkedChild(path.dirname(foreignTarget)), { recursive: true });
  await writeFile(foreignTarget, original);
  const foreignIdentity = await identity(foreignTarget);
  const beforeOutside = await outsideManifest();
  const beforeBindings = await bindings();
  const execute = ImportExecutor.prototype.execute;
  let planId: string | undefined;
  let importedIdentity: Awaited<ReturnType<typeof identity>> | undefined;
  let completedJournal: FileOperationsTable[] = [];
  const spy = vi.spyOn(ImportExecutor.prototype, "execute").mockImplementation(async function (
    this: ImportExecutor, id: string
  ) {
    expect(planId).toBeUndefined();
    planId = id;
    const report = await execute.call(this, id);
    expect(report.status).toBe("completed");
    const row = await handle!.db.selectFrom("import_plans").selectAll()
      .where("id", "=", id).executeTakeFirstOrThrow();
    expect(row.status).toBe("completed");
    const plan = JSON.parse(row.plan);
    expect(plan.preserveSource).toBe(true);
    expect(plan.files).toEqual([expect.objectContaining({
      sourcePath: source, targetPath: target, strategy: "copy", role: "media",
    })]);
    expect(await readFile(target)).toEqual(original);
    importedIdentity = await identity(target);
    expect(importedIdentity.device).toBe(foreignIdentity.device);
    expect(importedIdentity.inode).not.toBe(foreignIdentity.inode);
    completedJournal = await handle!.db.selectFrom("file_operations").selectAll()
      .where("plan_id", "=", id).orderBy("step_index").execute();
    expect(completedJournal.length).toBeGreaterThan(0);
    expect(completedJournal.every((step) => step.state === "done")).toBe(true);
    checkedChild(library);
    checkedChild(backup);
    expect(await realpath(library)).toBe(library);
    expect((await lstat(library)).isDirectory()).toBe(true);
    await expect(lstat(backup)).rejects.toMatchObject({ code: "ENOENT" });
    await rename(library, backup);
    await linkInsideFixture(library);
    expect(await identity(target)).toEqual(foreignIdentity);
    return report;
  });

  const result = await importer().import(source);

  expect(spy).toHaveBeenCalledOnce();
  expectRefusal(result);
  expect.soft(result.reason ?? "").toMatch(/root|containment/i);
  expect.soft(await bindings()).toEqual(beforeBindings);
  expect.soft(await outsideManifest()).toEqual(beforeOutside);
  expect.soft(await identity(foreignTarget)).toEqual(foreignIdentity);
  expect.soft(await readFile(source)).toEqual(original);
  expect.soft(await identity(source)).toEqual(sourceIdentity);
  expect.soft(await realpath(library)).toBe(outside);
  expect.soft(await realpath(backup)).toBe(backup);
  expect.soft(await readFile(retainedTarget)).toEqual(original);
  expect.soft(await identity(retainedTarget)).toEqual(importedIdentity);
  const plans = await handle!.db.selectFrom("import_plans").selectAll().execute();
  expect.soft(plans).toHaveLength(1);
  expect.soft(plans[0]?.id).toBe(planId);
  expect.soft(plans[0]?.status).toBe("completed");
  const steps = await handle!.db.selectFrom("file_operations").selectAll()
    .where("plan_id", "=", planId!).orderBy("step_index").execute();
  expect.soft(steps).toEqual(completedJournal);
  expect.soft(steps.every((step) => step.state === "done")).toBe(true);
});

it("safely creates an initially missing library root and attaches its actual COPY", async () => {
  checkedChild(library);
  expect(await realpath(library)).toBe(library);
  await rmdir(library);
  await expect(lstat(library)).rejects.toMatchObject({ code: "ENOENT" });
  const beforeOutside = await outsideManifest();
  const target = checkedChild(path.normalize(new NamingEngine().book({
    author: "Author", title: "Title", language: "en", extension: ".epub",
  }).fullPath(library)));

  const result = await importer().import(source);

  expect(result.status, result.reason ?? undefined).toBe("imported");
  expect(result.targetPath).toBe(target);
  expect(await realpath(library)).toBe(library);
  expect((await lstat(library)).isDirectory()).toBe(true);
  expect((await lstat(library)).isSymbolicLink()).toBe(false);
  expect(await readFile(target)).toEqual(original);
  expect((await identity(target)).inode).not.toBe(sourceIdentity.inode);
  expect(await readFile(source)).toEqual(original);
  expect(await identity(source)).toEqual(sourceIdentity);
  expect(await outsideManifest()).toEqual(beforeOutside);
  const state = await bindings();
  expect(state.assets).toEqual([expect.objectContaining({ id: result.fileAssetId, path: target })]);
  expect(state.formats).toEqual([expect.objectContaining({ file_asset_id: result.fileAssetId, format: "epub" })]);
  expect(state.identities).toHaveLength(2);
  expect(state.authors).toHaveLength(1);
  expect(state.works).toHaveLength(1);
  expect(state.editions).toHaveLength(1);
  expect(state.aliases).toEqual([]);
  expect(state.titleAliases).toEqual([]);
  const plans = await handle!.db.selectFrom("import_plans").selectAll().execute();
  expect(plans).toHaveLength(1);
  expect(plans[0]!.status).toBe("completed");
  expect(JSON.parse(plans[0]!.plan)).toMatchObject({
    preserveSource: true, files: [expect.objectContaining({ sourcePath: source, targetPath: target, strategy: "copy" })],
  });
  const steps = await handle!.db.selectFrom("file_operations").selectAll()
    .where("plan_id", "=", plans[0]!.id).execute();
  expect(steps.length).toBeGreaterThan(0);
  expect(steps.every((step) => step.state === "done")).toBe(true);
});

it("refuses an ordinary foreign root replacement after an initially missing root completes COPY", async () => {
  checkedChild(library);
  expect(await realpath(library)).toBe(library);
  await rmdir(library);
  await expect(lstat(library)).rejects.toMatchObject({ code: "ENOENT" });
  const backup = checkedChild(path.join(fixture, "initial-root-completed"));
  const replacement = checkedChild(path.join(fixture, "foreign-replacement"));
  const target = checkedChild(path.normalize(new NamingEngine().book({
    author: "Author", title: "Title", language: "en", extension: ".epub",
  }).fullPath(library)));
  const relativeTarget = path.relative(library, target);
  expect(path.isAbsolute(relativeTarget)).toBe(false);
  expect(relativeTarget.split(path.sep)).not.toContain("..");
  const stagedForeignTarget = checkedChild(path.join(replacement, relativeTarget));
  const retainedTarget = checkedChild(path.join(backup, relativeTarget));
  await mkdir(checkedChild(path.dirname(stagedForeignTarget)), { recursive: true });
  await writeFile(stagedForeignTarget, original);
  const foreignIdentity = await identity(stagedForeignTarget);
  const foreignRootStat = await lstat(replacement, { bigint: true });
  expect(foreignRootStat.isDirectory()).toBe(true);
  expect(foreignRootStat.isSymbolicLink()).toBe(false);
  const beforeOutside = await outsideManifest();
  const beforeBindings = await bindings();
  const execute = ImportExecutor.prototype.execute;
  let planId: string | undefined;
  let importedIdentity: Awaited<ReturnType<typeof identity>> | undefined;
  let completedJournal: FileOperationsTable[] = [];
  const spy = vi.spyOn(ImportExecutor.prototype, "execute").mockImplementation(async function (
    this: ImportExecutor, id: string
  ) {
    expect(planId).toBeUndefined();
    planId = id;
    const report = await execute.call(this, id);
    expect(report.status).toBe("completed");
    const row = await handle!.db.selectFrom("import_plans").selectAll()
      .where("id", "=", id).executeTakeFirstOrThrow();
    expect(row.status).toBe("completed");
    const plan = JSON.parse(row.plan);
    expect(plan.preserveSource).toBe(true);
    expect(plan.files).toEqual([expect.objectContaining({
      sourcePath: source, targetPath: target, strategy: "copy", role: "media",
    })]);
    expect(await readFile(target)).toEqual(original);
    importedIdentity = await identity(target);
    expect(importedIdentity.device).toBe(foreignIdentity.device);
    expect(importedIdentity.inode).not.toBe(foreignIdentity.inode);
    completedJournal = await handle!.db.selectFrom("file_operations").selectAll()
      .where("plan_id", "=", id).orderBy("step_index").execute();
    expect(completedJournal.length).toBeGreaterThan(0);
    expect(completedJournal.every((step) => step.state === "done")).toBe(true);
    checkedChild(library);
    checkedChild(backup);
    checkedChild(replacement);
    expect(await realpath(library)).toBe(library);
    expect(await realpath(replacement)).toBe(replacement);
    const createdRootStat = await lstat(library, { bigint: true });
    expect(createdRootStat.isDirectory()).toBe(true);
    expect(createdRootStat.isSymbolicLink()).toBe(false);
    expect(createdRootStat.dev).toBe(foreignRootStat.dev);
    expect(createdRootStat.ino).not.toBe(foreignRootStat.ino);
    await expect(lstat(backup)).rejects.toMatchObject({ code: "ENOENT" });
    await rename(library, backup);
    await expect(lstat(library)).rejects.toMatchObject({ code: "ENOENT" });
    await rename(replacement, library);
    expect((await lstat(library)).isSymbolicLink()).toBe(false);
    expect((await lstat(library, { bigint: true })).ino).toBe(foreignRootStat.ino);
    expect(await realpath(library)).toBe(library);
    expect(await identity(target)).toEqual(foreignIdentity);
    return report;
  });

  const result = await importer().import(source);

  expect(spy).toHaveBeenCalledOnce();
  expectRefusal(result);
  expect.soft(result.reason ?? "").toMatch(/root|containment/i);
  expect.soft(await bindings()).toEqual(beforeBindings);
  expect.soft(await outsideManifest()).toEqual(beforeOutside);
  expect.soft(await readFile(target)).toEqual(original);
  expect.soft(await identity(target)).toEqual(foreignIdentity);
  expect.soft(await readFile(source)).toEqual(original);
  expect.soft(await identity(source)).toEqual(sourceIdentity);
  expect.soft(await realpath(library)).toBe(library);
  expect.soft(await realpath(backup)).toBe(backup);
  expect.soft(await readFile(retainedTarget)).toEqual(original);
  expect.soft(await identity(retainedTarget)).toEqual(importedIdentity);
  const plans = await handle!.db.selectFrom("import_plans").selectAll().execute();
  expect.soft(plans).toHaveLength(1);
  expect.soft(plans[0]?.id).toBe(planId);
  expect.soft(plans[0]?.status).toBe("completed");
  const steps = await handle!.db.selectFrom("file_operations").selectAll()
    .where("plan_id", "=", planId!).orderBy("step_index").execute();
  expect.soft(steps).toEqual(completedJournal);
  expect.soft(steps.every((step) => step.state === "done")).toBe(true);
});

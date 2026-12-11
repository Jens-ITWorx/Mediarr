import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import { ComicRepository } from "@mediarr/comics";
import { inspectExistingComic, registerExistingComic } from "./existing-comics.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
it.each([
  [
    "The Amazing Spider-Man (2022)/The Amazing Spider-Man 65.DEATHS (2025).cbz",
    "The Amazing Spider-Man",
    "65.DEATHS",
    2022,
  ],
  ["The Amazing Spider-Man 019.HU (2019).cbz", "The Amazing Spider-Man", "19.HU", null],
  ["Spider - Man 007.cbz", "Spider - Man", "7", null],
  ["Import/Amoras - 007 - Wie Niet Horen Wil.cbz", "Amoras", "7", null],
  ["Import/Jommeke - 309 - De Schat Van Niemand.cbz", "Jommeke", "309", null],
  ["Import/Series - 019.HU - Named Story.cbz", "Series", "19.HU", null],
] as const)(
  "identifies explicit filename issue evidence in %s",
  async (name, series, issueIdentifier, startYear) => {
    const file = fixture(name);
    const before = readFileSync(file);
    expect(await inspectExistingComic(file)).toMatchObject({
      series,
      issueIdentifier,
      startYear,
      source: "filename",
      integrity: "not-verified",
    });
    expect(readFileSync(file)).toEqual(before);
  }
);
it.each([
  "Series - Title Only.cbz",
  "Series - 007 - 008 - Title.cbz",
  "Series - 007 - 008.cbz",
  "Series - 2024 - Title.cbz",
  "Series - unknown - Title.cbz",
  "Series 19..HU.cbz",
])("leaves ambiguous filename %s for review", async (name) => {
  expect(await inspectExistingComic(fixture(name))).toBeNull();
});
it("still rejects conflicting embedded ComicInfo instead of preferring its filename", async () => {
  const file = fixture(
    "Series - 007 - Title.cbz",
    "<ComicInfo><Series>Series</Series><Number>7</Number></ComicInfo>"
  );
  const zip = new AdmZip(file);
  zip.addFile(
    "nested/ComicInfo.xml",
    Buffer.from("<ComicInfo><Series>Other Series</Series><Number>8</Number></ComicInfo>")
  );
  zip.writeZip(file);
  await expect(inspectExistingComic(file)).rejects.toThrow("Multiple ComicInfo records");
});
function fixture(name: string, xml?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "existing-comics-"));
  dirs.push(dir);
  const target = path.join(dir, name);
  mkdirSync(path.dirname(target), { recursive: true });
  const zip = new AdmZip();
  zip.addFile("001.jpg", Buffer.from("observed page, not integrity verified"));
  if (xml) zip.addFile("ComicInfo.xml", Buffer.from(xml));
  zip.writeZip(target);
  return target;
}
async function asset(db: Db, filePath: string): Promise<string> {
  const id = randomUUID(),
    now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: 1024,
      mtime: now,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: "d",
      inode: null,
      link_count: 1,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return id;
}

it("reads embedded identity without altering source or treating publication year as series year", async () => {
  const file = fixture(
    "Saga (2012)/Saga 055 (2024).cbz",
    "<ComicInfo><Series>Saga</Series><Number>55</Number><Year>2024</Year></ComicInfo>"
  );
  const before = readFileSync(file);
  expect(await inspectExistingComic(file)).toMatchObject({
    series: "Saga",
    issueIdentifier: "55",
    startYear: 2012,
    source: "comicinfo",
    integrity: "not-verified",
  });
  expect(readFileSync(file)).toEqual(before);
  const standalone = fixture(
    "Saga 055 (2024).cbz",
    "<ComicInfo><Series>Saga</Series><Number>55</Number><Year>2024</Year></ComicInfo>"
  );
  expect((await inspectExistingComic(standalone))?.startYear).toBeNull();
});

it("requires an explicit issue and safely identifies RAR presence without claiming archive verification", async () => {
  expect(await inspectExistingComic(fixture("Unnumbered.cbz"))).toBeNull();
  expect(await inspectExistingComic(fixture("Batman 2024.cbz"))).toBeNull();
  const file = fixture("Batman (2016)/Batman 0144 (2024) (Digital).cbr");
  writeFileSync(file, Buffer.from([82, 97, 114, 33, 26, 7, 1, 0, 0]));
  expect(await inspectExistingComic(file)).toMatchObject({
    series: "Batman",
    startYear: 2016,
    issueIdentifier: "144",
    source: "filename",
    integrity: "not-verified",
  });
  writeFileSync(file, "Rar!invalid header");
  expect(await inspectExistingComic(file)).toBeNull();
});

it("rejects malformed ZIPs and oversized directory declarations before listing", async () => {
  const file = fixture("Saga 001.cbz");
  const bytes = readFileSync(file);
  bytes.writeUInt16LE(6000, bytes.length - 22 + 8);
  bytes.writeUInt16LE(6000, bytes.length - 22 + 10);
  writeFileSync(file, bytes);
  expect(await inspectExistingComic(file)).toBeNull();
});

it("registers unmonitored identities idempotently and refuses to replace another file", async () => {
  const ctx = await createSqliteTestDb();
  try {
    const db = ctx.handle.db;
    const file = fixture("Saga 001.cbz");
    const evidence = (await inspectExistingComic(file))!;
    const fileId = await asset(db, file);
    const issueId = await registerExistingComic(db, evidence, fileId);
    expect(await registerExistingComic(db, evidence, fileId)).toBe(issueId);
    const issue = await db.selectFrom("comic_issues").selectAll().executeTakeFirstOrThrow();
    const series = await db.selectFrom("comic_series").selectAll().executeTakeFirstOrThrow();
    expect(issue.monitored).toBe(0);
    expect(series.monitored).toBe(0);
    expect(series.monitor_new_issues).toBe(0);
    const otherId = await asset(db, `${file}.other`);
    await expect(registerExistingComic(db, evidence, otherId)).rejects.toThrow("another file");
    expect(await db.selectFrom("comic_issues").selectAll().execute()).toHaveLength(1);
  } finally {
    await ctx.cleanup();
  }
});

it("preserves existing manual metadata and monitoring when attaching a previously missing issue", async () => {
  const ctx = await createSqliteTestDb();
  try {
    const db = ctx.handle.db,
      repo = new ComicRepository(db);
    const series = await repo.createSeries({ title: "Saga", monitored: true });
    const issueId = await repo.upsertIssue(series, {
      issueIdentifier: "1",
      title: "Manual title",
      description: "Manual summary",
      monitored: true,
    });
    const file = fixture(
      "Saga 001.cbz",
      "<ComicInfo><Series>Saga</Series><Number>1</Number><Title>Embedded title</Title><Summary>Embedded summary</Summary></ComicInfo>"
    );
    expect(
      await registerExistingComic(db, (await inspectExistingComic(file))!, await asset(db, file))
    ).toBe(issueId);
    const issue = await db
      .selectFrom("comic_issues")
      .selectAll()
      .where("identity_id", "=", issueId)
      .executeTakeFirstOrThrow();
    expect(issue).toMatchObject({
      title: "Manual title",
      description: "Manual summary",
      monitored: 1,
      wanted: 0,
    });
  } finally {
    await ctx.cleanup();
  }
});

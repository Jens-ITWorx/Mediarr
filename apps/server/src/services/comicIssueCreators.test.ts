import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, link } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import AdmZip from "adm-zip";
import { afterEach, expect, it, vi } from "vitest";
import * as comics from "@mediarr/comics";
import { loadConfig } from "@mediarr/config";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { ComicRepository } from "@mediarr/comics";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import { capturePlacementIdentity, type RegisteredRoot } from "@mediarr/storage";
import {
  comicIssueCreatorsSchema,
  comicCreatorLibrarySchema,
} from "@mediarr/contracts/requests/comic-issue-creators";
import { ComicIssueCreators, comicCreatorLabelKey } from "./comicIssueCreators.js";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture() {
  const ctx = await createSqliteTestDb();
  cleanups.push(() => ctx.cleanup());
  const db = ctx.handle.db,
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-comic-creator-service-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const library = path.join(dir, "library");
  await mkdir(library);
  const roots: RegisteredRoot[] = [
      { id: "comics", kind: "library", domain: "comic", path: library, writable: false },
    ],
    repo = new ComicRepository(db),
    seriesId = await repo.createSeries({ title: "Maker series", monitored: false }),
    service = new ComicIssueCreators(db, () => roots);
  const metadata = new MetadataRepository(db),
    identities = new IdentityRepository(db);
  let serial = 1;
  const add = async (xml?: string) => {
    const number = serial++,
      issueId = await repo.upsertIssue(seriesId, {
        issueIdentifier: String(number),
        monitored: false,
      });
    const alias = `4000-${number}`;
    await identities.setExternalAlias(issueId, {
      provider: "comicvine",
      namespace: "comic-issue",
      value: alias,
    });
    await metadata.setField(
      issueId,
      "issueCreatorCredits",
      {
        issueId: alias,
        complete: true,
        credits: [
          { name: "Jane Doe", role: "writer, penciler" },
          { name: "Other artist", role: "artist" },
        ],
      },
      { provider: "comicvine" }
    );
    let assetId: string | null = null;
    if (xml) {
      const file = path.join(library, `${number}.cbz`),
        zip = new AdmZip();
      zip.addFile("ComicInfo.xml", Buffer.from(xml));
      zip.addFile("page.jpg", Buffer.from("fixture"));
      await writeFile(file, zip.toBuffer());
      const stat = (await capturePlacementIdentity(file))!;
      assetId = randomUUID();
      const now = nowIso();
      await db
        .insertInto("file_assets")
        .values({
          id: assetId,
          path: file,
          size_bytes: stat.sizeBytes,
          mtime: stat.mtime,
          device_id: stat.deviceId,
          inode: stat.inode,
          media_info: null,
          discovered_at: now,
          verified_at: null,
          missing_since: null,
          created_at: now,
          updated_at: now,
          link_count: 1,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      await repo.linkIssueFile(issueId, assetId);
    }
    return { issueId, assetId };
  };
  const fence = { signal: new AbortController().signal, assertActive: async () => {} };
  return { ctx, db, dir, service, add, fence, roots };
}
it("OM072 indexes exact recorded maker/role evidence, never splits names or treats artist as penciller, and drops stale bindings", async () => {
  const f = await fixture(),
    item = await f.add("<ComicInfo><Writer>A, B</Writer><Penciller>Élodie</Penciller></ComicInfo>"),
    view = comicIssueCreatorsSchema.parse(await f.service.observe(item.issueId, f.fence));
  expect(view.credits.map((credit) => [credit.label, credit.role])).toEqual([
    ["A, B", "writer"],
    ["Jane Doe", "writer"],
    ["Élodie", "penciller"],
    ["Jane Doe", "penciller"],
  ]);
  expect(JSON.stringify(view)).not.toContain(f.dir);
  expect(view.credits.find((credit) => credit.label === "A, B")!.sources[0]).toMatchObject({
    kind: "comicinfo",
    reference: "ComicInfo.xml",
    fileAssetId: item.assetId,
  });
  const labelKey = comicCreatorLabelKey("Jane Doe"),
    library = comicCreatorLibrarySchema.parse(await f.service.library({ labelKey }));
  expect(library.items).toHaveLength(1);
  expect(library.items[0]!.credits).toHaveLength(2);
  expect(
    (await f.service.library({ labelKey: comicCreatorLabelKey("Other artist"), role: "penciller" }))
      .items
  ).toEqual([]);
  await f.db
    .updateTable("metadata_fields")
    .set({ stale: 1 })
    .where("identity_id", "=", item.issueId)
    .where("field", "=", "issueCreatorCredits")
    .execute();
  expect((await f.service.library({ labelKey })).items).toEqual([]);
  expect((await f.service.read(item.issueId)).credits.map((credit) => credit.label)).toEqual([
    "A, B",
    "Élodie",
  ]);
  await f.db
    .updateTable("file_assets")
    .set({ mtime: "2000-01-01T00:00:00.000Z" })
    .where("id", "=", item.assetId!)
    .execute();
  expect(await f.service.read(item.issueId)).toMatchObject({ state: "unknown", credits: [] });
});
it("OM072 bulk indexing and maker filtering continue over complete canonical issue groups without ZIP reads for metadata-only issues", async () => {
  const f = await fixture();
  for (let i = 0; i < 31; i++) await f.add();
  let afterIssueId: string | undefined,
    examined = 0,
    pages = 0;
  for (;;) {
    const page = await f.service.indexPage({
      ...f.fence,
      ...(afterIssueId ? { afterIssueId } : {}),
    });
    pages++;
    examined += page.examined;
    expect(page.examined).toBeLessThanOrEqual(10);
    if (page.complete) break;
    afterIssueId = page.nextAfterIssueId!;
  }
  expect({ pages, examined }).toEqual({ pages: 4, examined: 31 });
  const labelKey = comicCreatorLabelKey("Jane Doe"),
    first = comicCreatorLibrarySchema.parse(await f.service.library({ labelKey }));
  expect(first.items).toHaveLength(25);
  expect(first.nextCursor).not.toBeNull();
  const second = comicCreatorLibrarySchema.parse(
    await f.service.library({ labelKey, cursor: first.nextCursor! })
  );
  expect(second.items).toHaveLength(6);
  expect(second.nextCursor).toBeNull();
  expect(new Set([...first.items, ...second.items].map((item) => item.issueId)).size).toBe(31);
  await expect(
    f.service.library({ labelKey, role: "writer", cursor: first.nextCursor! })
  ).rejects.toMatchObject({ statusCode: 400 });
});
it("OM072 provider alias collisions and oversized native metadata remain unknown", async () => {
  const f = await fixture(),
    first = await f.add(),
    other = await f.add();
  await f.service.observe(first.issueId, f.fence);
  await new IdentityRepository(f.db).setExternalAlias(other.issueId, {
    provider: "comicvine",
    namespace: "comic-issue",
    value: "4000-1",
  });
  expect((await f.service.read(first.issueId)).credits).toEqual([]);
  await f.db
    .updateTable("metadata_fields")
    .set({ value: " ".repeat(32769) })
    .where("identity_id", "=", other.issueId)
    .execute();
  expect(await f.service.observe(other.issueId, f.fence)).toMatchObject({
    state: "unknown",
    credits: [],
  });
});
it.each(["root", "scene"] as const)(
  "OM072 closes shared non-Adult creator evidence when a later physical alias has an Adult %s binding",
  async (kind) => {
    const f = await fixture(),
      item = await f.add("<ComicInfo><Writer>Native Writer</Writer></ComicInfo>"),
      asset = await f.db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", item.assetId!)
        .executeTakeFirstOrThrow();
    const privateRoot = path.join(f.dir, "private");
    await mkdir(privateRoot);
    f.roots.push({
      id: "private",
      kind: "library",
      domain: "adult",
      path: privateRoot,
      writable: false,
    });
    await f.db
      .updateTable("file_assets")
      .set({ device_id: null, inode: null })
      .where("id", "=", asset.id)
      .execute();
    const unknownNamespace = await f.service.observe(item.issueId, f.fence);
    expect(unknownNamespace.credits.some((credit) => credit.label === "Native Writer")).toBe(false);
    await f.db
      .updateTable("file_assets")
      .set({ device_id: asset.device_id, inode: asset.inode })
      .where("id", "=", asset.id)
      .execute();
    expect(
      (await f.service.observe(item.issueId, f.fence)).credits.some(
        (credit) => credit.label === "Native Writer"
      )
    ).toBe(true);
    const aliasId = randomUUID(),
      aliasPath = path.join(kind === "root" ? privateRoot : f.roots[0]!.path, "alias.cbz");
    await link(asset.path, aliasPath);
    await f.db
      .insertInto("file_assets")
      .values({ ...asset, id: aliasId, path: aliasPath })
      .execute();
    if (kind === "scene") {
      const identity = await new IdentityRepository(f.db).create("adult-scene");
      await f.db
        .insertInto("adult_scenes")
        .values({
          identity_id: identity,
          title: "Private fixture",
          studio: null,
          site: null,
          release_date: null,
          performers: null,
          monitored: 0,
          file_asset_id: aliasId,
          studio_identity_id: null,
          stashdb_id: null,
          code: null,
          details: null,
          duration_seconds: null,
          image_url: null,
          quality_profile_id: null,
          last_search_at: null,
          last_error: null,
        })
        .execute();
    }
    expect(await f.service.read(item.issueId)).toMatchObject({ state: "unknown", credits: [] });
    expect((await f.service.library({ labelKey: comicCreatorLabelKey("Jane Doe") })).items).toEqual(
      []
    );
    expect(await f.service.observe(item.issueId, f.fence)).toMatchObject({
      state: "unknown",
      credits: [],
    });
    expect(
      await f.db
        .selectFrom("comic_issue_creator_labels")
        .selectAll()
        .where("issue_identity_id", "=", item.issueId)
        .execute()
    ).toEqual([]);
  }
);
it("OM072 actual API rechecks sessions before storing source evidence and runs a current-admin bounded index job", async () => {
  const f = await fixture(),
    item = await f.add("<ComicInfo><Writer>Native Writer</Writer></ComicInfo>");
  const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: f.dir,
      MEDIARR_LOG_LEVEL: "error",
    }),
    runtime = createRuntime(f.db, {
      dataDir: f.dir,
      appConfig: { allowPrivateHosts: [], mediaRoots: { comic: f.roots[0]!.path } },
      pollMs: 10,
    });
  runtime.governor.setExternalPressure(null);
  const app = await buildApp({
    config,
    dbHandle: f.ctx.handle,
    runtime,
    webDistDir: path.join(f.dir, "no-dist"),
  });
  try {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "comic-admin", password: "creator-observation-fixture" },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const headers = {
        cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
      },
      base = `/api/v1/comics/issues/${item.issueId}/creators`;
    await runtime.mode.setObserve(true);
    const original = comics.readComicCreatorLabels;
    vi.spyOn(comics, "readComicCreatorLabels").mockImplementationOnce(async (...args) => {
      const value = await original(...args);
      await f.db.deleteFrom("sessions").execute();
      return value;
    });
    const revoked = await app.inject({ method: "POST", url: `${base}/observe`, headers });
    expect(revoked.statusCode, revoked.body).toBe(403);
    expect(await f.db.selectFrom("comic_issue_creator_observations").selectAll().execute()).toEqual(
      []
    );
    vi.restoreAllMocks();
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "comic-admin", password: "creator-observation-fixture" },
    });
    expect(login.statusCode, login.body).toBe(200);
    const current = {
      cookie: `mediarr_session=${login.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    const observed = await app.inject({ method: "POST", url: `${base}/observe`, headers: current });
    expect(observed.statusCode, observed.body).toBe(200);
    expect(observed.headers["cache-control"]).toBe("no-store");
    expect(
      comicIssueCreatorsSchema
        .parse(observed.json())
        .credits.some((credit) => credit.label === "Native Writer")
    ).toBe(true);
    expect(observed.body).not.toContain(f.dir);
    for (let index = 0; index < 11; index++) await f.add();
    const queued = await app.inject({
      method: "POST",
      url: "/api/v1/comics/creators/index",
      headers: current,
      payload: { confirmed: true },
    });
    expect(queued.statusCode, queued.body).toBe(202);
    const id = queued.json().jobId as string;
    await runtime.engine.start();
    const deadline = Date.now() + 15000;
    for (;;) {
      const jobs = await f.db
        .selectFrom("jobs")
        .select(["id", "status", "error"])
        .where("type", "=", "comics.creators-index")
        .execute();
      if (jobs.some((job) => job.status === "failed")) throw new Error(JSON.stringify(jobs));
      if (jobs.length >= 2 && jobs.every((job) => job.status === "succeeded")) break;
      if (Date.now() > deadline) throw new Error(`Index job ${id} did not complete`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const library = await app.inject({
      url: `/api/v1/comics/creators/library?labelKey=${comicCreatorLabelKey("Jane Doe")}`,
      headers: current,
    });
    expect(library.statusCode, library.body).toBe(200);
    expect(comicCreatorLibrarySchema.parse(library.json()).items).toHaveLength(12);
  } finally {
    vi.restoreAllMocks();
    await app.close();
    await runtime.stop();
  }
}, 60000);

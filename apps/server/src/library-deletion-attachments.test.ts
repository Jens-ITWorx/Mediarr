import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { libraryDeletionResultSchema, libraryDeletionReviewSchema } from "@mediarr/contracts";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { CreatorRepository } from "@mediarr/creator";
import { ComicRepository } from "@mediarr/comics";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Master TODO 135/136/234 beyond Movies/Series: a creator media item and a comic issue get the same
 * reviewed "delete file, keep monitoring" / "delete file, stop monitoring" intents through the
 * deletion journal; removing the entry itself stays unavailable for these domains.
 */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

async function setMode(mode: string) {
  const db = dbCtx.handle.db;
  await db.deleteFrom("app_settings").where("key", "=", "runtime.mode").execute();
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.mode", value: mode, updated_at: nowIso() })
    .execute();
}

async function asset(name: string, bytes: string) {
  const dir = path.join(tmp, randomUUID().slice(0, 8));
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  writeFileSync(filePath, bytes);
  const id = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: bytes.length,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return { id, filePath };
}

async function seedCreatorMedia() {
  const repo = new CreatorRepository(dbCtx.handle.db);
  const { id } = await repo.upsertMedia({
    provider: "direct",
    providerMediaId: randomUUID().slice(0, 12),
    creatorIdentityId: null,
    title: `Talk ${randomUUID().slice(0, 4)}`,
    url: "https://cdn.example.org/talk.mp4",
    contentKind: "video",
  });
  const file = await asset("talk.mp4", "creator-bytes");
  await repo.linkMediaFile(id, file.id);
  await dbCtx.handle.db
    .updateTable("creator_media")
    .set({ monitored: 1 })
    .where("identity_id", "=", id)
    .execute();
  return { id, filePath: file.filePath, fileId: file.id };
}

async function seedComicIssue() {
  const repo = new ComicRepository(dbCtx.handle.db);
  const seriesId = await repo.createSeries({
    title: `Saga ${randomUUID().slice(0, 4)}`,
    monitored: true,
  });
  const issueId = await repo.upsertIssue(seriesId, { issueIdentifier: "7", monitored: true });
  const file = await asset("Saga 007.cbz", "comic-bytes");
  await dbCtx.handle.db
    .updateTable("comic_issues")
    .set({ file_asset_id: file.id, wanted: 0 })
    .where("identity_id", "=", issueId)
    .execute();
  return { id: issueId, filePath: file.filePath, fileId: file.id };
}

const base = { "creator-media": "creator-media", "comic-issue": "comics/issues" } as const;
type Kind = keyof typeof base;
const review = async (kind: Kind, id: string) => {
  const response = await app.inject({
    url: `/api/v1/${base[kind]}/${id}/deletion-review`,
    headers: { cookie },
  });
  expect(response.statusCode, response.body).toBe(200);
  return libraryDeletionReviewSchema.parse(response.json());
};
const confirm = (
  kind: Kind,
  id: string,
  current: Awaited<ReturnType<typeof review>>,
  mode: string
) =>
  app.inject({
    method: "POST",
    url: `/api/v1/${base[kind]}/${id}/deletion`,
    headers: { cookie },
    payload: {
      version: 1,
      mode,
      expectedRevision: current.revision,
      reviewToken: current.reviewToken,
    },
  });
const row = (kind: Kind, id: string) =>
  kind === "creator-media"
    ? dbCtx.handle.db
        .selectFrom("creator_media")
        .select(["monitored", "wanted", "file_asset_id"])
        .where("identity_id", "=", id)
        .executeTakeFirstOrThrow()
    : dbCtx.handle.db
        .selectFrom("comic_issues")
        .select(["monitored", "wanted", "file_asset_id"])
        .where("identity_id", "=", id)
        .executeTakeFirstOrThrow();
const tombstones = (ref: string) =>
  dbCtx.handle.db
    .selectFrom("deletion_tombstones")
    .select("id")
    .where("resource_ref", "=", ref)
    .execute();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-attdel-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    // re-acquisition after "keep monitoring" must never reach the network in tests
    directMediaHttp: {
      request: async () => {
        throw new Error("network disabled in tests");
      },
      downloadToFile: async () => {
        throw new Error("network disabled in tests");
      },
    },
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
}, 120_000);
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe.each(["creator-media", "comic-issue"] as const)("%s deletion intents", (kind) => {
  const seed = kind === "creator-media" ? seedCreatorMedia : seedComicIssue;

  it("reviews one file and offers only the file intents, without paths", async () => {
    await setMode("normal");
    const { id, filePath } = await seed();
    const current = await review(kind, id);
    expect(current).toMatchObject({ kind, monitored: true, files: { count: 1 } });
    expect(current.modes.map((m) => [m.mode, m.available])).toEqual([
      ["files_keep_monitoring", true],
      ["files_unmonitor", true],
      ["remove_keep_files", false],
      ["remove_delete_files", false],
    ]);
    expect(JSON.stringify(current)).not.toContain(tmp);
    expect(existsSync(filePath)).toBe(true);
  });

  it("keeps monitoring: recycles the file and wants the entry again, no tombstone", async () => {
    await setMode("normal");
    const { id, filePath } = await seed();
    const response = await confirm(kind, id, await review(kind, id), "files_keep_monitoring");
    expect(response.statusCode, response.body).toBe(200);
    expect(libraryDeletionResultSchema.parse(response.json())).toMatchObject({
      status: "removed",
      filesRecycled: 1,
      entryRemoved: false,
      monitored: true,
      tombstoneRecorded: false,
    });
    expect(existsSync(filePath)).toBe(false);
    expect(await row(kind, id)).toEqual({ monitored: 1, wanted: 1, file_asset_id: null });
    expect(await tombstones(`${kind}:${id}`)).toHaveLength(0);
    if (kind === "creator-media") {
      // creator media has no wanted sweep: the fresh copy is queued right away
      const jobs = await dbCtx.handle.db
        .selectFrom("jobs")
        .select("type")
        .where("type", "=", "creator.acquire")
        .where("idempotency_key", "=", `creator:${id}`)
        .execute();
      expect(jobs).toHaveLength(1);
    }
  });

  it("stops monitoring: recycles, unmonitors and fences re-acquisition with a tombstone", async () => {
    await setMode("normal");
    const { id, filePath, fileId } = await seed();
    const response = await confirm(kind, id, await review(kind, id), "files_unmonitor");
    expect(libraryDeletionResultSchema.parse(response.json())).toMatchObject({
      status: "removed",
      monitored: false,
      tombstoneRecorded: true,
    });
    expect(existsSync(filePath)).toBe(false);
    expect(await row(kind, id)).toEqual({ monitored: 0, wanted: 0, file_asset_id: null });
    expect(await tombstones(`${kind}:${id}`)).toHaveLength(1);
    const asset = await dbCtx.handle.db
      .selectFrom("file_assets")
      .select("missing_since")
      .where("id", "=", fileId)
      .executeTakeFirstOrThrow();
    expect(asset.missing_since).not.toBeNull();
  });

  it("refuses an entry removal mode and a stale review", async () => {
    await setMode("normal");
    const { id, filePath } = await seed();
    const current = await review(kind, id);
    expect((await confirm(kind, id, current, "remove_delete_files")).statusCode).toBe(409);
    // the file changes after the review: the reviewed revision no longer matches
    const other = await asset("other.bin", "x");
    await dbCtx.handle.db
      .updateTable(kind === "creator-media" ? "creator_media" : "comic_issues")
      .set({ file_asset_id: other.id })
      .where("identity_id", "=", id)
      .execute();
    expect((await confirm(kind, id, current, "files_unmonitor")).statusCode).toBe(409);
    expect(existsSync(filePath)).toBe(true);
    expect(existsSync(other.filePath)).toBe(true);
  });

  it("keeps a file another entry still uses", async () => {
    await setMode("normal");
    const { id, filePath, fileId } = await seed();
    const other = await seedComicIssue();
    await dbCtx.handle.db
      .updateTable("comic_issues")
      .set({ file_asset_id: fileId })
      .where("identity_id", "=", other.id)
      .execute();
    const response = await confirm(kind, id, await review(kind, id), "files_unmonitor");
    const result = libraryDeletionResultSchema.parse(response.json());
    // the journal keeps shared bytes: only this entry lets go of the file
    expect(result).toMatchObject({ filesRecycled: 0, filesPreservedShared: 1 });
    expect(existsSync(filePath)).toBe(true);
    expect((await row("comic-issue", other.id)).file_asset_id).toBe(fileId);
  });

  it("plans only in Safe Mode", async () => {
    await setMode("safe");
    const { id, filePath } = await seed();
    const response = await confirm(kind, id, await review(kind, id), "files_unmonitor");
    expect(libraryDeletionResultSchema.parse(response.json())).toMatchObject({
      status: "plan_only",
      filesRecycled: 0,
    });
    expect(existsSync(filePath)).toBe(true);
    expect(await row(kind, id)).toMatchObject({ monitored: 1 });
    await setMode("normal");
  });
});

describe("creator retry after a stop-monitoring delete", () => {
  it("explains the tombstone instead of silently queueing", async () => {
    await setMode("normal");
    const { id } = await seedCreatorMedia();
    await confirm("creator-media", id, await review("creator-media", id), "files_unmonitor");
    const retry = await app.inject({
      method: "POST",
      url: `/api/v1/creator-media/${id}/acquire`,
      headers: { cookie },
      payload: {},
    });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().message ?? retry.body).toMatch(/tombstone/);
  });
});

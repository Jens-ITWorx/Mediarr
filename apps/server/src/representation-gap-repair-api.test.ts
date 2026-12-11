import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { quickHash, statIdentity } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let adminCookie: string;
let userCookie: string;

async function login(username: string, password: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username, password },
  });
  expect(response.statusCode, response.body).toBe(200);
  return `mediarr_session=${response.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
}

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-representation-gap-api-"));
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery-admin" },
  });
  adminCookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  await createUser(dbCtx.handle.db, {
    username: "ordinary-user",
    password: "correct-horse-battery-user",
    role: "user",
  });
  userCookie = await login("ordinary-user", "correct-horse-battery-user");
});

afterEach(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function seedMovieGap(): Promise<{ representationId: string; targetRef: string }> {
  const now = nowIso();
  const movieId = randomUUID();
  const editionId = randomUUID();
  const representationId = randomUUID();
  await dbCtx.handle.db
    .insertInto("media_identities")
    .values({ id: movieId, kind: "movie", created_at: now, updated_at: now } as never)
    .execute();
  await dbCtx.handle.db
    .insertInto("movies")
    .values({
      identity_id: movieId,
      title: "API gap movie",
      sort_title: "API gap movie",
      year: 2026,
      status: "released",
      monitored: 1,
      monitor_policy: null,
      representation_profile_id: null,
      added_at: now,
      updated_at: now,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("movie_editions")
    .values({
      id: editionId,
      movie_identity_id: movieId,
      name: null,
      is_default: 1,
      created_at: now,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("movie_representations")
    .values({
      id: representationId,
      edition_id: editionId,
      slot_key: "1080p",
      quality_profile_id: null,
      root_folder_id: null,
      monitored: 1,
      status: "filled",
      created_at: now,
      updated_at: now,
    })
    .execute();
  return { representationId, targetRef: `movie-representation:${representationId}` };
}

async function attachMissingButRepairableAsset(representationId: string): Promise<string> {
  const now = nowIso();
  const fileAssetId = randomUUID();
  const movieRoot = path.join(tmp, "media", "movies");
  const filePath = path.join(movieRoot, "repairable-gap.mkv");
  mkdirSync(movieRoot, { recursive: true });
  writeFileSync(filePath, "repairable movie bytes");
  const identity = await statIdentity(filePath);
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: fileAssetId,
      path: filePath,
      size_bytes: identity.sizeBytes,
      mtime: identity.mtime,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: now,
      created_at: now,
      updated_at: now,
      device_id: identity.deviceId,
      inode: identity.inode,
      link_count: identity.linkCount,
      quick_hash: await quickHash(filePath),
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("movie_representation_files")
    .values({ representation_id: representationId, file_asset_id: fileAssetId })
    .execute();
  return fileAssetId;
}

async function setObserve(enabled: boolean): Promise<void> {
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: enabled ? "1" : "0", updated_at: now })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value: enabled ? "1" : "0", updated_at: now })
    )
    .execute();
}

async function seedPodcastGap(): Promise<{
  showId: string;
  episodeId: string;
  assetId: string;
  targetRef: string;
}> {
  const now = nowIso();
  const showId = randomUUID();
  const episodeId = randomUUID();
  const assetId = randomUUID();
  const parent = path.join(tmp, "media", "podcasts", "episodes");
  mkdirSync(parent, { recursive: true });
  const assetPath = path.join(parent, "missing.mp3");
  await dbCtx.handle.db
    .insertInto("media_identities")
    .values([
      { id: showId, kind: "podcast-show", created_at: now, updated_at: now } as never,
      { id: episodeId, kind: "podcast-episode", created_at: now, updated_at: now } as never,
    ])
    .execute();
  await dbCtx.handle.db
    .insertInto("podcast_shows")
    .values({
      identity_id: showId,
      title: "API Safety Cast",
      feed_url: "https://example.invalid/safety.xml",
      author: null,
      description: null,
      image_url: null,
      language: null,
      monitored: 1,
      root_folder: null,
      retention_keep_recent: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: assetPath,
      size_bytes: 5,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: now,
      created_at: now,
      updated_at: now,
      device_id: String(statSync(parent).dev),
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("podcast_episodes")
    .values({
      identity_id: episodeId,
      show_identity_id: showId,
      guid: `api-gap-${episodeId}`,
      title: "Lost episode attachment",
      enclosure_url: "https://example.invalid/episode.mp3",
      enclosure_type: "audio/mpeg",
      published_at: now,
      duration_seconds: 12,
      season: null,
      episode: null,
      description: null,
      monitored: 1,
      wanted: 0,
      file_asset_id: assetId,
      created_at: now,
      updated_at: now,
      image_url: null,
      episode_type: null,
      link: null,
      enclosure_length: null,
      chapters_url: null,
      transcript_url: null,
      last_attempt_at: null,
      last_error: null,
      extras: null,
    })
    .execute();
  return { showId, episodeId, assetId, targetRef: `podcast-episode:${episodeId}` };
}

async function seedComicGap(): Promise<{
  seriesId: string;
  issueId: string;
  assetId: string;
  targetRef: string;
}> {
  const now = nowIso();
  const seriesId = randomUUID();
  const issueId = randomUUID();
  const assetId = randomUUID();
  const parent = path.join(tmp, "media", "comics", "issues");
  mkdirSync(parent, { recursive: true });
  await dbCtx.handle.db
    .insertInto("media_identities")
    .values([
      { id: seriesId, kind: "comic-series", created_at: now, updated_at: now } as never,
      { id: issueId, kind: "comic-issue", created_at: now, updated_at: now } as never,
    ])
    .execute();
  await dbCtx.handle.db
    .insertInto("comic_series")
    .values({
      identity_id: seriesId,
      title: "API Safety Comics",
      sort_title: "API Safety Comics",
      publisher: null,
      start_year: null,
      description: null,
      cover_url: null,
      status: "ongoing",
      monitored: 1,
      monitor_new_issues: 1,
      root_folder: null,
      total_issues: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: path.join(parent, "missing.cbz"),
      size_bytes: 5,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: now,
      created_at: now,
      updated_at: now,
      device_id: String(statSync(parent).dev),
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("comic_issues")
    .values({
      identity_id: issueId,
      series_identity_id: seriesId,
      issue_identifier: "1",
      issue_sort_key: "00001",
      issue_number: 1,
      issue_kind: "numbered",
      edition_type: "single",
      title: "Missing issue attachment",
      cover_date: null,
      store_date: null,
      description: null,
      cover_url: null,
      monitored: 1,
      wanted: 0,
      file_asset_id: assetId,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return { seriesId, issueId, assetId, targetRef: `comic-issue:${issueId}` };
}

async function seedBookFormatGap(): Promise<{
  targetId: string;
  assetId: string;
  targetRef: string;
}> {
  const now = nowIso();
  const authorId = randomUUID();
  const workId = randomUUID();
  const editionId = randomUUID();
  const targetId = randomUUID();
  const assetId = randomUUID();
  const parent = path.join(tmp, "media", "books", "Author", "Book");
  mkdirSync(parent, { recursive: true });
  await dbCtx.handle.db
    .insertInto("media_identities")
    .values([
      { id: authorId, kind: "author", created_at: now, updated_at: now } as never,
      { id: workId, kind: "work", created_at: now, updated_at: now } as never,
    ])
    .execute();
  await dbCtx.handle.db
    .insertInto("authors")
    .values({
      identity_id: authorId,
      name: "API Author",
      sort_name: "API Author",
      monitored: 1,
      added_at: now,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("works")
    .values({
      identity_id: workId,
      author_identity_id: authorId,
      title: "API Book",
      series_name: null,
      series_position: null,
      first_published_year: 2026,
      monitored: 1,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("book_editions")
    .values({
      id: editionId,
      work_identity_id: workId,
      isbn: null,
      language: null,
      edition_name: null,
      kind: "ebook",
      narrator: null,
      monitored: 1,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: path.join(parent, "missing.epub"),
      size_bytes: 8,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: now,
      created_at: now,
      updated_at: now,
      device_id: String(statSync(parent).dev),
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("edition_format_assets")
    .values({ edition_id: editionId, file_asset_id: assetId, format: "epub", part_number: null })
    .execute();
  await dbCtx.handle.db
    .insertInto("book_format_targets")
    .values({
      id: targetId,
      work_identity_id: workId,
      edition_id: editionId,
      format: "epub",
      requirement: "required",
      monitored: 1,
      state: "fulfilled",
      fulfilled_asset_id: assetId,
      last_evaluated_at: now,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return { targetId, assetId, targetRef: `book-format-target:${targetId}` };
}

async function seedAudiobookPartGap() {
  const now = nowIso();
  const authorId = randomUUID();
  const workId = randomUUID();
  const editionId = randomUUID();
  const representationId = randomUUID();
  const partId = randomUUID();
  const assetId = randomUUID();
  const parent = path.join(tmp, "media", "audiobooks", "Author", "Book");
  mkdirSync(parent, { recursive: true });
  await dbCtx.handle.db
    .insertInto("media_identities")
    .values([
      { id: authorId, kind: "author", created_at: now, updated_at: now } as never,
      { id: workId, kind: "work", created_at: now, updated_at: now } as never,
      { id: editionId, kind: "audiobook-edition", created_at: now, updated_at: now } as never,
    ])
    .execute();
  await dbCtx.handle.db
    .insertInto("authors")
    .values({
      identity_id: authorId,
      name: "API Author",
      sort_name: "API Author",
      monitored: 1,
      added_at: now,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("works")
    .values({
      identity_id: workId,
      author_identity_id: authorId,
      title: "API Audiobook",
      series_name: null,
      series_position: null,
      first_published_year: 2026,
      monitored: 1,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("audiobook_editions")
    .values({
      identity_id: editionId,
      work_identity_id: workId,
      subtitle: null,
      language: null,
      abridged: null,
      publisher: null,
      publication_date: null,
      isbn: null,
      total_duration_seconds: null,
      expected_part_count: 1,
      quality_profile_id: null,
      monitored: 1,
      manual_locks: "[]",
      created_at: now,
      updated_at: now,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("audiobook_representations")
    .values({
      id: representationId,
      edition_identity_id: editionId,
      kind: "multi-file",
      container: "mp3",
      quality: null,
      source: "acquired",
      total_duration_seconds: null,
      part_count: 1,
      is_default: 1,
      status: "filled",
      provenance: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: path.join(parent, "missing.mp3"),
      size_bytes: 8,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: now,
      created_at: now,
      updated_at: now,
      device_id: String(statSync(parent).dev),
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("audiobook_parts")
    .values({
      id: partId,
      representation_id: representationId,
      disc_number: 1,
      part_number: 1,
      file_asset_id: assetId,
      title: "Part one",
      duration_seconds: 60,
      status: "present",
    })
    .execute();
  return { partId, representationId, assetId, targetRef: `audiobook-part:${partId}` };
}

describe("representation-gap reconciliation API", () => {
  it("requires admin, review and effect permission for one proven Audiobook part gap", async () => {
    const gap = await seedAudiobookPartGap();
    const report = await app.inject({
      method: "GET",
      url: "/api/v1/workbench/representation-gaps?limit=20",
      headers: { cookie: adminCookie },
    });
    expect(report.statusCode, report.body).toBe(200);
    expect(report.json().gaps).toContainEqual(
      expect.objectContaining({
        domain: "audiobook",
        kind: "stale_asset",
        targetRef: gap.targetRef,
        fileAssetId: gap.assetId,
      })
    );
    const forbidden = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: userCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(forbidden.statusCode).toBe(403);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: adminCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      domain: "audiobook",
      targetRef: gap.targetRef,
      beforeStatus: "present",
      afterStatus: "missing",
      representationBeforeStatus: "filled",
      representationAfterStatus: "incomplete",
      mediaBytesMutated: false,
    });
    const request = {
      method: "POST" as const,
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: true,
      },
    };
    expect(
      (await app.inject({ ...request, payload: { ...request.payload, reviewed: false } }))
        .statusCode
    ).toBe(400);
    await setObserve(true);
    const denied = await app.inject(request);
    expect(denied.statusCode).toBe(503);
    expect(denied.json().code).toBe("EFFECT_DENIED");
    await setObserve(false);
    const applied = await app.inject(request);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({
      domain: "audiobook",
      afterStatus: "missing",
      representationAfterStatus: "incomplete",
      mappingsPreserved: 1,
    });
    const part = await dbCtx.handle.db
      .selectFrom("audiobook_parts")
      .select(["status", "file_asset_id"])
      .where("id", "=", gap.partId)
      .executeTakeFirstOrThrow();
    const representation = await dbCtx.handle.db
      .selectFrom("audiobook_representations")
      .select("status")
      .where("id", "=", gap.representationId)
      .executeTakeFirstOrThrow();
    expect(part).toMatchObject({ status: "missing", file_asset_id: gap.assetId });
    expect(representation.status).toBe("incomplete");
  });
  it("requires admin, a review token and effect permission for one proven Book format gap", async () => {
    const gap = await seedBookFormatGap();
    const forbidden = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: userCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(forbidden.statusCode).toBe(403);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: adminCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      domain: "book",
      beforeStatus: "fulfilled",
      afterStatus: "wanted",
      fileAssetId: gap.assetId,
      mediaBytesMutated: false,
    });
    const request = {
      method: "POST" as const,
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: true,
      },
    };
    expect(
      (await app.inject({ ...request, payload: { ...request.payload, reviewed: false } }))
        .statusCode
    ).toBe(400);
    await setObserve(true);
    const denied = await app.inject(request);
    expect(denied.statusCode).toBe(503);
    expect(denied.json().code).toBe("EFFECT_DENIED");
    await setObserve(false);
    const applied = await app.inject(request);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({
      domain: "book",
      afterStatus: "wanted",
      mappingsPreserved: 1,
      mediaBytesMutated: false,
    });
    const target = await dbCtx.handle.db
      .selectFrom("book_format_targets")
      .select(["state", "fulfilled_asset_id"])
      .where("id", "=", gap.targetId)
      .executeTakeFirstOrThrow();
    expect(target).toMatchObject({ state: "wanted", fulfilled_asset_id: null });
    const wanted = await app.inject({
      method: "GET",
      url: "/api/v1/books/wanted",
      headers: { cookie: adminCookie },
    });
    expect(wanted.statusCode, wanted.body).toBe(200);
    expect(wanted.json().wanted).toContainEqual(
      expect.objectContaining({ format: "epub", workTitle: "API Book" })
    );
  });
  it("requires admin and explicit reviewed apply for a proven Podcast attachment gap", async () => {
    const gap = await seedPodcastGap();
    const beforeWanted = await app.inject({
      method: "GET",
      url: `/api/v1/podcasts/${gap.showId}/wanted`,
      headers: { cookie: adminCookie },
    });
    expect(beforeWanted.statusCode, beforeWanted.body).toBe(200);
    expect(beforeWanted.json().wanted).not.toContainEqual(
      expect.objectContaining({ identityId: gap.episodeId })
    );
    const forbidden = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: userCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(forbidden.statusCode).toBe(403);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: adminCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      domain: "podcast",
      targetRef: gap.targetRef,
      mediaBytesMutated: false,
    });
    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: { targetRef: gap.targetRef, evidenceToken: preview.json().evidenceToken },
    });
    expect(invalid.statusCode).toBe(400);
    await setObserve(true);
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: true,
      },
    });
    expect(denied.statusCode).toBe(503);
    expect(denied.json().code).toBe("EFFECT_DENIED");
    await setObserve(false);
    const applied = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: true,
      },
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({
      domain: "podcast",
      afterStatus: "wanted",
      mappingsPreserved: 1,
    });
    const episode = await dbCtx.handle.db
      .selectFrom("podcast_episodes")
      .select(["wanted", "file_asset_id"])
      .where("identity_id", "=", gap.episodeId)
      .executeTakeFirstOrThrow();
    expect(episode).toMatchObject({ wanted: 1, file_asset_id: gap.assetId });
    const wanted = await app.inject({
      method: "GET",
      url: `/api/v1/podcasts/${gap.showId}/wanted`,
      headers: { cookie: adminCookie },
    });
    expect(wanted.statusCode, wanted.body).toBe(200);
    expect(wanted.json().wanted).toContainEqual(
      expect.objectContaining({ identityId: gap.episodeId, fileAssetId: gap.assetId })
    );
    await dbCtx.handle.db
      .updateTable("podcast_shows")
      .set({ monitored: 0 })
      .where("identity_id", "=", gap.showId)
      .execute();
    const unmonitored = await app.inject({
      method: "GET",
      url: `/api/v1/podcasts/${gap.showId}/wanted`,
      headers: { cookie: adminCookie },
    });
    expect(unmonitored.json().wanted).not.toContainEqual(
      expect.objectContaining({ identityId: gap.episodeId })
    );
  });
  it("requires admin review and effect permission for one proven Comic issue gap", async () => {
    const gap = await seedComicGap();
    const beforeWanted = await app.inject({
      method: "GET",
      url: `/api/v1/comics/series/${gap.seriesId}/wanted`,
      headers: { cookie: adminCookie },
    });
    expect(beforeWanted.statusCode, beforeWanted.body).toBe(200);
    expect(beforeWanted.json().wanted).not.toContainEqual(
      expect.objectContaining({ identityId: gap.issueId })
    );
    const forbidden = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: userCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(forbidden.statusCode).toBe(403);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: adminCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      domain: "comic",
      targetRef: gap.targetRef,
      mediaBytesMutated: false,
    });
    await setObserve(true);
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: true,
      },
    });
    expect(denied.statusCode).toBe(503);
    expect(denied.json().code).toBe("EFFECT_DENIED");
    await setObserve(false);
    const applied = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: true,
      },
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({
      domain: "comic",
      afterStatus: "wanted",
      mappingsPreserved: 1,
      mediaBytesMutated: false,
    });
    const issue = await dbCtx.handle.db
      .selectFrom("comic_issues")
      .select(["wanted", "file_asset_id"])
      .where("identity_id", "=", gap.issueId)
      .executeTakeFirstOrThrow();
    expect(issue).toMatchObject({ wanted: 1, file_asset_id: gap.assetId });
    const wanted = await app.inject({
      method: "GET",
      url: `/api/v1/comics/series/${gap.seriesId}/wanted`,
      headers: { cookie: adminCookie },
    });
    expect(wanted.statusCode, wanted.body).toBe(200);
    expect(wanted.json().wanted).toContainEqual(
      expect.objectContaining({ identityId: gap.issueId, fileAssetId: gap.assetId })
    );
    await dbCtx.handle.db
      .updateTable("comic_series")
      .set({ monitored: 0 })
      .where("identity_id", "=", gap.seriesId)
      .execute();
    const unmonitored = await app.inject({
      method: "GET",
      url: `/api/v1/comics/series/${gap.seriesId}/wanted`,
      headers: { cookie: adminCookie },
    });
    expect(unmonitored.json().wanted).not.toContainEqual(
      expect.objectContaining({ identityId: gap.issueId })
    );
  });
  it("refuses reconciliation while the existing Workbench repair is actionable", async () => {
    const gap = await seedMovieGap();
    const fileAssetId = await attachMissingButRepairableAsset(gap.representationId);
    const report = await app.inject({
      method: "GET",
      url: "/api/v1/workbench/representation-gaps?limit=20",
      headers: { cookie: adminCookie },
    });
    expect(report.statusCode, report.body).toBe(200);
    expect(report.json().gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          targetRef: gap.targetRef,
          fileAssetId,
          repair: expect.objectContaining({ actionable: true }),
        }),
      ])
    );

    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: adminCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(denied.statusCode, denied.body).toBe(409);
    expect(denied.body).toContain("REPRESENTATION_GAP_EXISTING_REPAIR");
    expect(
      await dbCtx.handle.db
        .selectFrom("movie_representations")
        .select("status")
        .where("id", "=", gap.representationId)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "filled" });
  });

  it("rechecks Workbench repair priority inside apply when the file returns after preview", async () => {
    const gap = await seedMovieGap();
    await attachMissingButRepairableAsset(gap.representationId);
    const filePath = path.join(tmp, "media", "movies", "repairable-gap.mkv");
    const hiddenPath = path.join(tmp, "repairable-gap.hidden");
    renameSync(filePath, hiddenPath);

    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: adminCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(preview.statusCode, preview.body).toBe(200);

    // Moving the same physical file back preserves the stored inode, mtime, size and content hash.
    // The database evidence token is therefore still current, but Restore/Rebuild is now the safer
    // path and must win when apply rebuilds evidence inside its serialized transaction.
    renameSync(hiddenPath, filePath);
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: true,
      },
    });
    expect(denied.statusCode, denied.body).toBe(409);
    expect(denied.body).toContain("REPRESENTATION_GAP_EXISTING_REPAIR");
    expect(
      await dbCtx.handle.db
        .selectFrom("movie_representations")
        .select("status")
        .where("id", "=", gap.representationId)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "filled" });
  });

  it("requires admin and applies only an explicit reviewed evidence token", async () => {
    const gap = await seedMovieGap();
    for (const [headers, expected] of [
      [{}, 401],
      [{ cookie: userCookie }, 403],
    ] as const) {
      const denied = await app.inject({
        method: "POST",
        url: "/api/v1/workbench/representation-gaps/preview",
        headers,
        payload: { targetRef: gap.targetRef },
      });
      expect(denied.statusCode, denied.body).toBe(expected);
    }

    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: adminCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      status: "ready",
      targetRef: gap.targetRef,
      representationStatus: "filled",
      mappingCount: 0,
      mediaBytesMutated: false,
    });

    const unreviewed = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: false,
      },
    });
    expect(unreviewed.statusCode, unreviewed.body).toBe(400);

    const applied = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: true,
      },
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({
      status: "reconciled",
      beforeStatus: "filled",
      afterStatus: "wanted",
      mappingsPreserved: 0,
      mediaBytesMutated: false,
    });
    expect(
      await dbCtx.handle.db
        .selectFrom("movie_representations")
        .select("status")
        .where("id", "=", gap.representationId)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "wanted" });
    expect(
      await dbCtx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "workbench.representation_gap.reconciled")
        .execute()
    ).toHaveLength(1);
  });

  it("keeps preview available in Observe while apply is centrally denied without mutation", async () => {
    const gap = await seedMovieGap();
    await setObserve(true);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/preview",
      headers: { cookie: adminCookie },
      payload: { targetRef: gap.targetRef },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/workbench/representation-gaps/apply",
      headers: { cookie: adminCookie },
      payload: {
        targetRef: gap.targetRef,
        evidenceToken: preview.json().evidenceToken,
        reviewed: true,
      },
    });
    expect(denied.statusCode, denied.body).toBe(503);
    expect(denied.json().code).toBe("EFFECT_DENIED");
    expect(
      await dbCtx.handle.db
        .selectFrom("movie_representations")
        .select("status")
        .where("id", "=", gap.representationId)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "filled" });
    expect(
      await dbCtx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "workbench.representation_gap.reconciled")
        .execute()
    ).toEqual([]);
  });
});

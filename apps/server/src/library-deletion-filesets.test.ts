import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { libraryDeletionReviewSchema } from "@mediarr/contracts";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, IdentityRepository, MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Master TODO 135/136/138/234 — reviewed file-set deletion for multi-file library entries. */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

async function setMode(mode: string) {
  const db = dbCtx.handle.db;
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.mode", value: mode, updated_at: nowIso() })
    .onConflict((c) => c.column("key").doUpdateSet({ value: mode, updated_at: nowIso() }))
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

async function seedAlbum() {
  const music = new MusicRepository(dbCtx.handle.db);
  const artist = await music.createArtist({ name: `Artist ${randomUUID().slice(0, 6)}` });
  const title = `Album ${randomUUID().slice(0, 6)}`;
  const album = await music.addAlbum(artist, {
    title,
    tracks: [
      { disc: 1, track: 1, title: "One" },
      { disc: 1, track: 2, title: "Two" },
    ],
  });
  const files = [await asset("01.flac", "one-bytes"), await asset("02.flac", "two-bytes")];
  await music.mapFileToTracks(files[0]!.id, [album.trackIds[0]!]);
  await music.mapFileToTracks(files[1]!.id, [album.trackIds[1]!]);
  return { albumId: album.albumId, title, files, trackIds: album.trackIds };
}

async function seedGame() {
  const db = dbCtx.handle.db;
  const platformId = randomUUID();
  await db
    .insertInto("game_platforms")
    .values({ id: platformId, name: `SNES ${platformId.slice(0, 6)}`, maker: null })
    .execute();
  const gameId = await new IdentityRepository(db).create("game");
  const title = `Game ${randomUUID().slice(0, 6)}`;
  await db
    .insertInto("games")
    .values({ identity_id: gameId, platform_id: platformId, title, monitored: 1 })
    .execute();
  const file = await asset("rom.sfc", "rom-bytes");
  await db
    .insertInto("game_editions")
    .values({
      id: randomUUID(),
      game_identity_id: gameId,
      region: null,
      revision: null,
      disc_number: null,
      file_asset_id: file.id,
      directory_path: null,
      directory_size_bytes: null,
    })
    .execute();
  return { gameId, title, file };
}

async function seedBook() {
  const books = new BookRepository(dbCtx.handle.db);
  const author = await books.createAuthor({ name: `Author ${randomUUID().slice(0, 6)}` });
  const title = `Work ${randomUUID().slice(0, 6)}`;
  const workId = await books.addWork(author, { title });
  const editionId = await books.addEdition(workId, { kind: "ebook" });
  const file = await asset("book.epub", "epub-bytes");
  await books.attachFormatAsset(editionId, file.id, "epub");
  return { workId, editionId, title, file };
}

async function seedAudiobook(workId: string) {
  const db = dbCtx.handle.db;
  const editionId = await new IdentityRepository(db).create("audiobook-edition");
  const now = nowIso();
  await db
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
  const representationId = randomUUID();
  await db
    .insertInto("audiobook_representations")
    .values({
      id: representationId,
      edition_identity_id: editionId,
      kind: "single-file",
      container: "m4b",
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
  const file = await asset("book.m4b", "m4b-bytes");
  await db
    .insertInto("audiobook_parts")
    .values({
      id: randomUUID(),
      representation_id: representationId,
      disc_number: null,
      part_number: 1,
      file_asset_id: file.id,
      title: null,
      duration_seconds: null,
      status: "present",
    })
    .execute();
  return { editionId, file };
}

const review = async (base: string) => {
  const response = await app.inject({
    url: `/api/v1/${base}/deletion-review`,
    headers: { cookie },
  });
  expect(response.statusCode, response.body).toBe(200);
  return libraryDeletionReviewSchema.parse(response.json());
};
const confirm = (
  base: string,
  current: Awaited<ReturnType<typeof review>>,
  mode: string,
  extra: Record<string, unknown> = {}
) =>
  app.inject({
    method: "POST",
    url: `/api/v1/${base}/deletion`,
    headers: { cookie },
    payload: {
      version: 1,
      mode,
      expectedRevision: current.revision,
      reviewToken: current.reviewToken,
      ...extra,
    },
  });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-libdel-sets-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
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

describe("file-set deletion intents", () => {
  it("recycles an album's files, stops monitoring and records a tombstone", async () => {
    await setMode("normal");
    const { albumId, files, trackIds } = await seedAlbum();
    const current = await review(`music/albums/${albumId}`);
    expect(current.files.count).toBe(2);
    const response = await confirm(`music/albums/${albumId}`, current, "files_unmonitor");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "removed",
      filesRecycled: 2,
      entryRemoved: false,
      monitored: false,
      tombstoneRecorded: true,
    });
    expect(files.some((file) => existsSync(file.filePath))).toBe(false);
    const db = dbCtx.handle.db;
    const mappings = await db
      .selectFrom("track_file_mappings")
      .select("file_asset_id")
      .where("track_id", "in", trackIds)
      .execute();
    expect(mappings).toEqual([]);
    expect((await review(`music/albums/${albumId}`)).files.count).toBe(0);
  });

  it("removes an album entry, but not while a Soulseek transfer for it is active", async () => {
    await setMode("normal");
    const { albumId, title, files, trackIds } = await seedAlbum();
    const db = dbCtx.handle.db;
    const transferId = randomUUID();
    await db
      .insertInto("soulseek_transfers")
      .values({
        id: transferId,
        resource_ref: `album:${albumId}`,
        album_identity_id: albumId,
        snapshot_id: null,
        username: "peer",
        candidate: "{}",
        state: "downloading",
        completed_path: null,
        error: null,
        correlation_id: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    const blocked = await review(`music/albums/${albumId}`);
    const removal = blocked.modes.find((m) => m.mode === "remove_delete_files");
    expect(removal).toMatchObject({ available: false });
    expect(removal?.reason).toMatch(/Soulseek transfer/);

    await db
      .updateTable("soulseek_transfers")
      .set({ state: "failed" })
      .where("id", "=", transferId)
      .execute();
    const current = await review(`music/albums/${albumId}`);
    const response = await confirm(`music/albums/${albumId}`, current, "remove_keep_files", {
      confirmationTitle: title,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "removed",
      entryRemoved: true,
      filesRecycled: 0,
    });
    // the files stay on disk, the album, its editions and tracks are gone
    expect(files.every((file) => existsSync(file.filePath))).toBe(true);
    expect(
      await db
        .selectFrom("album_groups")
        .select("identity_id")
        .where("identity_id", "=", albumId)
        .execute()
    ).toEqual([]);
    expect(
      await db.selectFrom("tracks").select("id").where("id", "in", trackIds).execute()
    ).toEqual([]);
  });

  it("refuses an album file that another album also uses", async () => {
    await setMode("normal");
    const first = await seedAlbum();
    const second = await seedAlbum();
    // the second album's first track shares the first album's file
    await new MusicRepository(dbCtx.handle.db).mapFileToTracks(first.files[0]!.id, [
      second.trackIds[0]!,
    ]);
    const response = await confirm(
      `music/albums/${first.albumId}`,
      await review(`music/albums/${first.albumId}`),
      "files_keep_monitoring"
    );
    expect(response.json()).toMatchObject({ status: "reconciliation_required", filesRecycled: 0 });
    expect(first.files.every((file) => existsSync(file.filePath))).toBe(true);
  });

  it("removes a game with its file only after the typed title", async () => {
    await setMode("normal");
    const { gameId, title, file } = await seedGame();
    const current = await review(`games/${gameId}`);
    expect(current.modes.find((m) => m.mode === "remove_delete_files")?.available).toBe(true);
    expect((await confirm(`games/${gameId}`, current, "remove_delete_files")).statusCode).toBe(409);
    const response = await confirm(`games/${gameId}`, current, "remove_delete_files", {
      confirmationTitle: title,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "removed",
      entryRemoved: true,
      filesRecycled: 1,
    });
    expect(existsSync(file.filePath)).toBe(false);
    const db = dbCtx.handle.db;
    expect(
      await db.selectFrom("games").select("identity_id").where("identity_id", "=", gameId).execute()
    ).toEqual([]);
  });

  it("removes a book Work with its files, but not while it still has audiobook editions", async () => {
    await setMode("normal");
    const { workId, editionId, title, file } = await seedBook();
    const audiobook = await seedAudiobook(workId);
    const blocked = await review(`books/works/${workId}`);
    expect(blocked.modes.find((m) => m.mode === "remove_delete_files")?.available).toBe(false);
    const refused = await confirm(`books/works/${workId}`, blocked, "remove_delete_files", {
      confirmationTitle: title,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toMatch(/audiobook editions/);
    expect(existsSync(file.filePath)).toBe(true);

    // removing the audiobook edition first (its desired rendition goes with it) unblocks the Work
    const db = dbCtx.handle.db;
    const abReview = await review(`audiobooks/${audiobook.editionId}`);
    expect(abReview.modes.find((m) => m.mode === "remove_delete_files")?.available).toBe(true);
    const abTitle = abReview.title;
    const abResponse = await confirm(
      `audiobooks/${audiobook.editionId}`,
      abReview,
      "remove_delete_files",
      { confirmationTitle: abTitle }
    );
    expect(abResponse.statusCode, abResponse.body).toBe(200);
    expect(abResponse.json()).toMatchObject({ status: "removed", entryRemoved: true });
    expect(existsSync(audiobook.file.filePath)).toBe(false);
    expect(
      await db
        .selectFrom("audiobook_editions")
        .select("identity_id")
        .where("identity_id", "=", audiobook.editionId)
        .execute()
    ).toEqual([]);

    const current = await review(`books/works/${workId}`);
    expect(current.modes.find((m) => m.mode === "remove_delete_files")?.available).toBe(true);
    const response = await confirm(`books/works/${workId}`, current, "remove_delete_files", {
      confirmationTitle: title,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "removed",
      entryRemoved: true,
      filesRecycled: 1,
    });
    expect(existsSync(file.filePath)).toBe(false);
    expect(
      await db.selectFrom("works").select("identity_id").where("identity_id", "=", workId).execute()
    ).toEqual([]);
    expect(
      await db.selectFrom("book_editions").select("id").where("id", "=", editionId).execute()
    ).toEqual([]);
  });

  it("refuses to remove a Work while a book import is still pending", async () => {
    await setMode("normal");
    const { workId, editionId, title, file } = await seedBook();
    // the import starts after the operator opened the review: the confirm re-checks it
    const current = await review(`books/works/${workId}`);
    const planId = randomUUID();
    await dbCtx.handle.db
      .insertInto("import_plans")
      .values({
        id: planId,
        status: "executing",
        plan: "{}",
        correlation_id: randomUUID(),
        created_at: nowIso(),
        updated_at: nowIso(),
        completed_at: null,
        error: null,
        op_count: 0,
      })
      .execute();
    await dbCtx.handle.db
      .insertInto("book_import_fulfillments")
      .values({
        plan_id: planId,
        edition_id: editionId,
        format: "epub",
        payload: "{}",
        materialized_root: null,
        status: "pending",
        file_asset_id: null,
        created_at: nowIso(),
        completed_at: null,
      })
      .execute();
    const response = await confirm(`books/works/${workId}`, current, "remove_delete_files", {
      confirmationTitle: title,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().message).toMatch(/review the deletion again/);
    const fresh = await review(`books/works/${workId}`);
    const removal = fresh.modes.find((m) => m.mode === "remove_delete_files");
    expect(removal).toMatchObject({ available: false });
    expect(removal?.reason).toMatch(/still in progress/);
    expect(existsSync(file.filePath)).toBe(true);
    // deleting only the files is still possible
    const files = await confirm(
      `books/works/${workId}`,
      await review(`books/works/${workId}`),
      "files_keep_monitoring"
    );
    expect(files.json()).toMatchObject({ status: "removed", entryRemoved: false });
  });

  it("plans only in Safe Mode", async () => {
    await setMode("safe");
    const { gameId, file } = await seedGame();
    const response = await confirm(
      `games/${gameId}`,
      await review(`games/${gameId}`),
      "files_keep_monitoring"
    );
    expect(response.json()).toMatchObject({ status: "plan_only", filesRecycled: 0 });
    expect(existsSync(file.filePath)).toBe(true);
    await setMode("normal");
  });
});

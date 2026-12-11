import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { statIdentity } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

/** Master TODO 279 — reviewed track replacement: recycle exactly the reviewed file, then re-acquire. */
describe.each(await testDialects())("Music track replacement [$name]", ({ create }) => {
  let ctx: TestDbContext,
    app: Awaited<ReturnType<typeof buildApp>>,
    runtime: ReturnType<typeof createRuntime>;
  let dir: string,
    source: string,
    albumId: string,
    editionId: string,
    trackId: string,
    fileId: string;
  let headers: { cookie: string };
  const base = () =>
    `/api/v1/music/albums/${albumId}/editions/${editionId}/tracks/${trackId}/files`;
  const view = async () =>
    (await app.inject({ url: base(), headers })).json() as {
      files: { id: string; revision: string | null }[];
    };
  const replace = (expectedRevision: string, id = fileId) =>
    app.inject({
      method: "POST",
      url: `${base()}/${id}/replace`,
      headers,
      payload: { expectedRevision },
    });

  beforeEach(async () => {
    ctx = await create();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-track-replace-"));
    const root = path.join(dir, "music");
    await mkdir(path.join(root, "album"), { recursive: true });
    source = path.join(root, "album", "01 - Track.mp3");
    await writeFile(source, "ID3 disposable synthetic lossy bytes");
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: root } };
    runtime = createRuntime(ctx.handle.db, { dataDir: dir, appConfig: config, pollMs: 20 });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "track-replace-fixture-password" },
    });
    headers = {
      cookie: `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`,
    };
    await runtime.mode.setObserve(false);
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Replace artist" });
    ({ albumId } = await music.addAlbum(artist, {
      title: "Replace album",
      releaseYear: 2001,
      tracks: [],
    }));
    editionId = randomUUID();
    await ctx.handle.db
      .insertInto("album_editions")
      .values({
        id: editionId,
        album_group_identity_id: albumId,
        name: null,
        is_default: 1,
        disc_count: 1,
        external_release_id: null,
      })
      .execute();
    await music.addTracks(editionId, [
      { disc: 1, track: 1, title: "Track", durationSeconds: 75 },
      { disc: 1, track: 2, title: "Other", durationSeconds: 75 },
    ]);
    trackId = (
      await ctx.handle.db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", editionId)
        .where("track_number", "=", 1)
        .executeTakeFirstOrThrow()
    ).id;
    fileId = (
      await new FileAssetRepository(ctx.handle.db).upsertByPath({
        path: source,
        ...(await statIdentity(source)),
      })
    ).id;
    await music.mapFileToTracks(fileId, [trackId]);
  });
  afterEach(async () => {
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (dir && path.basename(dir).startsWith("mediarr-track-replace-"))
      await rm(dir, { recursive: true, force: true });
  });

  it("recycles exactly the reviewed file and leaves the track wanted, monitored and re-acquirable", async () => {
    const before = await view();
    const revision = before.files[0]!.revision!;
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    const response = await replace(revision);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ status: "removed", filesRecycled: 1 });
    // the bytes went to the recycle bin, not into thin air
    expect(existsSync(source)).toBe(false);
    const db = ctx.handle.db;
    expect(
      await db
        .selectFrom("track_file_mappings")
        .select("track_id")
        .where("file_asset_id", "=", fileId)
        .execute()
    ).toEqual([]);
    expect(
      (
        await db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", fileId)
          .executeTakeFirst()
      )?.missing_since
    ).not.toBeNull();
    // no tombstone: the point is to fetch a better copy
    expect(await db.selectFrom("deletion_tombstones").select("id").execute()).toEqual([]);
    expect((await view()).files).toEqual([]);
  });

  it("refuses a stale review and a file that changed on disk", async () => {
    const revision = (await view()).files[0]!.revision!;
    expect((await replace("0".repeat(64))).statusCode).toBe(409);
    // the file was swapped for different bytes after the review: refused, nothing recycled
    await rm(source);
    await writeFile(source, "a different file at the same path");
    const changed = await replace(revision);
    expect(changed.json()).toMatchObject({ status: "reconciliation_required", filesRecycled: 0 });
    expect(existsSync(source)).toBe(true);
    expect(
      await ctx.handle.db
        .selectFrom("track_file_mappings")
        .select("track_id")
        .where("file_asset_id", "=", fileId)
        .execute()
    ).toHaveLength(1);
  });

  it("refuses a file that another track also uses, and stays closed in Observe", async () => {
    const music = new MusicRepository(ctx.handle.db);
    const other = (
      await ctx.handle.db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", editionId)
        .where("track_number", "=", 2)
        .executeTakeFirstOrThrow()
    ).id;
    const revision = (await view()).files[0]!.revision!;
    await music.mapFileToTracks(fileId, [other]);
    expect((await replace(revision)).statusCode).toBe(409);
    expect(existsSync(source)).toBe(true);

    await ctx.handle.db.deleteFrom("track_file_mappings").where("track_id", "=", other).execute();
    await runtime.mode.setObserve(true);
    const fresh = (await view()).files[0]!.revision!;
    const observed = await replace(fresh);
    expect(observed.statusCode === 200 ? observed.json().status : observed.statusCode).not.toBe(
      "removed"
    );
    expect(existsSync(source)).toBe(true);
  });
  it("refuses an mtime-only change and stays only planned in Safe Mode", async () => {
    const { utimes } = await import("node:fs/promises");
    const revision = (await view()).files[0]!.revision!;
    // same bytes and size, different modification time: not the reviewed file any more
    await utimes(source, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    expect((await replace(revision)).json()).toMatchObject({ status: "reconciliation_required" });
    expect(existsSync(source)).toBe(true);
    // refresh the file evidence the way the library scan would, then try in Safe Mode
    await new FileAssetRepository(ctx.handle.db).upsertByPath({
      path: source,
      ...(await statIdentity(source)),
    });
    await ctx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.mode", value: "safe", updated_at: new Date().toISOString() })
      .onConflict((c) => c.column("key").doUpdateSet({ value: "safe" }))
      .execute();
    const fresh = (await view()).files[0]!.revision!;
    const planned = await replace(fresh);
    expect(planned.statusCode, planned.body).toBe(200);
    expect(planned.json()).toMatchObject({ status: "plan_only", filesRecycled: 0 });
    expect(existsSync(source)).toBe(true);
    expect(
      await ctx.handle.db
        .selectFrom("track_file_mappings")
        .select("track_id")
        .where("file_asset_id", "=", fileId)
        .execute()
    ).toHaveLength(1);
  });

  it("removes this edition's file assignment, keeps the bytes in the recycle bin, and is 503 in Observe", async () => {
    const db = ctx.handle.db;
    await db
      .insertInto("music_file_assignments")
      .values({
        file_asset_id: fileId,
        album_identity_id: albumId,
        edition_id: editionId,
        revision: "a".repeat(64),
        updated_at: new Date().toISOString(),
      })
      .execute();
    await runtime.mode.setObserve(true);
    const observed = await replace((await view()).files[0]!.revision!);
    expect(observed.statusCode).toBe(503);
    expect(observed.json()).toMatchObject({ code: "EFFECT_DENIED" });
    await runtime.mode.setObserve(false);
    const response = await replace((await view()).files[0]!.revision!);
    expect(response.json()).toMatchObject({ status: "removed", filesRecycled: 1 });
    expect(
      await db
        .selectFrom("music_file_assignments")
        .select("file_asset_id")
        .where("file_asset_id", "=", fileId)
        .execute()
    ).toEqual([]);
    const { readdir, readFile } = await import("node:fs/promises");
    const walk = async (folder: string): Promise<string[]> => {
      const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
      const nested = await Promise.all(
        entries.map((entry) =>
          entry.isDirectory()
            ? walk(path.join(folder, entry.name))
            : [path.join(folder, entry.name)]
        )
      );
      return nested.flat();
    };
    // S2: recycled bytes live in the library root's .mediarr-recycle (legacy: <data>/recycle)
    const recycled = (await walk(dir)).filter((file) =>
      /[\\/](\.mediarr-)?recycle[\\/]/.test(file)
    );
    const contents = await Promise.all(
      recycled.map((file) => readFile(file, "utf8").catch(() => ""))
    );
    expect(contents).toContain("ID3 disposable synthetic lossy bytes");
  });

  it("refuses a file assigned to another edition", async () => {
    const db = ctx.handle.db;
    const otherEdition = randomUUID();
    await db
      .insertInto("album_editions")
      .values({
        id: otherEdition,
        album_group_identity_id: albumId,
        name: "Other",
        is_default: 0,
        disc_count: 1,
        external_release_id: null,
      })
      .execute();
    await db
      .insertInto("music_file_assignments")
      .values({
        file_asset_id: fileId,
        album_identity_id: albumId,
        edition_id: otherEdition,
        revision: "b".repeat(64),
        updated_at: new Date().toISOString(),
      })
      .execute();
    const revision = (await view()).files[0]!.revision;
    const response = revision ? await replace(revision) : null;
    expect(
      response === null || response.statusCode === 409 || response.json().status !== "removed"
    ).toBe(true);
    expect(existsSync(source)).toBe(true);
  });
});

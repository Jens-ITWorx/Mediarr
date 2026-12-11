import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { releaseGroupOverrides } from "./services/fileReleaseGroupOverride.js";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

const asset = async (name: string, quality: string | null) => {
  const id = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: path.join(tmp, name),
      size_bytes: 1,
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
      import_quality: quality,
      post_processing_until: null,
    })
    .execute();
  return id;
};
const call = (method: "GET" | "PUT" | "DELETE", id: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/api/v1/library/files/${id}/quality`,
    headers: { cookie },
    ...(payload ? { payload: payload as never } : {}),
  });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-quality-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("file quality override", () => {
  it("corrects, audits and restores an imported file's quality, gated by the runtime mode", async () => {
    const db = dbCtx.handle.db;
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Quality Fixture", year: 2001 });
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    const file = await asset("Quality.Fixture.2001.720p.WEB-DL.mkv", "WEBDL-720p");
    await movies.attachFile(edition.id, file);

    const read = await call("GET", file);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({ effectiveQuality: "WEBDL-720p", override: null });

    await runtime.mode.setObserve(true);
    const denied = await call("PUT", file, {
      quality: "Bluray-1080p",
      reason: "It is the Blu-ray",
    });
    expect(denied.statusCode).toBe(503);
    await runtime.mode.setObserve(false);

    expect((await call("PUT", file, { quality: "Nope", reason: "x" })).statusCode).toBe(400);
    const set = await call("PUT", file, { quality: "Bluray-1080p", reason: "It is the Blu-ray" });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toMatchObject({
      effectiveQuality: "Bluray-1080p",
      override: { quality: "Bluray-1080p", originalQuality: "WEBDL-720p" },
    });
    // A second correction keeps the original import value.
    await call("PUT", file, { quality: "Remux-1080p", reason: "Actually a remux" });
    const cleared = await call("DELETE", file);
    expect(cleared.json()).toMatchObject({ effectiveQuality: "WEBDL-720p", override: null });
    const events = await db
      .selectFrom("events")
      .select("type")
      .where("resource_ref", "=", `file:${file}`)
      .execute();
    expect(events.map((e) => e.type).sort()).toEqual([
      "file.quality_overridden",
      "file.quality_overridden",
      "file.quality_override_cleared",
    ]);

    // A same-path re-import (upgrade) after a correction makes it stale: restore keeps the import.
    await call("PUT", file, { quality: "Bluray-1080p", reason: "It is the Blu-ray" });
    await db
      .updateTable("file_assets")
      .set({ import_quality: "Bluray-2160p" })
      .where("id", "=", file)
      .execute();
    expect((await call("GET", file)).json()).toMatchObject({
      effectiveQuality: "Bluray-2160p",
      override: null,
    });
    const restored = await call("DELETE", file);
    expect(restored.json()).toMatchObject({ effectiveQuality: "Bluray-2160p", override: null });

    // A new import of the same path supersedes a live correction.
    await call("PUT", file, { quality: "Bluray-1080p", reason: "It is the Blu-ray" });
    const current = await db
      .selectFrom("file_assets")
      .select(["path"])
      .where("id", "=", file)
      .executeTakeFirstOrThrow();
    await new FileAssetRepository(db).upsertByPath({
      path: current.path,
      sizeBytes: 2,
      importQuality: "Bluray-1080p",
    });
    expect(
      await db
        .selectFrom("file_quality_overrides")
        .select("file_asset_id")
        .where("file_asset_id", "=", file)
        .execute()
    ).toEqual([]);

    const unlinked = await asset("loose.mkv", null);
    expect((await call("GET", unlinked)).statusCode).toBe(400);
    expect((await call("DELETE", file)).statusCode).toBe(409);
  });
  it("corrects a file's release group bound to its bytes, gated and audited", async () => {
    const db = dbCtx.handle.db;
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Group Fixture", year: 2002 });
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    const file = await asset("Group.Fixture.2002.1080p.BluRay-WRONG.mkv", "Bluray-1080p");
    await movies.attachFile(edition.id, file);
    const url = `/api/v1/library/files/${file}/release-group`;
    const put0 = await app.inject({
      method: "PUT",
      url,
      headers: { cookie },
      payload: { releaseGroup: "RIGHT", reason: "Checked the NFO" },
    });
    expect(put0.statusCode).toBe(409); // no inode or hash yet: cannot bind to the bytes
    await db
      .updateTable("file_assets")
      .set({ device_id: "1", inode: "42" })
      .where("id", "=", file)
      .execute();
    const put = (payload: unknown) =>
      app.inject({ method: "PUT", url, headers: { cookie }, payload: payload as never });
    expect((await put({ releaseGroup: "bad/group", reason: "slash" })).statusCode).toBe(400);
    await runtime.mode.setObserve(true);
    expect((await put({ releaseGroup: "RIGHT", reason: "Checked the NFO" })).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const set = await put({ releaseGroup: "RIGHT", reason: "Checked the NFO" });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().override).toMatchObject({ releaseGroup: "RIGHT" });
    const live = await releaseGroupOverrides(db, [
      await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", file)
        .executeTakeFirstOrThrow(),
    ]);
    expect(live.live.get(file)).toBe("RIGHT");
    // New bytes at the same path (different size) never inherit the correction.
    await db.updateTable("file_assets").set({ size_bytes: 99 }).where("id", "=", file).execute();
    expect((await app.inject({ url, headers: { cookie } })).json().override).toBeNull();
    expect((await app.inject({ method: "DELETE", url, headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url, headers: { cookie } })).statusCode).toBe(409);
  });
});

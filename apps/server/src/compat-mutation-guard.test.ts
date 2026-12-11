import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { numericIdFor } from "./services/compat.js";

/**
 * C1/B6 — the Servarr compatibility routes MUST cross the same guarded command boundary as
 * first-party routes. These acceptance tests prove that Safe Mode / Paused / Drain / deny-all
 * actually suppress the compat mutations (no filesystem side effect, no acquisition enqueue),
 * because the compat route calls `runtime.commands.*` rather than touching infrastructure directly.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let radarrKey: string;

async function issueToken(scopes: string[]): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/v1/tokens", headers: { cookie }, payload: { name: `t-${randomUUID()}`, scopes } });
  return res.json().token as string;
}

/** Creates a movie with one on-disk file; returns its compat numeric id and the file path. */
async function makeMovieWithFile(title: string): Promise<{ compatId: number; filePath: string; identityId: string }> {
  const movies = new MovieRepository(dbCtx.handle.db);
  const identityId = await movies.create({ title, year: 2020 });
  const editionId = (await movies.get(identityId))!.editions[0]!.id;
  const filePath = path.join(tmp, "library", `${title}.mkv`);
  writeFileSync(filePath, Buffer.from(`bytes-${title}`));
  const assetId = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db.insertInto("file_assets").values({ id: assetId, path: filePath, size_bytes: 10, mtime: null, media_info: null, discovered_at: now, verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, post_processing_until: null }).execute();
  await movies.attachFile(editionId, assetId);
  const compatId = await numericIdFor(dbCtx.handle.db, `movie:${identityId}`);
  return { compatId, filePath, identityId };
}

async function setMode(mode: string): Promise<void> {
  await runtime.mode.set(mode as never);
}
async function setDenyAll(on: boolean): Promise<void> {
  const now = nowIso();
  const exists = await dbCtx.handle.db.selectFrom("app_settings").select("key").where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
  if (exists) await dbCtx.handle.db.updateTable("app_settings").set({ value: on ? "1" : "0", updated_at: now }).where("key", "=", "runtime.denyAllSideEffects").execute();
  else await dbCtx.handle.db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: now }).execute();
}
const searchJobs = () => dbCtx.handle.db.selectFrom("jobs").selectAll().where("type", "=", "acquire.search").execute();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-cmg-"));
  mkdirSync(path.join(tmp, "library"), { recursive: true });
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  radarrKey = await issueToken(["compat:radarr"]);
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  await setMode("normal");
  await setDenyAll(false);
  await dbCtx.handle.db.deleteFrom("jobs").where("type", "=", "acquire.search").execute();
});

describe("compat delete crosses the mutation guard (C1)", () => {
  it("Safe Mode: DELETE ?deleteFiles=true does NOT recycle the file (plan-only)", async () => {
    const { compatId, filePath, identityId } = await makeMovieWithFile("Sicario");
    await setMode("safe");
    const res = await app.inject({ method: "DELETE", url: `/compat/radarr/api/v3/movie/${compatId}?deleteFiles=true`, headers: { "x-api-key": radarrKey } });
    expect(res.statusCode).toBe(200);
    expect(existsSync(filePath)).toBe(true); // NO filesystem mutation in Safe Mode
    // the whole destructive op was plan-only → the movie entity is kept too
    const movie = await dbCtx.handle.db.selectFrom("movies").selectAll().where("identity_id", "=", identityId).executeTakeFirst();
    expect(movie).toBeTruthy();
    // recycle bin is empty
    expect((await dbCtx.handle.db.selectFrom("recycle_items").selectAll().execute()).length).toBe(0);
  });

  it("Normal mode: DELETE ?deleteFiles=true recycles the file and removes the movie", async () => {
    const { compatId, filePath, identityId } = await makeMovieWithFile("Arrival");
    const res = await app.inject({ method: "DELETE", url: `/compat/radarr/api/v3/movie/${compatId}?deleteFiles=true`, headers: { "x-api-key": radarrKey } });
    expect(res.statusCode).toBe(200);
    expect(existsSync(filePath)).toBe(false); // recycled
    expect((await dbCtx.handle.db.selectFrom("recycle_items").selectAll().execute()).length).toBe(1);
    expect(await dbCtx.handle.db.selectFrom("movies").selectAll().where("identity_id", "=", identityId).executeTakeFirst()).toBeUndefined();
    expect(
      await dbCtx.handle.db
        .selectFrom("deletion_tombstones")
        .select(["resource_ref", "identity_id", "title", "year", "reason", "blocks_reacquire"])
        .where("resource_ref", "=", `movie:${identityId}`)
        .where("cleared_at", "is", null)
        .executeTakeFirst()
    ).toMatchObject({ resource_ref: `movie:${identityId}`, identity_id: identityId, title: "Arrival", year: 2020, reason: "operator_deleted", blocks_reacquire: 1 });
    const retry = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/command",
      headers: { "x-api-key": radarrKey },
      payload: { name: "MoviesSearch", movieIds: [compatId] },
    });
    expect(retry.statusCode).toBe(201);
    expect(await searchJobs()).toHaveLength(0);
  });

  it("deny-all profile: DELETE ?deleteFiles=true is refused (503) and mutates nothing on disk", async () => {
    const { compatId, filePath } = await makeMovieWithFile("Prisoners");
    await setDenyAll(true);
    const res = await app.inject({ method: "DELETE", url: `/compat/radarr/api/v3/movie/${compatId}?deleteFiles=true`, headers: { "x-api-key": radarrKey } });
    // V3-C1: the central route-level effect gate now rejects the side-effecting request outright
    // (default-closed) instead of accepting it and silently withholding the effect.
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("EFFECT_DENIED");
    expect(existsSync(filePath)).toBe(true); // no side effect — the file is untouched
  });
});

describe("compat search crosses the mutation guard (C1)", () => {
  it("Paused: MoviesSearch command enqueues NO acquisition", async () => {
    const { compatId } = await makeMovieWithFile("Dunkirk");
    await setMode("paused");
    const res = await app.inject({ method: "POST", url: "/compat/radarr/api/v3/command", headers: { "x-api-key": radarrKey }, payload: { name: "MoviesSearch", movieIds: [compatId] } });
    expect(res.statusCode).toBeLessThan(500);
    expect(await searchJobs()).toHaveLength(0); // no acquisition enqueued in Paused
  });

  it("Drain: MoviesSearch command enqueues NO acquisition", async () => {
    const { compatId } = await makeMovieWithFile("Tenet");
    await setMode("drain");
    await app.inject({ method: "POST", url: "/compat/radarr/api/v3/command", headers: { "x-api-key": radarrKey }, payload: { name: "MoviesSearch", movieIds: [compatId] } });
    expect(await searchJobs()).toHaveLength(0);
  });

  it("Normal: MoviesSearch command DOES enqueue an acquisition", async () => {
    const { compatId } = await makeMovieWithFile("Interstellar");
    await app.inject({ method: "POST", url: "/compat/radarr/api/v3/command", headers: { "x-api-key": radarrKey }, payload: { name: "MoviesSearch", movieIds: [compatId] } });
    expect((await searchJobs()).length).toBeGreaterThanOrEqual(1);
  });
});

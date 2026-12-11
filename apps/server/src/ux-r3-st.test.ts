import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { pureLanguageFormat } from "./routes/studio.js";

/** ST066 (list origin on a title) and ST071 (fields a metadata provider supplied). */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let movieId: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ux-r3-st-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const db = dbCtx.handle.db;
  await new MovieRepository(db).create({ title: "Listed", year: 2021, monitored: true });
  movieId = (await db.selectFrom("movies").select("identity_id").where("title", "=", "Listed").executeTakeFirstOrThrow()).identity_id;
  const now = nowIso();
  await db
    .insertInto("list_sources")
    .values({
      id: "list-1", name: "Weekend picks", kind: "trakt", domain: "movie", url: null, settings: "{}", enabled: 1,
      policy: "{}", created_at: now, interval_minutes: 360, last_run_at: null, next_run_at: null, last_error: null,
      health: "ok", items_last_run: 1, target_root: null, quality_profile_id: null, monitor_mode: "all", filters: "{}",
      tags: "[]", updated_at: now,
    })
    .execute();
  await db
    .insertInto("list_items")
    .values({ id: "item-1", source_id: "list-1", external_key: "tmdb:1", title: "Listed", year: 2021, resolved_identity_id: movieId, first_seen_at: now, last_seen_at: now, absent_since: null })
    .execute();
  await db
    .insertInto("metadata_fields")
    .values([
      { identity_id: movieId, field: "overview", value: '"x"', source_provider: "tmdb", source_id: null, fetched_at: now, confidence: 1, locked: 0, locked_at: null, stale: 0 },
      { identity_id: movieId, field: "genres", value: "[]", source_provider: "tmdb", source_id: null, fetched_at: now, confidence: 1, locked: 0, locked_at: null, stale: 0 },
      { identity_id: movieId, field: "tagline", value: '"y"', source_provider: "manual", source_id: null, fetched_at: now, confidence: 1, locked: 1, locked_at: now, stale: 0 },
    ])
    .execute();
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("ST066 list origin", () => {
  it("names the import lists that brought a title in, for administrators", async () => {
    const detail = await app.inject({ url: `/api/v1/movies/${movieId}`, headers: { cookie } });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().facts.lists).toEqual([{ id: "list-1", name: "Weekend picks" }]);
  });
});

describe("ST007/ST008 deviations from shipped defaults", () => {
  it("reports only covered settings that differ, with their standard value", async () => {
    const read = async () => (await app.inject({ url: "/api/v1/settings/deviations", headers: { cookie } })).json();
    const before = await read();
    expect(before.deviations).toEqual([]);
    expect(before.covered).toContain("media-management");
    const db = dbCtx.handle.db;
    const now = nowIso();
    await db.insertInto("app_settings").values([
      { key: "naming.movieFolder", value: "{MovieTitle}", updated_at: now },
      { key: "naming.movieFile", value: "{MovieTitle} ({Year}) - {Quality} - {ReleaseGroup}", updated_at: now },
      { key: "backup.policy", value: JSON.stringify({ time: "03:00", keepDaily: 14, keepWeekly: 4 }), updated_at: now },
    ]).execute();
    const after = await read();
    expect(after.deviations).toEqual([
      { section: "media-management", key: "naming.movieFolder", current: "{MovieTitle}", standard: "{MovieTitle} ({Year})" },
      { section: "backup-restore", key: "backup.time", current: "03:00", standard: "" },
      { section: "backup-restore", key: "backup.keepWeekly", current: "4", standard: "0" },
    ]);
    expect((await app.inject({ url: "/api/v1/settings/deviations" })).statusCode).toBe(401);
  });
});

describe("ST071 supplied fields", () => {
  it("lists the field names each known provider supplied, never manual edits", async () => {
    const response = await app.inject({ url: "/api/v1/metadata/providers/fields", headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().fields).toEqual({ tmdb: ["genres", "overview"] });
    expect((await app.inject({ url: "/api/v1/metadata/providers/fields" })).statusCode).toBe(401);
  });
});

describe("ST022 single-language formats", () => {
  it("recognises exactly one non-negated language condition, legacy or v2", () => {
    expect(pureLanguageFormat(JSON.stringify({ conditions: [{ type: "language", languages: ["Dutch"] }] }))).toEqual(["dutch"]);
    expect(pureLanguageFormat(JSON.stringify({ version: 2, conditions: [], expression: { op: "condition", condition: { type: "language", languages: ["french"] } } }))).toEqual(["french"]);
    expect(pureLanguageFormat(JSON.stringify({ conditions: [{ type: "language", languages: ["dutch"], negate: true }] }))).toBeNull();
    expect(pureLanguageFormat(JSON.stringify({ conditions: [{ type: "language", languages: ["dutch"] }, { type: "resolution", resolutions: [1080] }] }))).toBeNull();
    expect(pureLanguageFormat("not json")).toBeNull();
  });
  it("marks language formats on the profile read", async () => {
    const now = nowIso();
    await dbCtx.handle.db.insertInto("custom_formats").values({ id: "cf-nl", name: "Dutch audio", spec: JSON.stringify({ conditions: [{ type: "language", languages: ["dutch"] }] }), media_domains: null, trash_id: null, created_at: now, updated_at: now }).execute();
    const read = await app.inject({ url: "/api/v1/policy/profiles", headers: { cookie } });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().formats).toContainEqual({ id: "cf-nl", name: "Dutch audio", language: ["dutch"] });
  });
});

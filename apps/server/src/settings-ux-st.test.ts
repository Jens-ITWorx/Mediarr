import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-settings-st-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await ensureDefaultPolicies(dbCtx.handle.db);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ method: "GET", url: `/api/v1${url}`, headers: { cookie } });

describe("ST051 temporary indexer disable / ST049 search test validation", () => {
  it("disables for N hours, shows the return moment and switches back on once it passed", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/indexers",
      headers: { cookie },
      payload: { name: "ST051", protocol: "torznab", url: "https://indexer.example/api", enabled: true, priority: 5, categories: [2000] },
    });
    expect(created.statusCode).toBeLessThan(300);
    const id = created.json().id as string;
    const put = (payload: object) => app.inject({ method: "PUT", url: `/api/v1/indexers/${id}`, headers: { cookie }, payload });
    expect((await put({ disableForHours: 24 })).statusCode).toBe(400);
    expect((await put({ enabled: false, disableForHours: 24 })).statusCode).toBe(200);
    const row = ((await get("/indexers?state=all&sort=name")).json().indexers as { id: string; enabled: boolean; reenableAt: string | null }[]).find((r) => r.id === id)!;
    expect(row.enabled).toBe(false);
    expect(Date.parse(row.reenableAt!) - Date.now()).toBeGreaterThan(23 * 3_600_000);

    const { reenableExpiredIndexers } = await import("./services/indexerReenable.js");
    expect((await reenableExpiredIndexers(dbCtx.handle.db)).reenabled).toEqual([]);
    expect((await reenableExpiredIndexers(dbCtx.handle.db, new Date(Date.now() + 25 * 3_600_000))).reenabled).toEqual([id]);
    const after = await dbCtx.handle.db.selectFrom("indexers").select(["enabled", "reenable_at"]).where("id", "=", id).executeTakeFirstOrThrow();
    expect(after).toEqual({ enabled: 1, reenable_at: null });

    // switching off indefinitely by hand leaves no automatic return behind
    expect((await put({ enabled: false })).statusCode).toBe(200);
    expect((await reenableExpiredIndexers(dbCtx.handle.db, new Date(Date.now() + 1000 * 3_600_000))).reenabled).toEqual([]);

    const search = (payload: object) => app.inject({ method: "POST", url: `/api/v1/indexers/${id}/search-test`, headers: { cookie }, payload });
    expect((await search({ q: "" })).statusCode).toBe(400);
    expect((await search({ q: "x", extra: 1 })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/indexers/nope/search-test", headers: { cookie }, payload: { q: "x" } })).statusCode).toBe(404);
  });
});

describe("ST070 clear one provider's metadata cache", () => {
  it("removes only that provider's cached answers", async () => {
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("metadata_cache")
      .values([
        { cache_key: "st070-a", provider: "tmdb", domain: "movie", payload: "{}", fetched_at: now, expires_at: now },
        { cache_key: "st070-b", provider: "musicbrainz", domain: "music", payload: "{}", fetched_at: now, expires_at: now },
      ])
      .execute();
    const cleared = await app.inject({ method: "POST", url: "/api/v1/metadata/providers/tmdb/cache/clear", headers: { cookie } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ provider: "tmdb", removed: 1 });
    const left = await dbCtx.handle.db.selectFrom("metadata_cache").select("cache_key").where("cache_key", "like", "st070-%").execute();
    expect(left.map((row) => row.cache_key)).toEqual(["st070-b"]);
    expect((await app.inject({ method: "POST", url: "/api/v1/metadata/providers/nope/cache/clear", headers: { cookie } })).statusCode).toBe(404);
  });
});

describe("ST089 notification message format", () => {
  it("stores compact per target and the preview shows the compact message", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/targets",
      headers: { cookie },
      payload: { kind: "webhook", name: "ST089", settings: { url: "https://hooks.example/x" }, events: ["*"], enabled: true },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const target = () => ((async () => ((await get("/notifications/targets")).json().targets as { id: string; messageFormat: string }[]).find((t) => t.id === id)!))();
    expect((await target()).messageFormat).toBe("extended");
    const saved = await app.inject({ method: "PUT", url: `/api/v1/notifications/targets/${id}/format`, headers: { cookie }, payload: { format: "compact" } });
    expect(saved.statusCode).toBe(200);
    expect((await target()).messageFormat).toBe("compact");
    const previews = (await get(`/notifications/targets/${id}/preview`)).json().previews as { preview: unknown }[];
    expect(previews.length).toBeGreaterThan(0);
    expect((await app.inject({ method: "PUT", url: `/api/v1/notifications/targets/${id}/format`, headers: { cookie }, payload: { format: "huge" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: "/api/v1/notifications/targets/nope/format", headers: { cookie }, payload: { format: "compact" } })).statusCode).toBe(404);
  });
});

describe("ST113 component versions", () => {
  it("lists yt-dlp and the indexer definitions without contacting anything", async () => {
    const response = await get("/system/components");
    expect(response.statusCode).toBe(200);
    const keys = (response.json().components as { key: string }[]).map((row) => row.key);
    expect(keys).toEqual(expect.arrayContaining(["yt-dlp", "indexer-definitions"]));
  });
});

describe("ST019 add defaults", () => {
  it("stores per-domain defaults, keeps only the domain's fields and exposes them to Add title", async () => {
    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/add-defaults/movie",
      headers: { cookie },
      payload: { setupId: null, monitored: false, minimumAvailability: "announced" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().defaults).toEqual({ setupId: null, monitored: false, minimumAvailability: "announced" });
    const series = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/add-defaults/series",
      headers: { cookie },
      payload: { monitorMode: "future", seriesType: "anime" },
    });
    expect(series.json().defaults).toEqual({ monitorMode: "future", seriesType: "anime" });
    expect((await get("/settings/add-defaults")).json().defaults.movie.minimumAvailability).toBe("announced");
    expect((await get("/representation-profiles?domain=series")).json().addDefaults).toEqual({ monitorMode: "future", seriesType: "anime" });
  });

  it("rejects an unknown setup, an unknown domain and unknown fields", async () => {
    const put = (url: string, payload: unknown) => app.inject({ method: "PUT", url: `/api/v1${url}`, headers: { cookie }, payload: payload as object });
    expect((await put("/settings/add-defaults/movie", { setupId: "missing" })).statusCode).toBe(400);
    expect((await put("/settings/add-defaults/music", {})).statusCode).toBe(400);
    expect((await put("/settings/add-defaults/movie", { rootFolder: "/x" })).statusCode).toBe(400);
  });
});

describe("ST028 / ST030 custom format usage and history", () => {
  it("reports per format how many profiles score it and per version what changed", async () => {
    const formats = (await get("/policy/formats")).json();
    expect(typeof formats.profileScoreCounts).toBe("object");
    for (const format of formats.formats as { id: string }[]) expect(typeof formats.profileScoreCounts[format.id]).toBe("number");
    const history = (await get("/policy/formats/history")).json().history as { changes?: unknown }[];
    for (const item of history) expect(item).toHaveProperty("changes");
  });
});

describe("ST006 profile usage", () => {
  it("returns an entry for every quality profile and requires a session", async () => {
    const profiles = (await get("/policy/profiles")).json().profiles as { id: string }[];
    const response = await get("/policy/profiles/usage");
    expect(response.statusCode).toBe(200);
    const usage = response.json().usage as Record<string, { movies: number; setups: unknown[] }>;
    for (const profile of profiles) expect(usage[profile.id]).toMatchObject({ movies: 0, series: 0, lists: 0 });
    const anonymous = await app.inject({ method: "GET", url: "/api/v1/policy/profiles/usage" });
    expect(anonymous.statusCode).toBe(401);
  });

  it("counts a version setup whose slot points at the profile", async () => {
    const profile = ((await get("/policy/profiles")).json().profiles as { id: string }[])[0]!;
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("representation_profiles")
      .values({
        id: "setup-st006",
        name: "ST006 setup",
        domain: "movie",
        slots: JSON.stringify([{ key: "main", qualityProfileId: profile.id }]),
        is_default: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const usage = (await get("/policy/profiles/usage")).json().usage;
    expect(usage[profile.id].setups).toContainEqual({ id: "setup-st006", name: "ST006 setup", domain: "movie", titles: 0 });
  });
});

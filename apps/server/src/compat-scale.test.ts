import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * H-scale (F9) — the Sonarr compat series list must NOT fan out one aggregate per series. This seeds
 * a LARGE library (3,000 series / 150,000 episodes) and proves the `/api/v3/series` list responds
 * within a bounded budget — an O(series) N+1 (the old Promise.all(seriesDto)) would take many seconds
 * on this fixture, while the batched builder issues a constant number of queries.
 *
 * Documented budget (local/CI hardware): the batched list of 3,000 series completes well under 5s.
 * SLOW fixture (heavy insert) — a longer per-test timeout is intentional.
 */
const SERIES = 3000;
const SEASONS = 3;
const EPS_PER_SEASON = 17; // 3000 * 3 * 17 = 153,000 episodes

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let sonarrKey: string;
let sonarr4kKey: string;

async function bulkInsert<T>(table: string, rows: T[], chunk = 800): Promise<void> {
  for (let i = 0; i < rows.length; i += chunk) {
    await (dbCtx.handle.db as never as { insertInto: (t: string) => { values: (v: unknown) => { execute: () => Promise<unknown> } } })
      .insertInto(table)
      .values(rows.slice(i, i + chunk))
      .execute();
  }
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-scale-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  sonarrKey = (await app.inject({ method: "POST", url: "/api/v1/tokens", headers: { cookie }, payload: { name: "sonarr", scopes: ["compat:sonarr"] } })).json().token as string;
  sonarr4kKey = (await app.inject({ method: "POST", url: "/api/v1/tokens", headers: { cookie }, payload: { name: "sonarr4k", scopes: ["compat:sonarr-4k"] } })).json().token as string;

  const now = nowIso();
  const identities: { id: string; kind: string; created_at: string; updated_at: string }[] = [];
  const seriesRows: unknown[] = [];
  const seasonRows: unknown[] = [];
  const episodeRows: unknown[] = [];
  const refs: string[] = [];
  for (let s = 0; s < SERIES; s++) {
    const sid = randomUUID();
    identities.push({ id: sid, kind: "series", created_at: now, updated_at: now });
    seriesRows.push({ identity_id: sid, title: `Series ${String(s).padStart(5, "0")}`, sort_title: `series ${s}`, year: 2000 + (s % 25), status: "continuing", monitored: 1, monitor_policy: null, representation_profile_id: null, added_at: now, updated_at: now });
    refs.push(`series:${sid}`);
    for (let sn = 1; sn <= SEASONS; sn++) {
      seasonRows.push({ id: randomUUID(), series_identity_id: sid, season_number: sn, monitored: 1 });
      for (let e = 1; e <= EPS_PER_SEASON; e++) {
        const eid = randomUUID();
        identities.push({ id: eid, kind: "episode", created_at: now, updated_at: now });
        episodeRows.push({ identity_id: eid, series_identity_id: sid, season_number: sn, episode_number: e, absolute_number: null, title: `Ep ${e}`, air_date: null, monitored: 1, updated_at: now });
      }
    }
  }
  await bulkInsert("media_identities", identities);
  await bulkInsert("series", seriesRows);
  await bulkInsert("seasons", seasonRows);
  await bulkInsert("episodes", episodeRows);
  void refs; // V3-H12: ids are NOT pre-assigned — the first request measures TRUE cold start
}, 300_000);

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Sonarr compat scalability (F9 steady-state + V4-F15 cold start)", () => {
  it(`V4-F15: TRUE cold start — /compat/sonarr and /compat/sonarr-4k first-sync ${SERIES} series in PARALLEL with no id collisions`, async () => {
    // zero pre-allocated compat ids; both personas allocate ids for the SAME series refs concurrently.
    // The atomic sequence reservation + ON CONFLICT must produce stable, collision-free ids.
    const start = performance.now();
    const [r1, r4k] = await Promise.all([
      app.inject({ method: "GET", url: "/compat/sonarr/api/v3/series", headers: { "x-api-key": sonarrKey } }),
      app.inject({ method: "GET", url: "/compat/sonarr-4k/api/v3/series", headers: { "x-api-key": sonarr4kKey } }),
    ]);
    const elapsedMs = performance.now() - start;
    expect(r1.statusCode).toBe(200);
    expect(r4k.statusCode).toBe(200);
    const list1 = r1.json() as { id: number }[];
    const list4k = r4k.json() as { id: number }[];
    expect(list1).toHaveLength(SERIES);
    expect(list4k).toHaveLength(SERIES);
    // documented cold-start budget: parallel first-sync of 3,000 series completes well under 15s
    expect(elapsedMs).toBeLessThan(15000);

    // NO id collisions: exactly one numeric id per allocated resource_ref, all distinct (PK), and both
    // personas see the SAME stable id for the same series.
    const idRows = await dbCtx.handle.db.selectFrom("compat_numeric_ids").selectAll().execute();
    const ids = idRows.map((r) => r.numeric_id);
    expect(new Set(ids).size).toBe(ids.length); // no duplicate numeric ids
    expect(new Set(idRows.map((r) => r.resource_ref)).size).toBe(idRows.length); // one per ref
    expect(new Set(list1.map((s) => s.id)).size).toBe(SERIES); // each series a distinct id within a persona
    expect([...list1].map((s) => s.id).sort()).toEqual([...list4k].map((s) => s.id).sort()); // stable across personas
  }, 60_000);

  it("steady state (F9): a warm list of 3,000 series is fast and correct", async () => {
    const start = performance.now();
    const res = await app.inject({ method: "GET", url: "/compat/sonarr/api/v3/series", headers: { "x-api-key": sonarrKey } });
    expect(res.statusCode).toBe(200);
    const list = res.json() as { id: number; seasons: { statistics: { episodeCount: number } }[] }[];
    expect(list).toHaveLength(SERIES);
    expect(list[0]!.seasons).toHaveLength(SEASONS);
    expect(list[0]!.seasons[0]!.statistics.episodeCount).toBe(EPS_PER_SEASON);
    expect(performance.now() - start).toBeLessThan(5000);
  }, 60_000);
});

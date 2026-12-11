import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository, loadMovieAvailability, MOVIE_SEARCH_WINDOW_KEY } from "@mediarr/domain";
import { listWanted } from "./services/wanted.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { readMovieSearchWindow } from "./services/movieSearchWindow.js";

const ctx = await createSqliteTestDb(), db = ctx.handle.db;
afterAll(async () => ctx.cleanup());
it("FS045 shares source/region/date proof with Wanted upcoming and holds stale, mismatched aliases and source conflicts", async () => {
  await ensureDefaultPolicies(db);
  const now = new Date("2026-06-10T12:00:00Z"), at = "2026-06-01T12:00:00Z";
  const id = await new MovieRepository(db).create({ title: "Regional upcoming", year: 2026, status: "announced" });
  await db.insertInto("app_settings").values({ key: MOVIE_SEARCH_WINDOW_KEY, value: '{"daysBeforeDigitalRelease":5,"region":"BE"}', updated_at: at }).execute();
  await db.insertInto("metadata_fields").values({ identity_id: id, field: "availability", value: '[{"region":"BE","type":4,"date":"2026-06-20"}]',
    source_provider: "tmdb", source_id: "123", fetched_at: at, confidence: 0.9, stale: 0, locked: 0, locked_at: null }).execute();
  await db.insertInto("external_aliases").values({ id: randomUUID(), identity_id: id, provider: "tmdb", namespace: "movie", value: "123", confidence: 0.9, verified_at: at, created_at: at }).execute();
  const load = async () => (await loadMovieAvailability(db, [id], now, { choices: true })).get(id)!;
  expect(await load()).toMatchObject({ available: false, automaticSearch: false, searchWindow: { state: "scheduled", searchFrom: "2026-06-15", digitalDate: "2026-06-20", source: "tmdb" } });
  expect((await listWanted(db, { state: "missing", domain: "movie" }, now)).items.find(item => item.id === id)?.searchWindow?.searchFrom).toBe("2026-06-15");
  const open = (await loadMovieAvailability(db, [id], new Date("2026-06-15T00:00:00Z"), { choices: true })).get(id)!;
  expect(open.automaticSearch).toBe(true); expect(open.choices?.find(choice => choice.minimumAvailability === "released")?.available).toBe(true);
  await db.updateTable("metadata_fields").set({ stale: 1 }).where("identity_id", "=", id).execute(); expect((await load()).searchWindow?.reason).toBe("source-unproven");
  await db.updateTable("metadata_fields").set({ stale: 0, source_id: "124" }).where("identity_id", "=", id).execute(); expect((await load()).searchWindow?.reason).toBe("source-unproven");
  await db.updateTable("metadata_fields").set({ source_id: "123" }).where("identity_id", "=", id).execute();
  const other = await new MovieRepository(db).create({ title: "Other identity" });
  await db.insertInto("identity_conflicts").values({ id: randomUUID(), provider: "tmdb", namespace: "movie", value: "123", identity_a: id, identity_b: other,
    status: "open", resolution: null, detected_at: at, resolved_at: null }).execute(); expect((await load()).searchWindow?.reason).toBe("source-unproven");
});

it("FS045 authenticates policy reads and saves through current authority, Observe and settings CAS", async () => {
  const [{ createRuntime }, { buildApp }, { loadConfig }] = await Promise.all([import("./services/runtime.js"), import("./app.js"), import("@mediarr/config")]);
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-search-window-")), runtime = createRuntime(db, { dataDir: dir });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
  try {
    expect((await app.inject({ url: "/api/v1/movie-search-window" })).statusCode).toBe(401);
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "window-admin", password: "correct-horse-battery" } });
    const headers = { cookie: `mediarr_session=${setup.cookies.find(value => value.name === "mediarr_session")!.value}` };
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    const current = await app.inject({ url: "/api/v1/movie-search-window", headers }); expect(current.statusCode, current.body).toBe(200);
    const payload = { daysBeforeDigitalRelease: 7, region: "NL", expectedRevision: current.json().revision };
    expect((await app.inject({ method: "PUT", url: "/api/v1/movie-search-window", headers, payload })).statusCode).toBe(503);
    await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() }).onConflict(c => c.column("key").doUpdateSet({ value: "0" })).execute();
    const saved = await app.inject({ method: "PUT", url: "/api/v1/movie-search-window", headers, payload }); expect(saved.statusCode, saved.body).toBe(200);
    expect(await readMovieSearchWindow(db)).toMatchObject({ daysBeforeDigitalRelease: 7, region: "NL", source: "global-movie-policy", scope: "additional-regional-digital-window" });
    expect((await app.inject({ method: "PUT", url: "/api/v1/movie-search-window", headers, payload })).statusCode).toBe(409);
    expect((await app.inject({ method: "PUT", url: "/api/v1/movie-search-window", headers, payload: { ...payload, daysBeforeDigitalRelease: 91 } })).statusCode).toBe(400);
    await db.updateTable("users").set({ role: "user" }).where("username", "=", "window-admin").execute();
    expect((await app.inject({ url: "/api/v1/movie-search-window", headers })).statusCode).toBe(403);
  } finally { await app.close(); await runtime.stop(); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { movieWatchStates } from "./services/watchState.js";

it("reviews a household diary in Observe, applies only reviewed current-admin history and presents stars without media effects", async () => {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db, directory = await mkdtemp(path.join(tmpdir(), "mediarr-diary-"));
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: directory }), runtime = createRuntime(db, { dataDir: directory, appConfig: config });
  const app = await buildApp({ config, dbHandle: ctx.handle, runtime });
  try {
    await app.ready(); const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-diary-password" } });
    const headers = { cookie: `mediarr_session=${setup.cookies.find(x => x.name === "mediarr_session")!.value}` }, id = await new MovieRepository(db).create({ title: "Example", year: 2020 });
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    const csv = "Date,Name,Year,Letterboxd URI,Rating,Watched Date\n2026-11-16,Example,2020,https://letterboxd.com/film/example/,3.5,2026-11-12\n";
    const preview = async () => { const result = await app.inject({ method: "POST", url: "/api/v1/migration/letterboxd/preview", headers, payload: { csv, kind: "diary" } }); expect(result.statusCode, result.body).toBe(200); return result.json(); };
    expect((await app.inject({ method: "POST", url: "/api/v1/migration/letterboxd/preview", payload: { csv } })).statusCode).toBe(401);
    const review = await preview();
    const apply = (previewToken: string) => app.inject({ method: "POST", url: "/api/v1/migration/letterboxd/apply", headers, payload: { previewToken, movieIds: [id] } });
    expect((await apply(review.previewToken)).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const current = await preview();
    const success = await apply(current.previewToken); expect(success.statusCode, success.body).toBe(200); expect(success.json().imported).toBe(1);
    const detail = await app.inject({ method: "GET", url: `/api/v1/movies/${id}`, headers }); expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().letterboxdDiary).toMatchObject({ rating: 3.5, watchedDate: "2026-11-12", scope: "household-presentation" });
    expect((await movieWatchStates(db, [id])).get(id)).toBe("watched");
    expect((await apply(review.previewToken)).statusCode).toBe(409);
    const revoked = await preview(); await db.updateTable("users").set({ role: "user" }).where("id", "=", setup.json().user.id).execute();
    expect((await apply(revoked.previewToken)).statusCode).toBe(403);
    expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]); expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  } finally { await app.close(); await ctx.cleanup(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);

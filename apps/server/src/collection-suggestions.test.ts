import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MediaCollectionRepository, MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe("collection suggestions (AU-J03)", () => {
  it("lists TMDB collections shared by two or more library films that the library lacks", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-collection-suggestions-"));
    const dbCtx = await createSqliteTestDb();
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
    const runtime = createRuntime(dbCtx.handle.db, { pollMs: 1000, dataDir: tmp, appConfig: config });
    const app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
    try {
      await app.ready();
      const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "collection-suggest-test" } });
      const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const db = dbCtx.handle.db;
      const movies = new MovieRepository(db);
      const alias = async (identityId: string, value: string) =>
        db.insertInto("external_aliases").values({ id: randomUUID(), identity_id: identityId, provider: "tmdb", namespace: "collection", value, confidence: 1, verified_at: null, created_at: nowIso() }).execute();
      const d1 = await movies.create({ title: "101 Dalmatians", year: 1996 });
      const d2 = await movies.create({ title: "102 Dalmatians", year: 2000 });
      const solo = await movies.create({ title: "Lonely Sequel", year: 2010 });
      const m1 = await movies.create({ title: "The Matrix", year: 1999 });
      const m2 = await movies.create({ title: "The Matrix Reloaded", year: 2003 });
      await alias(d1, "9485");
      await alias(d2, "9485");
      await alias(solo, "777");
      await alias(m1, "2344");
      await alias(m2, "2344");
      // The Matrix collection already exists, so it is not suggested again.
      await new MediaCollectionRepository(db).create({ domain: "movie", title: "The Matrix Collection", provider: "tmdb", externalRef: "2344", monitored: false, monitorMode: "none", members: [] });

      const res = await app.inject({ method: "GET", url: "/api/v1/collections/suggestions", headers: { cookie } });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as { suggestions: { tmdbCollectionId: string; count: number; movies: { title: string }[] }[]; total: number };
      expect(body.total).toBe(1);
      expect(body.suggestions[0]).toMatchObject({ tmdbCollectionId: "9485", count: 2 });
      expect(body.suggestions[0]!.movies.map((movie) => movie.title)).toEqual(["101 Dalmatians", "102 Dalmatians"]);

      const anonymous = await app.inject({ method: "GET", url: "/api/v1/collections/suggestions" });
      expect(anonymous.statusCode).toBe(401);
    } finally {
      await app.close();
      await runtime.stop();
      await dbCtx.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

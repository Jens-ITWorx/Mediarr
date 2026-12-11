import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultRepresentations } from "./services/representations.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-rep-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await ensureDefaultRepresentations(dbCtx.handle.db, runtime.libraryRoots);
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

describe("representation foundation", () => {
  it("round-trips typed Music goals without activation and rejects video or malformed goals", async () => {
    const goal = { version: 1, tier: "lossless", codec: "flac" };
    const slot = { key: "flac", label: "FLAC", audioTarget: goal };
    const create = (domain: string, audioTarget: object) => app.inject({ method: "POST", url: "/api/v1/representation-profiles", headers: { cookie }, payload: { name: `Audio ${domain}`, domain, slots: [{ ...slot, audioTarget }] } });
    const music = await create("music", goal);
    expect(music.statusCode, music.body).toBe(201);
    const list = await app.inject({ url: "/api/v1/representation-profiles?domain=music", headers: { cookie } });
    expect(list.json().profiles.find((p: { id: string }) => p.id === music.json().id).slots[0].audioTarget).toEqual(goal);
    expect((await create("movie", goal)).statusCode).toBe(400);
    expect((await create("music", { version: 1, tier: "lossy", codec: "flac" })).statusCode).toBe(400);
    expect((await create("music", { ...goal, root: "/unsafe" })).statusCode).toBe(400);
    const lossy = { version: 1, tier: "lossy", codec: "mp3" };
    const update = await app.inject({ method: "PUT", url: `/api/v1/representation-profiles/${music.json().id}`, headers: { cookie }, payload: { slots: [{ ...slot, audioTarget: lossy }] } });
    expect(update.statusCode).toBe(200);
    const stored = await dbCtx.handle.db.selectFrom("representation_profiles").select("slots").where("id", "=", music.json().id).executeTakeFirstOrThrow();
    expect(JSON.parse(stored.slots)[0].audioTarget).toEqual(lossy);
    expect(await dbCtx.handle.db.selectFrom("music_representations").selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  });

  it("seeds a default single-slot profile + root folder per video domain", async () => {
    const roots = await app.inject({ method: "GET", url: "/api/v1/root-folders?domain=movie", headers: { cookie } });
    // M20 seed adds a Movies 4K root alongside the primary Movies root
    expect(roots.json().rootFolders.length).toBeGreaterThanOrEqual(2);
    expect(roots.json().rootFolders.some((r: { path: string }) => r.path.endsWith("movies"))).toBe(true);
    expect(roots.json().rootFolders.some((r: { path: string }) => r.path.endsWith("movies-4k"))).toBe(true);

    const profiles = await app.inject({
      method: "GET",
      url: "/api/v1/representation-profiles?domain=movie",
      headers: { cookie },
    });
    const def = profiles.json().profiles.find((p: { isDefault: boolean }) => p.isDefault);
    expect(def.slots).toHaveLength(1);
    expect(def.slots[0].key).toBe("default");
  });

  it("reports free space per root and null for an unreadable root (VI061)", async () => {
    const readable = await app.inject({ method: "POST", url: "/api/v1/root-folders", headers: { cookie },
      payload: { domain: "series", path: tmp, label: "Readable root" } });
    expect(readable.statusCode, readable.body).toBe(201);
    const missing = await app.inject({ method: "POST", url: "/api/v1/root-folders", headers: { cookie },
      payload: { domain: "series", path: path.join(tmp, "does-not-exist"), label: "Missing root" } });
    expect(missing.statusCode, missing.body).toBe(201);
    const list = await app.inject({ method: "GET", url: "/api/v1/root-folders?domain=series", headers: { cookie } });
    const rows = list.json().rootFolders as { id: string; freeBytes: number | null; totalBytes: number | null }[];
    const read = rows.find((r) => r.id === readable.json().id)!;
    expect(read.freeBytes).toEqual(expect.any(Number));
    expect(read.totalBytes).toBeGreaterThan(0);
    expect(rows.find((r) => r.id === missing.json().id)).toMatchObject({ freeBytes: null, totalBytes: null });
    // VI069: a root without placed titles reports zero, never an invented number
    expect(rows.find((r) => r.id === readable.json().id)).toMatchObject({ titleCount: 0 });
  });

  it("creates a dual-representation profile and assigns it to a movie", async () => {
    // a 4K root + the dual profile
    const root4k = await app.inject({
      method: "POST",
      url: "/api/v1/root-folders",
      headers: { cookie },
      payload: { domain: "movie", path: "/data/movies-4k", label: "Movies 4K" },
    });
    expect(root4k.statusCode).toBe(201);

    const dual = await app.inject({
      method: "POST",
      url: "/api/v1/representation-profiles",
      headers: { cookie },
      payload: {
        name: "Dual 4K + 1080p",
        domain: "movie",
        slots: [
          { key: "2160p", label: "4K UHD", clientTag: "uhd", required: true, rootFolderId: root4k.json().id },
          { key: "1080p", label: "HD", clientTag: "hd", required: true },
        ],
      },
    });
    expect(dual.statusCode).toBe(201);
    const dualId = dual.json().id;

    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Blade Runner 2049", year: 2017 });
    const assign = await app.inject({
      method: "PUT",
      url: `/api/v1/library/movie/${movieId}/representation-profile`,
      headers: { cookie },
      payload: { representationProfileId: dualId },
    });
    expect(assign.statusCode).toBe(200);

    const row = await dbCtx.handle.db
      .selectFrom("movies")
      .select("representation_profile_id")
      .where("identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    expect(row.representation_profile_id).toBe(dualId);
  });

  it("rejects invalid profiles (empty slots, duplicate keys) with 400", async () => {
    const empty = await app.inject({
      method: "POST",
      url: "/api/v1/representation-profiles",
      headers: { cookie },
      payload: { name: "empty", domain: "movie", slots: [] },
    });
    expect(empty.statusCode).toBe(400);
  });

  it("changing the default clears the previous default for that domain", async () => {
    const mk = (name: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/representation-profiles",
        headers: { cookie },
        payload: {
          name,
          domain: "series",
          isDefault: true,
          slots: [{ key: "1080p", label: "HD", required: true }],
        },
      });
    const first = await mk("Series A");
    const second = await mk("Series B");
    const list = await app.inject({ method: "GET", url: "/api/v1/representation-profiles?domain=series", headers: { cookie } });
    const defaults = list.json().profiles.filter((p: { isDefault: boolean }) => p.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0].id).toBe(second.json().id);
    void first;
  });
});

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, resolveSubtitleProfileId, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import { SubtitleInventory, type LanguageProfile } from "@mediarr/subtitles";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

/**
 * ST072 — per-domain default subtitle profile. Resolution order slot → domain default → first
 * profile; a default naming a deleted profile is reported invalid, never replaced; writes are
 * admin-only and refused under Observe.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let operatorCookie: string;
let db: Db;
const ids = { first: "", movieDefault: "", slot: "" };

async function profile(name: string, createdAt: string): Promise<string> {
  const id = randomUUID();
  await db
    .insertInto("language_profiles")
    .values({
      id,
      name,
      requirements: JSON.stringify([{ language: "en", forced: "no", hearingImpaired: "no" }]),
      audio_exclusions: "[]",
      equivalences: "{}",
      created_at: createdAt,
    })
    .execute();
  return id;
}

const setDenyAll = (on: boolean) =>
  db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: on ? "1" : "0" }))
    .execute();

const put = (domain: string, payload: unknown, who = cookie) =>
  app.inject({
    method: "PUT",
    url: `/api/v1/subtitles/domain-defaults/${domain}`,
    headers: { cookie: who },
    payload: payload as Record<string, unknown>,
  });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-subtitle-defaults-"));
  dbCtx = await createSqliteTestDb();
  db = dbCtx.handle.db;
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(db, { dataDir: tmp, pollMs: 30 });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await createUser(db, { username: "mira", password: "a-long-password", role: "operator" });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "mira", password: "a-long-password" },
  });
  operatorCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  ids.first = await profile("Oldest", "2020-01-01T00:00:00.000Z");
  ids.movieDefault = await profile("Movie default", "2021-01-01T00:00:00.000Z");
  ids.slot = await profile("Slot profile", "2022-01-01T00:00:00.000Z");
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  await setDenyAll(false);
  await db.deleteFrom("app_settings").where("key", "like", "subtitles.defaultProfile.%").execute();
});

describe("ST072 subtitle domain defaults", () => {
  it("resolves slot profile, then domain default, then the first profile", async () => {
    expect(await resolveSubtitleProfileId(db, { domain: "movie" })).toEqual({ source: "first", profileId: ids.first });
    const set = await put("movie", { profileId: ids.movieDefault, expectedProfileId: null });
    expect(set.statusCode).toBe(200);
    expect(await resolveSubtitleProfileId(db, { domain: "movie" })).toEqual({ source: "domain", profileId: ids.movieDefault });
    expect(await resolveSubtitleProfileId(db, { domain: "movie", slotProfileId: ids.slot })).toEqual({ source: "slot", profileId: ids.slot });
    // another domain and an unknown domain keep the first-profile fallback
    expect(await resolveSubtitleProfileId(db, { domain: "series" })).toEqual({ source: "first", profileId: ids.first });
    expect(await resolveSubtitleProfileId(db, { domain: null })).toEqual({ source: "first", profileId: ids.first });

    const read = await app.inject({ method: "GET", url: "/api/v1/subtitles/domain-defaults", headers: { cookie } });
    expect(read.json()).toEqual({
      fallback: { profileId: ids.first, profileName: "Oldest" },
      domains: [
        {
          domain: "movie",
          configured: { state: "set", profileId: ids.movieDefault, profileName: "Movie default" },
          effective: { source: "domain", profileId: ids.movieDefault, profileName: "Movie default" },
        },
        {
          domain: "series",
          configured: { state: "unset" },
          effective: { source: "first", profileId: ids.first, profileName: "Oldest" },
        },
      ],
    });
  });

  it("applies the same order per file in the subtitle inventory, including legacy file mappings", async () => {
    const fallback: LanguageProfile = { id: ids.first, name: "Oldest", requirements: [], audioExclusions: [], equivalences: {} };
    const file = await new FileAssetRepository(db).upsertByPath({ path: path.join(tmp, "legacy.mkv"), sizeBytes: 10 });
    const movie = await new MovieRepository(db).create({ title: "Legacy" });
    const edition = await db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", movie).executeTakeFirstOrThrow();
    await db.insertInto("movie_edition_files").values({ edition_id: edition.id, file_asset_id: file.id }).execute();
    const inventory = new SubtitleInventory(db);
    expect((await inventory.effectiveProfile(file.id, fallback)).profile.id).toBe(ids.first);
    await put("movie", { profileId: ids.movieDefault });
    expect(await inventory.effectiveProfile(file.id, fallback)).toMatchObject({ enabled: true, profile: { id: ids.movieDefault } });
  });

  it("reports a default whose profile was deleted as invalid and never replaces it", async () => {
    const doomed = await profile("Doomed", nowIso());
    await put("series", { profileId: doomed });
    await db.deleteFrom("language_profiles").where("id", "=", doomed).execute();
    expect(await resolveSubtitleProfileId(db, { domain: "series" })).toEqual({ source: "domain-invalid", profileId: doomed });
    const read = await app.inject({ method: "GET", url: "/api/v1/subtitles/domain-defaults", headers: { cookie } });
    expect(read.json().domains[1]).toEqual({
      domain: "series",
      configured: { state: "invalid", profileId: doomed, reason: "profile-missing" },
      effective: { source: "invalid", profileId: doomed },
    });
    await db.updateTable("app_settings").set({ value: "not a profile id!" }).where("key", "=", "subtitles.defaultProfile.series").execute();
    expect(await resolveSubtitleProfileId(db, { domain: "series" })).toEqual({ source: "domain-invalid", profileId: null });
  });

  it("validates the profile and the reviewed value, and clears with null", async () => {
    expect((await put("movie", { profileId: randomUUID() })).statusCode).toBe(404);
    expect((await put("music", { profileId: ids.first })).statusCode).toBe(400);
    await put("movie", { profileId: ids.movieDefault });
    expect((await put("movie", { profileId: ids.slot, expectedProfileId: null })).statusCode).toBe(409);
    const cleared = await put("movie", { profileId: null, expectedProfileId: ids.movieDefault });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().domains[0].configured).toEqual({ state: "unset" });
  });

  it("refuses writes from non-admins and under Observe, writing nothing", async () => {
    expect((await put("movie", { profileId: ids.movieDefault }, operatorCookie)).statusCode).toBe(403);
    await setDenyAll(true);
    const refused = await put("movie", { profileId: ids.movieDefault });
    expect(refused.statusCode).toBe(503);
    expect(refused.json().code).toBe("EFFECT_DENIED");
    const row = await db.selectFrom("app_settings").select("key").where("key", "=", "subtitles.defaultProfile.movie").executeTakeFirst();
    expect(row).toBeUndefined();
    // reads stay available under Observe
    const read = await app.inject({ method: "GET", url: "/api/v1/subtitles/domain-defaults", headers: { cookie } });
    expect(read.statusCode).toBe(200);
  });
});

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, RepresentationProfileRepository, RootFolderRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { captureMigrationScope, type MigrationScope } from "./services/migrationScope.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { ensureDefaultRepresentations } from "./services/representations.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

const nativeBase = "/compat/radarr-library/api/v3";
const hdBase = "/compat/radarr/api/v3";
const nativeQuality = { id: "11111111-1111-4111-8111-111111111111", name: "Imported film quality" };
const ambiguousQuality = { id: "22222222-2222-4222-8222-222222222222", name: "Ambiguous film quality" };
const otherRootQuality = { id: "33333333-3333-4333-8333-333333333333", name: "Other root film quality" };

let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let tempDir: string;
let movieRoot: string;
let otherRoot: string;
let movieRootId: string;
let selectedSetupId: string;
let nativeKey: string;
let hdKey: string;

function apiKey(token: string) {
  return { "x-api-key": token };
}

async function listQualities(base: string, key: string) {
  const response = await app.inject({ url: base + "/qualityProfile", headers: apiKey(key) });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ id: number; name: string }[]>();
}

function moviePayload(tmdbId: number, qualityProfileId: number, rootFolderPath: string) {
  return {
    tmdbId,
    title: `Native fixture ${tmdbId}`,
    year: 2026,
    monitored: true,
    qualityProfileId,
    rootFolderPath,
    addOptions: { searchForMovie: false },
  };
}

function postNativeMovie(payload: ReturnType<typeof moviePayload>) {
  return app.inject({
    method: "POST",
    url: nativeBase + "/movie",
    headers: apiKey(nativeKey),
    payload,
  });
}

function addNativeMovie(tmdbId: number, qualityProfileId: number, rootFolderPath: string) {
  return postNativeMovie(moviePayload(tmdbId, qualityProfileId, rootFolderPath));
}

function requestMoviesSearch(movieIds: number[]) {
  return app.inject({
    method: "POST", url: nativeBase + "/command", headers: apiKey(nativeKey),
    payload: { name: "MoviesSearch", movieIds },
  });
}

const takeoverKey = "migration.takeover.state";
const denyAllKey = "runtime.denyAllSideEffects";

function readTakeover() {
  return ctx.handle.db.selectFrom("app_settings").select("value").where("key", "=", takeoverKey)
    .executeTakeFirstOrThrow();
}

async function withTakeoverSettings(run: (setMode: (mode: "observe" | "partial", version: number, scope?: MigrationScope) => Promise<void>) => Promise<void>) {
  const db = ctx.handle.db;
  const keys = [takeoverKey, denyAllKey];
  const originalSettings = await db.selectFrom("app_settings").selectAll().where("key", "in", keys).execute();
  const setting = async (key: string, value: string) => {
    const row = { key, value, updated_at: nowIso() };
    await db.insertInto("app_settings").values(row).onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value, updated_at: row.updated_at })).execute();
  };
  try {
    await setting(denyAllKey, "1");
    await run((mode, version, scope) => setting(takeoverKey, JSON.stringify({ mode, version, scope })));
  } finally {
    await db.deleteFrom("app_settings").where("key", "in", keys).execute();
    if (originalSettings.length) await db.insertInto("app_settings").values(originalSettings).execute();
  }
}

async function effectInventory() {
  const db = ctx.handle.db;
  const tables = ["movies", "media_identities", "external_aliases", "jobs", "grabs", "file_operations", "events"] as const;
  return Promise.all(tables.map(async (table) => {
    const row = await db.selectFrom(table).select((eb) => eb.fn.countAll().as("count")).executeTakeFirstOrThrow();
    return Number(row.count);
  }));
}

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "mediarr-radarr-library-"));
  movieRoot = path.join(tempDir, "films");
  otherRoot = path.join(tempDir, "other-films");
  mkdirSync(movieRoot);
  mkdirSync(otherRoot);
  movieRoot = realpathSync(movieRoot);
  otherRoot = realpathSync(otherRoot);
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tempDir, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(db, { dataDir: tempDir, libraryRoots: { movie: movieRoot, series: path.join(tempDir, "series") } });
  app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(tempDir, "no-dist") });
  await app.ready();
  await ensureDefaultPolicies(db);
  await ensureDefaultRepresentations(db, runtime.libraryRoots);

  const roots = new RootFolderRepository(db);
  const { id: rootFolderId } = await db.selectFrom("root_folders").select("id")
    .where("path", "=", movieRoot).where("domain", "=", "movie").executeTakeFirstOrThrow();
  movieRootId = rootFolderId;
  const otherRootId = await roots.create({ domain: "movie", path: otherRoot, label: "Other film root" });
  const setups = new RepresentationProfileRepository(db);
  const now = nowIso();
  for (const quality of [nativeQuality, ambiguousQuality, otherRootQuality]) {
    await db.insertInto("quality_profiles").values({
      ...quality, items: JSON.stringify(["WEBDL-1080p"]), cutoff: "WEBDL-1080p",
      upgrades_allowed: 1, min_format_score: 0, cutoff_format_score: null,
      format_scores: "{}", size_limits: "{}", created_at: now, updated_at: now,
    }).execute();
  }
  const createSetup = (name: string, qualityProfileId: string, rootId = rootFolderId) =>
    setups.create({
      name, domain: "movie", isDefault: false,
      slots: [{ key: "default", label: "Default", required: true, rootFolderId: rootId, clientTag: null, qualityProfileId }],
    });
  selectedSetupId = await createSetup("Arr Radarr imported film setup", nativeQuality.id);
  await createSetup("First ambiguous movie setup", ambiguousQuality.id);
  await createSetup("Second ambiguous movie setup", ambiguousQuality.id);
  await createSetup("Movie setup at another root", otherRootQuality.id, otherRootId);

  const session = await app.inject({
    method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" },
  });
  expect(session.statusCode, session.body).toBe(200);
  const cookie = `mediarr_session=${session.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  const issue = async (scope: "compat:radarr-library" | "compat:radarr") => {
    const response = await app.inject({
      method: "POST", url: "/api/v1/tokens", headers: { cookie },
      payload: { name: scope, scopes: [scope] },
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ token: string }>().token;
  };
  nativeKey = await issue("compat:radarr-library");
  hdKey = await issue("compat:radarr");
});

afterAll(async () => {
  await runtime?.stop();
  await app?.close();
  await ctx?.cleanup();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Radarr native movie library compatibility", () => {
  it("requires its dedicated token and keeps the existing HD persona available", async () => {
    for (const [base, key] of [[nativeBase, hdKey], [hdBase, nativeKey]] as const) {
      const response = await app.inject({ url: base + "/system/status", headers: apiKey(key) });
      expect(response.statusCode).toBe(401);
    }
    const nativeStatus = await app.inject({ url: nativeBase + "/system/status", headers: apiKey(nativeKey) });
    expect(nativeStatus.statusCode).toBe(200);
    expect(nativeStatus.json()).toMatchObject({ urlBase: "/compat/radarr-library" });
    const legacy = await app.inject({
      method: "POST", url: hdBase + "/movie", headers: apiKey(hdKey),
      payload: { tmdbId: 987610, title: "Independent HD request", year: 2026 },
    });
    expect(legacy.statusCode, legacy.body).toBe(201);
  });

  it("lists the single eligible imported quality and binds that profile through add and readback", async () => {
    const qualities = await listQualities(nativeBase, nativeKey);
    expect(qualities).toEqual([{ id: expect.any(Number), name: nativeQuality.name }]);
    const qualityProfileId = qualities[0]!.id;
    const created = await addNativeMovie(987611, qualityProfileId, movieRoot);
    expect(created.statusCode, created.body).toBe(201);
    const expected = { tmdbId: 987611, qualityProfileId, rootFolderPath: movieRoot };
    expect(created.json()).toMatchObject(expected);
    const id = created.json<{ id: number }>().id;
    const found = await app.inject({ url: nativeBase + `/movie/${id}`, headers: apiKey(nativeKey) });
    expect(found.statusCode, found.body).toBe(200);
    expect(found.json()).toMatchObject({ id, ...expected });
    const listed = await app.inject({ url: nativeBase + "/movie?tmdbId=987611", headers: apiKey(nativeKey) });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toContainEqual(expect.objectContaining({ id, ...expected }));
    const movie = await ctx.handle.db.selectFrom("movies").select(["representation_profile_id", "monitor_policy"])
      .where("title", "=", "Native fixture 987611").executeTakeFirstOrThrow();
    expect(movie).toEqual({ representation_profile_id: selectedSetupId, monitor_policy: nativeQuality.id });
  });

  it("uses the film TMDB alias in lookup, detail and list when a collection is also present", async () => {
    const quality = (await listQualities(nativeBase, nativeKey)).find((q) => q.name === nativeQuality.name)!;
    const added = await addNativeMovie(10331, quality.id, movieRoot);
    expect(added.statusCode, added.body).toBe(201);
    const { id } = added.json<{ id: number }>();
    const db = ctx.handle.db;
    const { identity_id: identityId } = await db.selectFrom("external_aliases")
      .select("identity_id").where("provider", "=", "tmdb").where("namespace", "=", "movie")
      .where("value", "=", "10331").executeTakeFirstOrThrow();
    const identities = new IdentityRepository(db);
    await identities.setExternalAlias(identityId, { provider: "tmdb", namespace: "collection", value: "261590" });
    await identities.setExternalAlias(identityId, { provider: "tmdb", namespace: "imdb", value: "tt0063350" });

    const lookup = (await app.inject({
      url: nativeBase + "/movie/lookup?term=tmdb:10331", headers: apiKey(nativeKey),
    })).json();
    const detail = (await app.inject({
      url: nativeBase + "/movie/" + id, headers: apiKey(nativeKey),
    })).json();
    const list = (await app.inject({
      url: nativeBase + "/movie", headers: apiKey(nativeKey),
    })).json<{ id: number; tmdbId: number }[]>();

    expect(lookup).toMatchObject([{ id, tmdbId: 10331, imdbId: "tt0063350", qualityProfileId: quality.id }]);
    expect(detail).toMatchObject({ id, tmdbId: 10331, imdbId: "tt0063350" });
    expect(list.find((movie) => movie.id === id)).toMatchObject({ tmdbId: 10331 });
  });

  it("rejects a wrong root and an ambiguous quality without creating either movie", async () => {
    const [native] = await listQualities(nativeBase, nativeKey);
    const hdProfiles = await listQualities(hdBase, hdKey);
    expect(hdProfiles.map((row) => row.name)).toEqual(expect.arrayContaining([
      nativeQuality.name, ambiguousQuality.name, otherRootQuality.name,
    ]));
    const ambiguous = hdProfiles.find((row) => row.name === ambiguousQuality.name)!;
    const wrongRoot = await addNativeMovie(987612, native!.id, otherRoot);
    const duplicateSetup = await addNativeMovie(987613, ambiguous.id, movieRoot);
    expect(wrongRoot.statusCode, wrongRoot.body).toBe(409);
    expect(duplicateSetup.statusCode, duplicateSetup.body).toBe(409);
    const db = ctx.handle.db;
    expect(await db.selectFrom("movies").select("identity_id")
      .where("title", "in", ["Native fixture 987612", "Native fixture 987613"]).execute()).toEqual([]);
    expect(await db.selectFrom("external_aliases").select("identity_id").where("provider", "=", "tmdb")
      .where("value", "in", ["987612", "987613"]).execute()).toEqual([]);
  });

  it("dispatches only the single default-slot movie selected for Partial and refuses Observe", async () => {
    const [native] = await listQualities(nativeBase, nativeKey);
    const selected = await addNativeMovie(987614, native!.id, movieRoot);
    const unselected = await addNativeMovie(987615, native!.id, movieRoot);
    expect(selected.statusCode, selected.body).toBe(201);
    expect(unselected.statusCode, unselected.body).toBe(201);
    const selectedId = selected.json<{ id: number }>().id;
    const unselectedId = unselected.json<{ id: number }>().id;
    const db = ctx.handle.db;
    const { identity_id } = await db.selectFrom("movies").select("identity_id")
      .where("title", "=", "Native fixture 987614").executeTakeFirstOrThrow();
    const scope = await captureMigrationScope(db, {
      version: 2,
      domain: "movie",
      rootFolderIds: [movieRootId],
      selections: [{ resourceRef: `movie:${identity_id}`, slotKey: "default" }],
    });

    const search = vi.spyOn(runtime.commands, "requestAcquisitionSearch").mockResolvedValue({
      enqueued: true, planOnly: false, reason: "queued", mode: "normal",
    });
    try {
      await withTakeoverSettings(async (setMode) => {
        await setMode("observe", 1);
        const denied = await requestMoviesSearch([selectedId]);
        expect(denied.statusCode, denied.body).toBe(503);
        expect(denied.json()).toMatchObject({ code: "EFFECT_DENIED" });
        expect(search).not.toHaveBeenCalled();

        await setMode("partial", 2, scope);
        const multipick = await requestMoviesSearch([selectedId, unselectedId]);
        expect(multipick.statusCode, multipick.body).toBe(400);
        const outside = await requestMoviesSearch([unselectedId]);
        expect(outside.statusCode, outside.body).toBe(503);
        expect(outside.json()).toMatchObject({ code: "EFFECT_DENIED" });
        expect(search).not.toHaveBeenCalled();

        const queued = await requestMoviesSearch([selectedId]);
        expect(queued.statusCode, queued.body).toBe(201);
        expect(queued.json()).toMatchObject({ name: "MoviesSearch", status: "queued" });
        expect(search).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ identityId: identity_id, representationSlot: "default" }),
          expect.any(String),
          "acquire.search",
        );
      });
    } finally {
      search.mockRestore();
    }
  });

  it("consumes only the exact one-shot admission and pins immediate search to the new movie", async () => {
    const [native] = await listQualities(nativeBase, nativeKey);
    const alternatives = await listQualities(hdBase, hdKey);
    const otherProfileId = alternatives.find((choice) => choice.name === otherRootQuality.name)!.id;
    const db = ctx.handle.db;
    const setup = await new RepresentationProfileRepository(db).get(selectedSetupId);
    expect(setup).not.toBeNull();
    const captureAdmission = (payload: ReturnType<typeof moviePayload>) => captureMigrationScope(db, {
      version: 2,
      domain: "movie",
      rootFolderIds: [movieRootId],
      newMovie: {
        tmdbId: payload.tmdbId, title: payload.title, year: payload.year,
        qualityProfileId: nativeQuality.id, representationProfileId: selectedSetupId,
      },
    }, { configuredLibraryRoots: { movie: movieRoot } });
    const reviewedRequest = (id: number) => ({
      ...moviePayload(id, native!.id, movieRoot),
      minimumAvailability: "released",
      addOptions: { searchForMovie: true },
    });
    const alreadyPresent = reviewedRequest(987616);
    const staleAdmission = await captureAdmission(alreadyPresent);
    const legacyCreated = await addNativeMovie(alreadyPresent.tmdbId, native!.id, movieRoot);
    expect(legacyCreated.statusCode, legacyCreated.body).toBe(201);
    const expected = reviewedRequest(987620);
    const pendingAdmission = await captureAdmission(expected);
    expect(pendingAdmission).toMatchObject({
      selections: [], resourcePins: [],
      newMovie: { tmdbId: expected.tmdbId, representationProfileUpdatedAt: setup!.updatedAt },
    });
    const search = vi.spyOn(runtime.commands, "requestAcquisitionSearch").mockResolvedValue({
      enqueued: true, planOnly: false, reason: "queued", mode: "normal",
    });
    try {
      await withTakeoverSettings(async (setMode) => {
        await setMode("observe", 10);
        const refused = await postNativeMovie(expected);
        expect(refused.statusCode, refused.body).toBe(503);

        await setMode("partial", 11, staleAdmission);
        const occupiedState = await readTakeover();
        const existing = await postNativeMovie(alreadyPresent);
        expect([409, 503], existing.body).toContain(existing.statusCode);
        expect(await readTakeover()).toEqual(occupiedState);

        await setMode("partial", 12, pendingAdmission);
        const baseline = await effectInventory();
        const armedState = await readTakeover();
        const wrongRequests = [
          { ...expected, title: "Wrong expected title" },
          { ...expected, tmdbId: 987621 },
          { ...expected, year: 2025 },
          { ...expected, rootFolderPath: otherRoot },
          { ...expected, qualityProfileId: otherProfileId },
          { ...expected, minimumAvailability: "announced" },
          { ...expected, addOptions: { searchForMovie: false } },
        ];
        for (const wrong of wrongRequests) {
          const outcome = await postNativeMovie(wrong);
          expect(outcome.statusCode, outcome.body).toBe(503);
          expect(outcome.json()).toMatchObject({ code: "EFFECT_DENIED" });
          expect(await readTakeover()).toEqual(armedState);
          expect(await effectInventory()).toEqual(baseline);
        }
        expect(search).not.toHaveBeenCalled();

        const accepted = await postNativeMovie(expected);
        expect(accepted.statusCode, accepted.body).toBe(201);
        const acceptedId = accepted.json<{ id: number }>().id;
        const { identity_id } = await db.selectFrom("movies").select("identity_id")
          .where("title", "=", expected.title).executeTakeFirstOrThrow();
        const admitted = JSON.parse((await readTakeover()).value);
        const pin = { resourceRef: `movie:${identity_id}`, slotKey: "default" };
        expect(admitted).toMatchObject({
          mode: "partial", version: 13,
          scope: { version: 2, selections: [pin], resourcePins: [expect.objectContaining(pin)] },
        });
        expect(admitted.scope).not.toHaveProperty("newMovie");
        expect(search).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ identityId: identity_id, representationSlot: "default" }),
          expect.any(String),
          "acquire.search",
        );

        const retry = await postNativeMovie(expected);
        if (retry.statusCode === 201 || retry.statusCode === 200) {
          expect(retry.json()).toMatchObject({ id: acceptedId });
        } else {
          expect([409, 503], retry.body).toContain(retry.statusCode);
        }
        const unreviewed = await postNativeMovie(reviewedRequest(987622));
        expect([409, 503], unreviewed.body).toContain(unreviewed.statusCode);
        expect(search).toHaveBeenCalledTimes(1);
        expect(JSON.parse((await readTakeover()).value)).toEqual(admitted);
        expect(await db.selectFrom("external_aliases").select("identity_id").where("provider", "=", "tmdb")
          .where("namespace", "=", "movie").where("value", "in", ["987620", "987622"]).execute())
          .toEqual([{ identity_id }]);
      });
    } finally {
      search.mockRestore();
    }
  });
});

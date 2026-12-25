import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import { AdapterRegistry, capabilityTable } from "@mediarr/download-clients";
import { SubtitleInventory, foreignAudioOnly, type LanguageProfile } from "@mediarr/subtitles";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { releaseHeldGrabs } from "./services/heldGrabs.js";
import { createTag, setTags } from "./services/compat.js";
import { upgradeStopReason } from "./services/upgradeStop.js";
import { parseUpgradeStopRules } from "./services/acquisitionOptIns.js";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./services/policy.js";
import { DEFAULT_IMPORT_MIN_FREE_BYTES, importFloorBytes, withImportFloor } from "./services/importFloor.js";

/** FE014 / FE021 / FE022 / FE082 opt-in rules: default off, guarded writes, honest evidence. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let db: Db;

const setDenyAll = (on: boolean) =>
  db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: on ? "1" : "0" })).execute();
const put = (payload: unknown) => app.inject({ method: "PUT", url: "/api/v1/acquisition/opt-ins", headers: { cookie }, payload: payload as Record<string, unknown> });
const get = () => app.inject({ url: "/api/v1/acquisition/opt-ins", headers: { cookie } });

async function languageProfile(name: string): Promise<string> {
  const id = randomUUID();
  await db.insertInto("language_profiles").values({ id, name, requirements: JSON.stringify([{ language: "nl", forced: "no", hearingImpaired: "no" }]),
    audio_exclusions: "[]", equivalences: "{}", created_at: nowIso() }).execute();
  return id;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-opt-ins-"));
  dbCtx = await createSqliteTestDb();
  db = dbCtx.handle.db;
  runtime = createRuntime(db, { dataDir: tmp, pollMs: 30 });
  app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }), dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  await setDenyAll(false);
});

describe("opt-in acquisition rules", () => {
  it("only applies an explicitly approved subtitle profile to tagged titles and allows clearing it", async () => {
    const key = "tagSubtitleProfile";
    const tag = await createTag(db, "Family");
    const rule = { tagId: tag.id, profileId: await languageProfile("Family captions") };
    const file = await new FileAssetRepository(db).upsertByPath({ path: path.join(tmp, "family.mkv"), sizeBytes: 10 });
    const movie = await new MovieRepository(db).create({ title: "Test" });
    const edition = await db.selectFrom("movie_editions").select("id")
      .where("movie_identity_id", "=", movie).executeTakeFirstOrThrow();
    await db.insertInto("movie_edition_files").values({ edition_id: edition.id, file_asset_id: file.id }).execute();
    const fallback: LanguageProfile = { id: "fallback", name: "Fallback", requirements: [], audioExclusions: [], equivalences: {} };
    const inventory = new SubtitleInventory(db);
    const effective = async () => (await inventory.effectiveProfile(file.id, fallback)).profile.id;
    const initial = await effective();
    expect((await get()).json()).toMatchObject({ subtitleTags: expect.arrayContaining([tag]), tagSubtitleProfile: null });
    await setDenyAll(true);
    expect((await put({ key, rule })).statusCode).toBe(503);
    await setDenyAll(false);
    expect((await put({ key, rule: { ...rule, tagId: -1 } })).statusCode).toBe(400);
    expect((await put({ key, rule: { ...rule, tagId: tag.id + 1000 } })).statusCode).toBe(404);
    expect((await put({ key, rule: { ...rule, profileId: "unknown" } })).statusCode).toBe(404);
    const saved = await put({ key, rule });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().tagSubtitleProfile).toEqual({ ...rule, missing: false });
    expect(await effective()).toBe(initial);
    await setTags(db, `movie:${movie}`, [tag.id]);
    expect(await effective()).toBe(rule.profileId);
    const filler = Array.from({ length: 201 }, (_, i) => ({
      id: randomUUID(), name: `AAA ${i}`, requirements: "[]", audio_exclusions: "[]", equivalences: "{}", created_at: nowIso(),
    }));
    await db.insertInto("language_profiles").values(filler).execute();
    try {
      expect((await get()).json().languageProfiles).toContainEqual({ id: rule.profileId, name: "Family captions" });
    } finally {
      await db.deleteFrom("language_profiles").where("id", "in", filler.map(row => row.id)).execute();
    }
    await db.updateTable("app_settings").set({ value: "invalid" }).where("key", "=", "subtitles.tagProfile").execute();
    expect((await get()).json()).toMatchObject({ tagSubtitleProfileInvalid: true, tagSubtitleProfile: null });
    expect((await put({ key, rule: null })).json()).toMatchObject({ tagSubtitleProfileInvalid: false, tagSubtitleProfile: null });
    expect(await effective()).toBe(initial);
  });

  it("are all off by default and refuse writes under deny-all", async () => {
    const read = await get();
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({ holdGrabs: false, foreignAudioSubtitleProfile: null, familyDutchAudioScore: null, upgradeStop: {} });
    await setDenyAll(true);
    expect((await put({ key: "holdGrabs", enabled: true })).statusCode).toBe(503);
    await setDenyAll(false);
    expect((await get()).json().holdGrabs).toBe(false);
    const on = await put({ key: "holdGrabs", enabled: true });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json().holdGrabs).toBe(true);
    expect((await put({ key: "holdGrabs", enabled: false })).json().holdGrabs).toBe(false);
    expect((await put({ key: "familyDutchAudioScore", score: 0 })).statusCode).toBe(400);
    expect((await put({ key: "familyDutchAudioScore", score: 250 })).json().familyDutchAudioScore).toBe(250);
    expect((await put({ key: "familyDutchAudioScore", score: null })).json().familyDutchAudioScore).toBeNull();
  });

  it("keeps a free-space floor for imports, offers the donor's floor and applies a change at once", async () => {
    const policy = withImportFloor({ preferHardlink: true, allowReflink: true, allowMove: true });
    expect((await get()).json().importMinFreeSpace).toEqual({ bytes: null, defaultBytes: DEFAULT_IMPORT_MIN_FREE_BYTES, donors: [] });
    expect(policy.minFreeBytes).toBe(DEFAULT_IMPORT_MIN_FREE_BYTES);
    const report = (app: string, at: string, plan: unknown) => db.insertInto("migration_reports").values({
      id: randomUUID(), source_app: app, source_version: "4", source_location: `http://${app}.fixture`, mode: "preview",
      plan: JSON.stringify(plan), result: null, created_at: at, plan_hash: null }).execute();
    await report("sonarr", "2026-12-01T00:00:00.000Z", { importMinFreeBytes: 1024 });
    await report("sonarr", "2026-12-02T00:00:00.000Z", { importMinFreeBytes: 100 * 1024 ** 3 });
    await report("radarr", "2026-12-02T00:00:00.000Z", { items: [] });
    await report("lidarr", "2026-12-02T00:00:00.000Z", { importMinFreeBytes: 5 });
    expect((await get()).json().importMinFreeSpace.donors).toEqual([
      { app: "sonarr", location: "http://sonarr.fixture", bytes: 100 * 1024 ** 3, at: "2026-12-02T00:00:00.000Z" },
    ]);
    await setDenyAll(true);
    expect((await put({ key: "importMinFreeSpace", bytes: 1 })).statusCode).toBe(503);
    await setDenyAll(false);
    expect((await put({ key: "importMinFreeSpace", bytes: -1 })).statusCode).toBe(400);
    const set = await put({ key: "importMinFreeSpace", bytes: 100 * 1024 ** 3 });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().importMinFreeSpace.bytes).toBe(100 * 1024 ** 3);
    expect(policy.minFreeBytes).toBe(100 * 1024 ** 3);
    expect({ ...policy, allowMove: false }.minFreeBytes).toBe(100 * 1024 ** 3);
    expect((await put({ key: "importMinFreeSpace", bytes: null })).json().importMinFreeSpace.bytes).toBeNull();
    expect(importFloorBytes()).toBe(DEFAULT_IMPORT_MIN_FREE_BYTES);
  });

  it("stores the propers/repacks preference per library, offers the donor's and puts it in the decision policy", async () => {
    await ensureDefaultPolicies(db);
    expect((await get()).json().revisionPreference).toEqual({ donors: [] });
    expect((await loadDefaultPolicy(db)).revisionPreference).toBeUndefined();
    await db.insertInto("migration_reports").values({ id: randomUUID(), source_app: "sonarr", source_version: "4",
      source_location: "http://sonarr.fixture", mode: "preview", plan: JSON.stringify({ revisionPreference: "doNotPrefer" }),
      result: null, created_at: nowIso(), plan_hash: null }).execute();
    expect((await get()).json().revisionPreference.donors).toMatchObject([{ app: "sonarr", value: "doNotPrefer" }]);
    expect((await put({ key: "revisionPreference", library: "series", value: "sometimes" })).statusCode).toBe(400);
    await setDenyAll(true);
    expect((await put({ key: "revisionPreference", library: "series", value: "doNotPrefer" })).statusCode).toBe(503);
    await setDenyAll(false);
    const set = await put({ key: "revisionPreference", library: "series", value: "doNotPrefer" });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().revisionPreference).toMatchObject({ series: "doNotPrefer" });
    expect((await loadDefaultPolicy(db)).revisionPreference).toEqual({ series: "doNotPrefer", anime: "doNotPrefer" });
    await put({ key: "revisionPreference", library: "movie", value: "preferAndUpgrade" });
    expect((await loadDefaultPolicy(db)).revisionPreference).toEqual({ series: "doNotPrefer", anime: "doNotPrefer" });
    await put({ key: "revisionPreference", library: "series", value: null });
    expect((await get()).json().revisionPreference).toEqual({ donors: expect.any(Array) });
    expect((await loadDefaultPolicy(db)).revisionPreference).toBeUndefined();
  });

  it("FE014: per-profile stop rules are stored, cleared, and decide only on evidence", async () => {
    const profileId = randomUUID();
    await db.insertInto("quality_profiles").values({ id: profileId, name: "HD", items: JSON.stringify(["WEBDL-1080p"]), cutoff: "WEBDL-1080p", upgrades_allowed: 1,
      min_format_score: 0, cutoff_format_score: null, format_scores: "{}", size_limits: "{}", created_at: nowIso(), updated_at: nowIso() }).execute();
    const saved = await put({ key: "upgradeStop", qualityProfileId: profileId, rule: { watched: true, afterYears: 5 } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().upgradeStop[profileId]).toEqual({ watched: true, afterYears: 5 });
    expect((await put({ key: "upgradeStop", qualityProfileId: profileId, rule: { watched: false, afterYears: null } })).json().upgradeStop).toEqual({});
    expect((await put({ key: "upgradeStop", qualityProfileId: "missing-profile", rule: { watched: true, afterYears: null } })).statusCode).toBe(404);
    const now = new Date("2026-11-10T00:00:00Z");
    const rule = { watched: true, afterYears: 3 };
    expect(upgradeStopReason(undefined, { watched: true, firstFileAt: "2001-01-01T00:00:00Z" }, now)).toBeNull();
    expect(upgradeStopReason(rule, { watched: true, firstFileAt: null }, now)).toBe("watched");
    expect(upgradeStopReason(rule, { watched: false, firstFileAt: "2020-01-01T00:00:00Z" }, now)).toBe("age");
    expect(upgradeStopReason(rule, { watched: false, firstFileAt: "2025-01-01T00:00:00Z" }, now)).toBeNull();
    expect(upgradeStopReason(rule, { watched: false, firstFileAt: null }, now)).toBeNull();
    expect(upgradeStopReason({ watched: false, afterYears: null }, { watched: true, firstFileAt: "2001-01-01T00:00:00Z" }, now)).toBeNull();
    expect(parseUpgradeStopRules("not json")).toEqual({});
    expect(parseUpgradeStopRules(JSON.stringify({ p: { watched: "yes" } }))).toEqual({});
  });

  it("FE014: the explanation reports configured rules and what they decide for a title", async () => {
    const movieId = await new MovieRepository(db).create({ title: "Explained", year: 1999 });
    const off = await app.inject({ url: `/api/v1/acquisition/upgrade-stop/movie/${movieId}`, headers: { cookie } });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toEqual({ configured: [], items: 0, stopped: { watched: 0, age: 0 } });
  });

  it("FE021: the foreign-audio profile applies only to files whose audio is entirely outside nl/en", async () => {
    expect(foreignAudioOnly(["kor"])).toBe(true);
    expect(foreignAudioOnly(["kor", "eng"])).toBe(false);
    expect(foreignAudioOnly(["dut"])).toBe(false);
    expect(foreignAudioOnly(["und"])).toBe(false);
    expect(foreignAudioOnly([null])).toBe(false);
    expect(foreignAudioOnly([])).toBe(false);
    const first = await languageProfile("Aaa first");
    const dutchSubs = await languageProfile("Dutch subtitles required");
    const fallback: LanguageProfile = { id: first, name: "Aaa first", requirements: [], audioExclusions: [], equivalences: {} };
    const korean = await new FileAssetRepository(db).upsertByPath({ path: path.join(tmp, "korean.mkv"), sizeBytes: 10 });
    await db.updateTable("file_assets").set({ media_info: JSON.stringify({ analyzedAt: nowIso(), audio: [{ language: "kor" }], subtitles: [] }) }).where("id", "=", korean.id).execute();
    const english = await new FileAssetRepository(db).upsertByPath({ path: path.join(tmp, "english.mkv"), sizeBytes: 10 });
    await db.updateTable("file_assets").set({ media_info: JSON.stringify({ analyzedAt: nowIso(), audio: [{ language: "eng" }], subtitles: [] }) }).where("id", "=", english.id).execute();
    for (const file of [korean, english]) {
      const movie = await new MovieRepository(db).create({ title: `Movie ${file.id}` });
      const edition = await db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", movie).executeTakeFirstOrThrow();
      await db.insertInto("movie_edition_files").values({ edition_id: edition.id, file_asset_id: file.id }).execute();
    }
    const inventory = new SubtitleInventory(db);
    const before = (await inventory.effectiveProfile(korean.id, fallback)).profile.id;
    expect(before).not.toBe(dutchSubs); // default path unchanged
    const set = await put({ key: "foreignAudioSubtitleProfile", profileId: dutchSubs });
    expect(set.statusCode, set.body).toBe(200);
    expect((await inventory.effectiveProfile(korean.id, fallback)).profile.id).toBe(dutchSubs);
    expect((await inventory.effectiveProfile(english.id, fallback)).profile.id).toBe(before);
    await put({ key: "foreignAudioSubtitleProfile", profileId: null });
    expect((await inventory.effectiveProfile(korean.id, fallback)).profile.id).toBe(before);
  });

  it("FE082: held grabs are listed and released as a fresh search only once the client answers", async () => {
    const clientId = randomUUID(), now = nowIso();
    await db.insertInto("download_clients").values({ id: clientId, name: "Down client", kind: "held-fixture", enabled: 1, priority: 0,
      host: "fixture.invalid", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: now, updated_at: now }).execute();
    const ref = `movie:${randomUUID()}`;
    for (const [index, resource] of [ref, ref, `adult-scene:${randomUUID()}`].entries())
      await db.insertInto("held_grabs").values({ id: randomUUID(), resource_ref: resource, representation_slot: null, release_title: `Held ${index}`,
        download_client_id: clientId, correlation_id: randomUUID(), status: "held", held_at: now, released_at: null, search_job_id: null }).execute();
    const listed = await app.inject({ url: "/api/v1/downloads/held-grabs", headers: { cookie } });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().held.map((row: { title: string }) => row.title).sort()).toEqual(["Held 0", "Held 1"]);
    let up = false;
    const registry = new AdapterRegistry();
    registry.register({ kind: "held-fixture", capabilities: capabilityTable("torrent", {}), testConnection: async () => ({ ok: up }),
      add: async () => { throw new Error("never"); }, getJobs: async () => [] });
    const searches: string[] = [];
    const deps = { registry, allowed: async () => true, enqueueSearch: async (resourceRef: string) => { searches.push(resourceRef); return randomUUID(); } };
    expect(await releaseHeldGrabs(db, deps)).toEqual({ released: 0, stillHeld: 3 });
    expect(await releaseHeldGrabs(db, { ...deps, allowed: async () => false })).toEqual({ released: 0, stillHeld: 3 });
    up = true;
    expect(await releaseHeldGrabs(db, deps)).toEqual({ released: 3, stillHeld: 0 });
    // one search per distinct item, never a replay of the held release
    expect(searches).toHaveLength(2);
    expect(searches).toContain(ref);
    expect(searches.some((s) => s.startsWith("adult-scene:"))).toBe(true);
    expect((await app.inject({ url: "/api/v1/downloads/held-grabs", headers: { cookie } })).json().held).toEqual([]);
  });
});

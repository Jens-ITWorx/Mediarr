import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { RepresentationProfileRepository, RootFolderRepository, SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { captureMigrationScope, type MigrationScope } from "./services/migrationScope.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { ensureDefaultRepresentations } from "./services/representations.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

const nativeBase = "/compat/sonarr-library/api/v3";
const hdBase = "/compat/sonarr/api/v3";
const nativeQuality = { id: "aaaa1111-1111-4111-8111-111111111111", name: "Imported series quality" };
const ambiguousQuality = { id: "aaaa2222-2222-4222-8222-222222222222", name: "Ambiguous series quality" };
const otherRootQuality = { id: "aaaa3333-3333-4333-8333-333333333333", name: "Other root series quality" };

let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let tempDir: string;
let seriesRoot: string;
let otherRoot: string;
let seriesRootId: string;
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

function seriesPayload(tvdbId: number, qualityProfileId: number, rootFolderPath: string) {
  return {
    tvdbId,
    title: `Native series ${tvdbId}`,
    year: 2026,
    monitored: true,
    qualityProfileId,
    rootFolderPath,
    seasons: [
      { seasonNumber: 1, monitored: true },
      { seasonNumber: 2, monitored: false },
    ],
    addOptions: { searchForMissingEpisodes: false },
  };
}

function postNativeSeries(payload: ReturnType<typeof seriesPayload>) {
  return app.inject({
    method: "POST",
    url: nativeBase + "/series",
    headers: apiKey(nativeKey),
    payload,
  });
}

function postCommand(payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: nativeBase + "/command",
    headers: apiKey(nativeKey),
    payload,
  });
}

const takeoverKey = "migration.takeover.state";
const denyAllKey = "runtime.denyAllSideEffects";

async function withTakeoverSettings(
  run: (setMode: (mode: "observe" | "partial", version: number, scope?: MigrationScope) => Promise<void>) => Promise<void>
) {
  const db = ctx.handle.db;
  const keys = [takeoverKey, denyAllKey];
  const originalSettings = await db.selectFrom("app_settings").selectAll().where("key", "in", keys).execute();
  const setting = async (key: string, value: string) => {
    const row = { key, value, updated_at: nowIso() };
    await db.insertInto("app_settings").values(row).onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value, updated_at: row.updated_at })).execute();
  };
  try {
    await run(async (mode, version, scope) => {
      await setting(denyAllKey, "1");
      await setting(takeoverKey, JSON.stringify({
        mode, version, updatedAt: nowIso(), reportId: null, ...(scope ? { scope } : {}),
      }));
    });
  } finally {
    await db.deleteFrom("app_settings").where("key", "in", keys).execute();
    if (originalSettings.length) await db.insertInto("app_settings").values(originalSettings).execute();
  }
}

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "mediarr-sonarr-library-compat-")));
  seriesRoot = path.join(tempDir, "series");
  otherRoot = path.join(tempDir, "other-series");
  mkdirSync(seriesRoot);
  mkdirSync(otherRoot);
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tempDir,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(ctx.handle.db, {
    dataDir: tempDir,
    libraryRoots: { movie: path.join(tempDir, "films"), series: seriesRoot },
  });
  app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(tempDir, "no-dist") });
  await app.ready();
  await ensureDefaultPolicies(ctx.handle.db);
  await ensureDefaultRepresentations(ctx.handle.db, runtime.libraryRoots);
  const now = nowIso();
  for (const policy of [nativeQuality, ambiguousQuality, otherRootQuality]) {
    await ctx.handle.db.insertInto("quality_profiles").values({
      id: policy.id,
      name: policy.name,
      items: JSON.stringify(["Bluray-1080p"]),
      cutoff: "Bluray-1080p",
      upgrades_allowed: 1,
      min_format_score: 0,
      cutoff_format_score: null,
      format_scores: "{}",
      size_limits: "{}",
      created_at: now,
      updated_at: now,
    }).execute();
  }
  const roots = new RootFolderRepository(ctx.handle.db);
  const existingRoot = (await roots.list("series")).find((folder) => folder.path === seriesRoot);
  seriesRootId = existingRoot?.id ?? await roots.create({ domain: "series", path: seriesRoot, label: "Series" });
  const otherRootId = await roots.create({ domain: "series", path: otherRoot, label: "Other Series" });
  const profiles = new RepresentationProfileRepository(ctx.handle.db);
  selectedSetupId = await profiles.create({
    name: "Imported Sonarr Library",
    domain: "series",
    slots: [{ key: "default", label: "Default", required: true, rootFolderId: seriesRootId, qualityProfileId: nativeQuality.id, clientTag: null }],
  });
  await profiles.create({
    name: "Ambiguous A",
    domain: "series",
    slots: [{ key: "default", label: "Default", required: true, rootFolderId: seriesRootId, qualityProfileId: ambiguousQuality.id, clientTag: null }],
  });
  await profiles.create({
    name: "Ambiguous B",
    domain: "series",
    slots: [{ key: "default", label: "Default", required: true, rootFolderId: seriesRootId, qualityProfileId: ambiguousQuality.id, clientTag: null }],
  });
  await profiles.create({
    name: "Other Root Setup",
    domain: "series",
    slots: [{ key: "default", label: "Default", required: true, rootFolderId: otherRootId, qualityProfileId: otherRootQuality.id, clientTag: null }],
  });

  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "a-very-strong-password-123" },
  });
  const cookie = setup.cookies[0]!;
  const issue = async (scope: "compat:sonarr-library" | "compat:sonarr") => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/tokens",
      cookies: { [cookie.name]: cookie.value },
      payload: { name: scope, scopes: [scope] },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ token: string }>().token;
  };
  nativeKey = await issue("compat:sonarr-library");
  hdKey = await issue("compat:sonarr");
});

afterAll(async () => {
  if (runtime) await runtime.stop();
  if (app) await app.close();
  if (ctx) await ctx.cleanup();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Sonarr native series library compatibility", () => {
  it("advertises only unique single-slot default setups at the canonical series root", async () => {
    const status = await app.inject({ url: nativeBase + "/system/status", headers: apiKey(nativeKey) });
    expect(status.statusCode, status.body).toBe(200);
    expect(status.json()).toMatchObject({ appName: "Sonarr", urlBase: "/compat/sonarr-library", mediarr: true });

    const roots = await app.inject({ url: nativeBase + "/rootfolder", headers: apiKey(nativeKey) });
    expect(roots.statusCode, roots.body).toBe(200);
    expect(roots.json()).toEqual([expect.objectContaining({ path: seriesRoot })]);

    const nativeProfiles = await listQualities(nativeBase, nativeKey);
    expect(nativeProfiles.map((p) => p.name)).toContain(nativeQuality.name);
    expect(nativeProfiles.map((p) => p.name)).not.toContain(ambiguousQuality.name);
    expect(nativeProfiles.map((p) => p.name)).not.toContain(otherRootQuality.name);

    const hdProfiles = await listQualities(hdBase, hdKey);
    expect(hdProfiles.map((p) => p.name)).toContain(ambiguousQuality.name);
  });

  it("binds added series to the unique single-slot profile and refuses wrong roots or ambiguous profiles", async () => {
    const nativeProfiles = await listQualities(nativeBase, nativeKey);
    const hdProfiles = await listQualities(hdBase, hdKey);
    const valid = nativeProfiles.find((p) => p.name === nativeQuality.name)!;
    const ambiguous = hdProfiles.find((p) => p.name === ambiguousQuality.name)!;

    const wrongRoot = await postNativeSeries(seriesPayload(550001, valid.id, otherRoot));
    expect(wrongRoot.statusCode, wrongRoot.body).toBe(409);

    const wrongProfile = await postNativeSeries(seriesPayload(550002, ambiguous.id, seriesRoot));
    expect(wrongProfile.statusCode, wrongProfile.body).toBe(409);

    const created = await postNativeSeries(seriesPayload(550003, valid.id, seriesRoot));
    expect(created.statusCode, created.body).toBe(201);
    const row = await ctx.handle.db
      .selectFrom("series")
      .innerJoin("external_aliases", "external_aliases.identity_id", "series.identity_id")
      .select(["series.identity_id", "series.representation_profile_id"])
      .where("external_aliases.provider", "=", "tvdb")
      .where("external_aliases.value", "=", "550003")
      .executeTakeFirstOrThrow();
    expect(row.representation_profile_id).toBe(selectedSetupId);
  });

  it("validates library search commands and enforces Observe and Partial takeover scope", async () => {
    const nativeProfiles = await listQualities(nativeBase, nativeKey);
    const valid = nativeProfiles.find((p) => p.name === nativeQuality.name)!;
    const created = await postNativeSeries(seriesPayload(550010, valid.id, seriesRoot));
    expect(created.statusCode, created.body).toBe(201);
    const seriesCompatId = created.json<{ id: number }>().id;

    const row = await ctx.handle.db
      .selectFrom("external_aliases")
      .select("identity_id")
      .where("provider", "=", "tvdb")
      .where("namespace", "=", "series")
      .where("value", "=", "550010")
      .executeTakeFirstOrThrow();
    const repo = new SeriesRepository(ctx.handle.db);
    await repo.addEpisode(row.identity_id, { seasonNumber: 1, episodeNumber: 1, title: "Pilot", monitored: true });
    const seasonRef = `season:${row.identity_id}:1`;

    // Validation and unmonitored season checks
    expect((await postCommand({ name: "UnknownCommand", seriesId: seriesCompatId })).statusCode).toBe(400);
    expect((await postCommand({ name: "SeasonSearch", seriesId: seriesCompatId })).statusCode).toBe(400);
    expect((await postCommand({ name: "SeasonSearch", seriesId: 999999, seasonNumber: 1 })).statusCode).toBe(404);
    expect((await postCommand({ name: "SeasonSearch", seriesId: seriesCompatId, seasonNumber: 2 })).statusCode).toBe(409);

    const search = vi.spyOn(runtime.commands, "requestAcquisitionSearch")
      .mockResolvedValue({ enqueued: true, jobId: "job-sonarr-lib", reason: "ok" } as never);
    try {
      await withTakeoverSettings(async (setMode) => {
        // Observe denies commands
        await setMode("observe", 1);
        expect((await postCommand({ name: "SeasonSearch", seriesId: seriesCompatId, seasonNumber: 1 })).statusCode).toBe(503);

        // Partial with reviewed season scope allows only the reviewed season
        const scope = await captureMigrationScope(ctx.handle.db, {
          version: 3,
          domain: "series",
          rootFolderIds: [seriesRootId],
          selections: [{ resourceRef: seasonRef, slotKey: "default" }],
        });
        await setMode("partial", 2, scope);

        const ok = await postCommand({ name: "SeasonSearch", seriesId: seriesCompatId, seasonNumber: 1 });
        expect(ok.statusCode, ok.body).toBe(201);
        expect(search).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            domain: "series",
            identityId: row.identity_id,
            child: { season: 1 },
            representationSlot: "default",
          }),
          expect.any(String),
          "acquire.search"
        );
      });
    } finally {
      search.mockRestore();
    }
  });
});

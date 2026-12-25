import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { QUALITIES } from "@mediarr/release-engine";
import { FileAssetRepository, IdentityRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { readArrSnapshot, type MigrationPlan, type ArrProfileTarget } from "@mediarr/migration";
import * as migration from "@mediarr/migration";
import { SafeHttpClient } from "@mediarr/networking";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import * as radarrLinksRules from "./routes/radarrLinksRules.js";
import * as sourceLinks from "./services/sourceLinks.js";

let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let donor: Server;
let donorUrl: string;
let tmp: string;
let cookie: string;
let maximum = 30;
let definitionsUnavailable = false;
let movieId = 987654;
let scopedFixture = false;
let linksRulesFixture: { id: number; name: string; enabled: boolean; tags: string[];
  indexerId: number; required: string[]; ignored: string[] }[] | null = null;
let sonarrMetadataFixture: { path: string; size: number; tvdbId: number; title?: string } | null = null;
let sonarrProviderFixture: { path: string; size: number; tvdbIds: number[] }[] | null = null;
const apiKey = "owned-policy-fixture";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-arr-policy-"));
  donor = createServer((req, res) => {
    if (req.headers["x-api-key"] !== apiKey) {
      res.statusCode = 401;
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (sonarrProviderFixture) {
      if (pathname === "/api/v3/releaseprofile") { res.statusCode = 503; res.end("{}"); return; }
      if (pathname === "/api/v3/series") {
        res.end(JSON.stringify([{ id: 73, tvdbId: 450022, title: "Provider fixture" }]));
        return;
      }
      if (pathname === "/api/v3/episodefile") {
        res.end(JSON.stringify(sonarrProviderFixture.map(({ path, size }, index) =>
          ({ id: 60 + index, seasonNumber: 1, path, size }))));
        return;
      }
      if (pathname === "/api/v3/episode") {
        res.end(JSON.stringify(sonarrProviderFixture.flatMap(({ tvdbIds }, index) =>
          tvdbIds.map((tvdbId, episode) => ({
            episodeFileId: 60 + index, seasonNumber: 1, episodeNumber: 90 + index * 3 + episode, tvdbId,
          })))));
        return;
      }
    }
    if (sonarrMetadataFixture) {
      if (pathname === "/api/v3/releaseprofile") {
        res.statusCode = 503;
        res.end("{}");
        return;
      }
      if (pathname === "/api/v3/series") {
        res.end(JSON.stringify([{ id: 72, tvdbId: 450021, title: "Metadata fixture" }]));
        return;
      }
      if (pathname === "/api/v3/episodefile") {
        res.end(JSON.stringify([{ id: 51, seasonNumber: 1, ...sonarrMetadataFixture }]));
        return;
      }
      if (pathname === "/api/v3/episode") {
        res.end(JSON.stringify([{
          episodeFileId: 51, seasonNumber: 1, episodeNumber: 3,
          tvdbId: sonarrMetadataFixture.tvdbId,
          title: sonarrMetadataFixture.title ?? "Reviewed replacement", airDate: "2026-10-05",
        }]));
        return;
      }
    }
    if (linksRulesFixture && pathname === "/api/v3/releaseprofile") {
      res.end(JSON.stringify(linksRulesFixture));
      return;
    }
    if (pathname === "/api/v3/system/status") {
      res.end(JSON.stringify({ version: "fixture" }));
      return;
    }
    if (pathname === "/api/v3/qualityprofile") {
      res.end(
        JSON.stringify([
          {
            id: 12,
            name: scopedFixture ? "Legacy scoped fixture" : "Reviewed donor quality",
            cutoff: 1,
            items: QUALITIES.map((name, i) => ({ quality: { id: i + 1, name }, allowed: true })),
            ...(scopedFixture ? { formatItems: [{ format: 701, score: 42 }] } : {}),
          },
        ])
      );
      return;
    }
    if (scopedFixture && pathname === "/api/v3/customformat") {
      res.end(JSON.stringify([{ id: 701, name: "Scoped title fixture", specifications: [
        { implementation: "ReleaseTitleSpecification", required: true,
          fields: [{ name: "value", value: "donor-fixture" }] },
      ] }]));
      return;
    }
    if (scopedFixture && pathname === "/api/v3/tag") {
      res.end(JSON.stringify([{ id: 318, label: "outside-scoped-repair" }]));
      return;
    }
    if (pathname === "/api/v3/qualitydefinition") {
      if (definitionsUnavailable) {
        res.statusCode = 503;
        res.end();
        return;
      }
      res.end(
        JSON.stringify(
          QUALITIES.map((name, i) => ({
            id: 100 + i,
            quality: { id: i + 1, name },
            title: "Editable display title",
            minSize: 10,
            preferredSize: 20,
            maxSize: maximum,
          }))
        )
      );
      return;
    }
    if (pathname === "/api/v3/movie") {
      res.end(
        JSON.stringify([
          {
            id: 1,
            tmdbId: movieId,
            title: "Owned policy fixture",
            hasFile: false,
            qualityProfileId: 12,
            monitored: false,
          },
        ])
      );
      return;
    }
    res.end("[]");
  });
  await new Promise<void>((resolve) => donor.listen(0, "127.0.0.1", resolve));
  const address = donor.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  donorUrl = `http://127.0.0.1:${address.port}`;
  ctx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(ctx.handle.db, { dataDir: tmp, appConfig: config });
  app = await buildApp({
    config,
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "owned-policy-fixture-password" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  await new Promise<void>((resolve) => donor.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
});

it("offers the explicit Radarr links-and-rules preview only to a current administrator", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/migration/radarr/links-rules/preview",
    payload: { url: donorUrl, apiKey },
  });
  expect(response.statusCode).toBe(401);
});

it("removes exactly one reviewed Radarr rejection phrase in Observe", async () => {
  const db = ctx.handle.db;
  const route = "/api/v1/migration/radarr/links-rules";
  const preview = (removeIgnoredPhrase?: string) => app.inject({
    method: "POST", url: route + "/preview", headers: { cookie },
    payload: { url: donorUrl, apiKey, ...(removeIgnoredPhrase ? { removeIgnoredPhrase } : {}) },
  });
  const apply = (reportId: string) => app.inject({
    method: "POST", url: route + "/apply", headers: { cookie }, payload: { reportId, apiKey },
  });
  await runtime.mode.setObserve(true);
  linksRulesFixture = [{
    id: 965, name: "Radarr phrase witness", enabled: true, tags: [], indexerId: 0,
    required: [], ignored: ["remux", "ai", "joy"],
  }];
  try {
    const initial = await preview();
    expect((await apply(initial.json().reportId)).statusCode).toBe(200);
    const readRules = () => db.selectFrom("release_restrictions").selectAll().orderBy("id").execute();
    const before = await readRules();
    const oldRule = before.find(row => row.name === "Radarr phrase witness (reject)")!;
    linksRulesFixture[0]!.ignored = ["remux", "joy"];
    const reviewed = await preview("ai");
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    expect(reviewed.json()).toMatchObject({
      links: 0, removedPhrase: { ruleName: oldRule.name, value: "ai" },
    });
    const reportId = reviewed.json().reportId;
    linksRulesFixture[0]!.ignored = ["remux", "new"];
    expect((await apply(reportId)).statusCode).toBe(409);
    expect(await readRules()).toEqual(before);
    linksRulesFixture[0]!.ignored = ["remux", "joy"];
    const result = await apply(reportId);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ linksCreated: 0, rulesCreated: 0, rulesUpdated: 1 });
    expect((await apply(reportId)).json()).toEqual(result.json());
    const after = await readRules();
    const updated = after.find(row => row.id === oldRule.id)!;
    expect(after.filter(row => row.id !== oldRule.id)).toEqual(before.filter(row => row.id !== oldRule.id));
    expect(updated).toEqual({
      ...oldRule, version: oldRule.version + 1, updated_at: updated.updated_at,
      alternatives: JSON.stringify([{ type: "phrase", value: "remux" }, { type: "phrase", value: "joy" }]),
    });
  } finally {
    linksRulesFixture = null;
  }
});

it("reviews and applies only the enabled Sonarr release restriction in Observe", async () => {
  const db = ctx.handle.db;
  await runtime.mode.setObserve(true);
  linksRulesFixture = [
    { id: 920, name: "Sonarr active witness", enabled: true, tags: [], indexerId: 0, required: [], ignored: ["hold-me"] },
    { id: 921, name: "Sonarr disabled witness", enabled: false, tags: [], indexerId: 0, required: [], ignored: ["ignored"] },
  ];
  try {
    const url = "/api/v1/migration/sonarr/links-rules";
    const payload = { url: donorUrl, apiKey };
    expect((await app.inject({ method: "POST", url: url + "/preview", payload })).statusCode).toBe(401);
    const preview = await app.inject({ method: "POST", url: url + "/preview", headers: { cookie }, payload });
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json<{ reportId: string; rules: unknown[] }>();
    expect(plan.rules).toHaveLength(1);
    expect(preview.body).not.toContain(apiKey);
    const apply = { method: "POST" as const, url: url + "/apply", headers: { cookie }, payload: { reportId: plan.reportId, apiKey } };
    const result = await app.inject(apply);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ linksCreated: 0, episodesCreated: 0, rulesCreated: 1 });
    expect((await app.inject(apply)).json()).toEqual(result.json());
    const rules = await db.selectFrom("release_restrictions").select(["name", "scope_id", "enabled"])
      .where("name", "like", "Sonarr % witness%").execute();
    expect(rules).toEqual([{ name: "Sonarr active witness (reject)", scope_id: "series", enabled: 1 }]);
  } finally {
    linksRulesFixture = null;
  }
});

it("reviews Sonarr without a typed key only through a kept source link", async () => {
  const db = ctx.handle.db;
  await runtime.mode.setObserve(true);
  const url = "/api/v1/migration/sonarr/links-rules/preview";
  const keyless = () => app.inject({ method: "POST", url, headers: { cookie }, payload: { url: donorUrl } });
  const refused = await keyless();
  expect(refused.statusCode, refused.body).toBe(409);
  expect(refused.json().message).toMatch(/keep this Sonarr as a source/);
  const kept = vi.spyOn(sourceLinks, "keptSourceKey").mockResolvedValue(apiKey);
  try {
    const preview = await keyless();
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.body).not.toContain(apiKey);
    expect(kept).toHaveBeenCalledWith(db, runtime.secretBox, "sonarr", donorUrl);
  } finally {
    kept.mockRestore();
  }
});

it("reviews and applies only the exact selected Sonarr file metadata in Observe", async () => {
  const db = ctx.handle.db;
  const series = new SeriesRepository(db);
  const owner = await series.create({ title: "Metadata fixture" });
  await new IdentityRepository(db).setExternalAlias(owner, {
    provider: "tvdb", namespace: "series", value: "450021",
  });
  await series.addSeason(owner, 1);
  const episode = await series.addEpisode(owner, {
    seasonNumber: 1, episodeNumber: 3, title: "Reviewed replacement", airDate: "2026-10-05",
  });
  const folder = "/Series-Metadata-Fixture";
  const filePath = folder + "/Fixture.S01E03.mkv";
  const mtime = "2026-11-01T09:00:00.000Z";
  await db.insertInto("root_folders").values({
    id: "sonarr-metadata-root", path: folder, domain: "series", label: "Fixture", created_at: mtime,
  }).execute();
  const inventory = new FileAssetRepository(db);
  const previous = await inventory.upsertByPath({
    path: filePath, mtime, sizeBytes: 10, deviceId: "17", inode: "1", linkCount: 1, quickHash: "old",
  });
  await series.mapFileToEpisodes(previous.id, [episode]);
  await runtime.mode.setObserve(true);
  sonarrMetadataFixture = { path: filePath, size: 20, tvdbId: 420001 };
  const physical = { mtime, sizeBytes: 20, deviceId: "17", inode: "2", linkCount: 1 };
  const inspect = vi.spyOn(radarrLinksRules, "inspectFile").mockResolvedValue(physical);
  const url = "/api/v1/migration/sonarr/links-rules";
  const action = (operation: "preview" | "apply", payload: object) =>
    app.inject({ method: "POST", url: url + "/" + operation, headers: { cookie }, payload });
  try {
    const rules = await db.selectFrom("release_restrictions").selectAll().orderBy("id").execute();
    const seen = await action("preview", { url: donorUrl, apiKey, refreshMetadataPaths: [filePath] });
    expect(seen.statusCode, seen.body).toBe(200);
    expect(seen.json()).toMatchObject({
      links: 0, episodes: 0, files: [], held: [], rules: [],
      metadataRefreshes: [{ path: filePath, before: { sizeBytes: 10, inode: "1" }, after: { sizeBytes: 20, inode: "2" } }],
    });
    expect(await inventory.get(previous.id)).toEqual(previous);
    const apply = { reportId: seen.json().reportId, apiKey };
    inspect.mockResolvedValue({ ...physical, inode: "3" });
    expect((await action("apply", apply)).statusCode).toBe(409);
    expect(await inventory.get(previous.id)).toEqual(previous);
    inspect.mockResolvedValue(physical);
    const applied = await action("apply", apply);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({
      linksCreated: 0, assetsCreated: 0, episodesCreated: 0, rulesCreated: 0, assetsRefreshed: 1,
    });
    expect((await action("apply", apply)).json()).toEqual(applied.json());
    expect(await inventory.get(previous.id)).toMatchObject({ size_bytes: 20, inode: "2", quick_hash: null });
    expect(await db.selectFrom("episode_file_mappings").selectAll().where("file_asset_id", "=", previous.id).execute())
      .toEqual([{ file_asset_id: previous.id, episode_identity_id: episode }]);
    expect(await db.selectFrom("release_restrictions").selectAll().orderBy("id").execute()).toEqual(rules);

    const identities = new IdentityRepository(db);
    await identities.setExternalAlias(owner, { provider: "tmdb", namespace: "series", value: "501" });
    await identities.setExternalAlias(episode, { provider: "tmdb", namespace: "episode", value: "503" });
    sonarrMetadataFixture = { path: filePath, size: 30, tvdbId: 420001, title: "Alternate donor title" };
    inspect.mockResolvedValue({ ...physical, sizeBytes: 30, inode: "3" });
    const preview = { url: donorUrl, apiKey, refreshMetadataPaths: [filePath] };
    const unverified = await action("preview", preview);
    expect(unverified.statusCode, unverified.body).toBe(200);
    expect(unverified.json()).toMatchObject({
      metadataRefreshes: [], held: [{ path: filePath, reason: "metadata-existing-owner-unverified" }],
    });
    const proof = { tmdbEpisodeId: "503", tmdbSeriesId: "501", season: 1, episode: 3 };
    const lookup = vi.spyOn(runtime.tmdb, "episodeIdentityByTvdb").mockResolvedValue(proof);
    try {
      const checked = await action("preview", { ...preview, verifyMetadataWithProvider: true });
      expect(checked.statusCode, checked.body).toBe(200);
      expect(checked.json().metadataRefreshes).toHaveLength(1);
      const confirm = { reportId: checked.json().reportId, apiKey };
      lookup.mockResolvedValueOnce({ ...proof, episode: 4 });
      expect((await action("apply", confirm)).statusCode).toBe(409);
      expect(await inventory.get(previous.id)).toMatchObject({ size_bytes: 20, inode: "2" });
      const confirmed = await action("apply", confirm);
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      expect(confirmed.json()).toMatchObject({ assetsRefreshed: 1, linksCreated: 0, episodesCreated: 0 });
      expect(await inventory.get(previous.id)).toMatchObject({ size_bytes: 30, inode: "3" });
      expect(await identities.findByExternalAlias("tvdb", "episode", "420001")).toEqual([]);
      expect(await db.selectFrom("episode_file_mappings").selectAll().where("file_asset_id", "=", previous.id).execute())
        .toEqual([{ file_asset_id: previous.id, episode_identity_id: episode }]);
    } finally {
      lookup.mockRestore();
    }
  } finally {
    inspect.mockRestore();
    sonarrMetadataFixture = null;
  }
});

it("links only provider-proven Sonarr targets and confirms an existing pack in Observe", async () => {
  const db = ctx.handle.db;
  const series = new SeriesRepository(db);
  const aliases = new IdentityRepository(db);
  const owner = await series.create({ title: "Provider fixture" });
  await aliases.setExternalAlias(owner, { provider: "tvdb", namespace: "series", value: "450022" });
  await aliases.setExternalAlias(owner, { provider: "tmdb", namespace: "series", value: "540022" });
  await series.addSeason(owner, 1);
  const episodeIds = [];
  for (const number of [1, 2, 3, 4]) {
    const id = await series.addEpisode(owner, { seasonNumber: 1, episodeNumber: number, title: "Episode " + number });
    episodeIds.push(id);
    await aliases.setExternalAlias(id, { provider: "tmdb", namespace: "episode", value: String(54000 + number) });
  }
  const root = "/Series-Provider-Fixture";
  const [freshPath, packPath, unselectedPath, alternatePath] =
    ["New", "Pack", "Unselected", "Other"].map((name) => root + "/" + name + ".mkv") as [string, string, string, string];
  const evidence = { sizeBytes: 90, mtime: "2026-11-01T09:00:00.000Z", deviceId: "180", linkCount: 1 };
  const inventory = new FileAssetRepository(db);
  await db.insertInto("root_folders").values({
    id: "sonarr-provider-root", path: root, domain: "series", label: "Fixture", created_at: evidence.mtime,
  }).execute();
  const pack = await inventory.upsertByPath({ path: packPath, ...evidence, inode: "2" });
  await series.mapFileToEpisodes(pack.id, episodeIds.slice(1, 3));
  await runtime.mode.setObserve(true);
  sonarrProviderFixture = [
    { path: freshPath, size: 90, tvdbIds: [44001] },
    { path: packPath, size: 90, tvdbIds: [44002, 44003] },
    { path: unselectedPath, size: 90, tvdbIds: [44004] },
  ];
  const inspect = vi.spyOn(radarrLinksRules, "inspectFile").mockImplementation(async (file) => ({
    ...evidence, inode: file === packPath ? "2" : "1",
  }));
  const resolve = vi.spyOn(runtime.tmdb, "episodeIdentityByTvdb").mockImplementation(async (tvdbId) => ({
    tmdbEpisodeId: String(Number(tvdbId) + 10000), tmdbSeriesId: "540022",
    season: 1, episode: Number(tvdbId) - 44000,
  }));
  const select = { url: donorUrl, apiKey, providerReview: [
    { path: freshPath, disposition: "link" }, { path: packPath, disposition: "retain" },
  ] };
  const url = "/api/v1/migration/sonarr/links-rules";
  const action = (operation: "preview" | "apply", payload: object) =>
    app.inject({ method: "POST", url: url + "/" + operation, headers: { cookie }, payload });
  const packLinks = () => db.selectFrom("episode_file_mappings").selectAll()
    .where("file_asset_id", "=", pack.id).orderBy("episode_identity_id").execute();
  try {
    const previous = await packLinks();
    expect((await action("preview", { ...select, refreshMetadataPaths: [freshPath] })).statusCode).toBe(400);
    resolve.mockRejectedValueOnce(new Error("ambiguous provider match"));
    // A refused file is held with its reason; the rest is reviewed, but Apply needs a clean preview.
    const refused = await action("preview", select);
    expect(refused.statusCode, refused.body).toBe(200);
    expect(refused.json().held).toEqual([expect.objectContaining({
      reason: "provider-review-refused",
      detail: "TMDB could not uniquely verify a selected Sonarr episode.",
    })]);
    expect(refused.json().providerReviewed).toHaveLength(1);
    const refusedApply = await action("apply", { reportId: refused.json().reportId, apiKey });
    expect(refusedApply.statusCode).toBe(409);
    expect(refusedApply.body).toContain("Remove the held files");
    const preview = await action("preview", select);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      links: 1, episodes: 0, held: [], rules: [],
      providerReviewed: [
        { path: freshPath, disposition: "link", episodeIds: episodeIds.slice(0, 1) },
        { path: packPath, disposition: "retain", episodeIds: episodeIds.slice(1, 3) },
      ],
    });
    expect(resolve).not.toHaveBeenCalledWith("44004");
    expect(await aliases.findByExternalAlias("tvdb", "episode", "44002")).toEqual([]);
    const apply = { reportId: preview.json().reportId, apiKey };
    const alternative = await inventory.upsertByPath({ path: alternatePath, ...evidence, inode: "3" });
    await series.mapFileToEpisodes(alternative.id, episodeIds.slice(0, 1));
    expect((await action("apply", apply)).statusCode).toBe(409);
    expect(await packLinks()).toEqual(previous);
    await db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", alternative.id).execute();
    inspect.mockImplementationOnce(async () => ({ ...evidence, inode: "9" }));
    expect((await action("apply", apply)).statusCode).toBe(409);
    const applied = await action("apply", apply);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({
      linksCreated: 1, assetsCreated: 1, episodesCreated: 0, rulesCreated: 0,
      retainedConfirmed: 1, aliasesVerified: 3,
    });
    expect((await action("apply", apply)).json()).toEqual(applied.json());
    expect(await packLinks()).toEqual(previous);
    expect(await inventory.get(pack.id)).toEqual(pack);
    expect(await aliases.findByExternalAlias("tvdb", "episode", "44002")).toEqual(episodeIds.slice(1, 2));
    expect(await db.selectFrom("file_assets").select("id").where("path", "=", unselectedPath)
      .executeTakeFirst()).toBeUndefined();
  } finally {
    sonarrProviderFixture = null;
    inspect.mockRestore();
    resolve.mockRestore();
  }
});

it("applies exactly the active Radarr restrictions in Observe and refuses source drift", async () => {
  const db = ctx.handle.db;
  await runtime.mode.setObserve(true);
  const fixture = (id: number, enabled: boolean) => ({ id, name: "Scoped witness " + id, enabled,
    tags: [], indexerId: 0, required: [], ignored: ["fixture-" + id] });
  linksRulesFixture = [fixture(911, true), fixture(912, true), fixture(913, false)];
  try {
    const original = await db.selectFrom("release_restrictions").select("id").execute();
    const preview = await app.inject({ method: "POST", url: "/api/v1/migration/radarr/links-rules/preview",
      headers: { cookie }, payload: { url: donorUrl, apiKey } });
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json<{ reportId: string; links: number; rules: unknown[] }>();
    expect(plan.links).toBe(0);
    expect(plan.rules).toHaveLength(2);
    const apply = { method: "POST" as const, url: "/api/v1/migration/radarr/links-rules/apply",
      headers: { cookie }, payload: { reportId: plan.reportId, apiKey } };
    linksRulesFixture[0]!.ignored = ["changed"];
    expect((await app.inject(apply)).statusCode).toBe(409);
    expect(await db.selectFrom("release_restrictions").select("id").execute()).toEqual(original);
    linksRulesFixture[0]!.ignored = ["fixture-911"];
    const result = await app.inject(apply);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ linksCreated: 0, rulesCreated: 2, rulesAlreadyPresent: 0 });
    expect((await app.inject(apply)).json()).toEqual(result.json());
    const rules = await db.selectFrom("release_restrictions").select(["name","enabled"])
      .where("name","like","Scoped witness %").orderBy("name").execute();
    expect(rules).toEqual([{ name: "Scoped witness 911 (reject)", enabled: 1 },
      { name: "Scoped witness 912 (reject)", enabled: 1 }]);
  } finally {
    linksRulesFixture = null;
  }
});

it("distinguishes an unreadable definition endpoint from a captured collection", async () => {
  const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });
  definitionsUnavailable = true;
  const missing = await readArrSnapshot(http, { app: "radarr", url: donorUrl, apiKey });
  expect(missing.qualityDefinitions).toBeNull();
  definitionsUnavailable = false;
  const captured = await readArrSnapshot(http, { app: "radarr", url: donorUrl, apiKey });
  expect(captured.qualityDefinitions).toHaveLength(QUALITIES.length);
});

it("returns a review conflict when preview storage detects drift after planning", async () => {
  const before = await ctx.handle.db.selectFrom("migration_reports").select("id").execute();
  const storage = vi.spyOn(migration, "storeReport").mockRejectedValueOnce(
    new migration.ArrProfileAssignmentError("Selected target profile changed; review again")
  );
  try {
    const response = await app.inject({
      method: "POST", url: "/api/v1/migration/arr/preview", headers: { cookie },
      payload: { app: "radarr", url: donorUrl, apiKey, arrSizePolicy: "native-reviewed" },
    });
    expect(storage).toHaveBeenCalledOnce();
    expect(response.statusCode, response.body).toBe(409);
    expect(response.body).toContain("review again");
    expect(await ctx.handle.db.selectFrom("migration_reports").select("id").execute()).toEqual(before);
  } finally {
    storage.mockRestore();
  }
});

it("requires explicit adaptation and binds its stored choice and definitions to apply", async () => {
  const request = { app: "radarr", url: donorUrl, apiKey };
  const blocked = await app.inject({
    method: "POST",
    url: "/api/v1/migration/arr/preview",
    headers: { cookie },
    payload: request,
  });
  expect(blocked.statusCode, blocked.body).toBe(200);
  const blockedPlan = blocked.json<{ plan: MigrationPlan }>().plan;
  expect(
    blockedPlan.items.filter((item) => item.kind === "movie" || item.kind === "quality-profile")
  ).toEqual([]);
  expect(blockedPlan.unsupported.length).toBeGreaterThan(0);

  const preview = await app.inject({
    method: "POST",
    url: "/api/v1/migration/arr/preview",
    headers: { cookie },
    payload: { ...request, arrSizePolicy: "native-reviewed" },
  });
  expect(preview.statusCode, preview.body).toBe(200);
  const { reportId, plan } = preview.json<{ reportId: string; plan: MigrationPlan }>();
  expect(plan.options?.arrSizePolicy).toBe("native-reviewed");
  expect(plan.items.some((item) => item.kind === "movie")).toBe(true);
  expect(JSON.stringify(plan)).not.toContain(apiKey);
  await app.inject({
    method: "PUT",
    url: "/api/v1/operations/mode",
    headers: { cookie },
    payload: { mode: "normal" },
  });
  maximum = 31;
  const drifted = await app.inject({
    method: "POST",
    url: "/api/v1/migration/arr/apply",
    headers: { cookie },
    payload: { reportId, apiKey },
  });
  expect(drifted.statusCode, drifted.body).toBe(409);
  expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toEqual([]);
  maximum = 30;
  const applied = await app.inject({
    method: "POST",
    url: "/api/v1/migration/arr/apply",
    headers: { cookie },
    payload: { reportId, apiKey },
  });
  expect(applied.statusCode, applied.body).toBe(200);
  expect(applied.json<{ result: { failed: unknown[] } }>().result.failed).toEqual([]);
  const movie = await ctx.handle.db.selectFrom("movies").selectAll().executeTakeFirstOrThrow();
  expect(movie.representation_profile_id).toBeTruthy();
});

it("reviews source-qualified existing targets, rejects drift/rebinding before backup and applies, all under Observe", async () => {
  const db = ctx.handle.db;
  movieId = 987655;
  const original = await db
    .selectFrom("quality_profiles")
    .selectAll()
    .where("name", "=", "Reviewed donor quality")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("quality_profiles")
    .set({
      items: '["WEBDL-1080p"]',
      quality_groups: null,
      cutoff: "WEBDL-1080p",
      size_limits: "{}",
      upgrades_allowed: 0,
    })
    .where("id", "=", original.id)
    .execute();
  await runtime.mode.setObserve(true);
  const request = { app: "radarr", url: donorUrl, apiKey, arrSizePolicy: "native-reviewed" };
  const preview = await app.inject({
    method: "POST",
    url: "/api/v1/migration/arr/preview",
    headers: { cookie },
    payload: request,
  });
  expect(preview.statusCode, preview.body).toBe(200);
  const blocked = preview.json<{ plan: MigrationPlan }>().plan;
  expect(blocked.items.some((item) => item.kind === "movie" && item.action !== "skip-exists")).toBe(
    false
  );
  expect(blocked.arrProfileCandidates).toHaveLength(1);
  const targets = await app.inject({
    method: "GET",
    url: "/api/v1/migration/arr/profile-targets",
    headers: { cookie },
  });
  expect(targets.statusCode, targets.body).toBe(200);
  const target = targets
    .json<{ targets: ArrProfileTarget[] }>()
    .targets.find((row) => row.id === original.id)!;
  expect(Object.keys(target).sort()).toEqual([
    "fingerprint",
    "id",
    "name",
    "revision",
    "updatedAt",
  ]);
  expect(
    (await app.inject({ method: "GET", url: "/api/v1/migration/arr/profile-targets" })).statusCode
  ).toBe(401);
  const mapping = {
    source: blocked.arrProfileCandidates![0]!.source,
    target: { id: target.id, revision: target.revision },
  };
  const reviewed = await app.inject({
    method: "POST",
    url: "/api/v1/migration/arr/preview",
    headers: { cookie },
    payload: { ...request, arrProfileAssignments: [mapping] },
  });
  expect(reviewed.statusCode, reviewed.body).toBe(200);
  const { reportId, plan } = reviewed.json<{ reportId: string; plan: MigrationPlan }>();
  expect(plan.options?.arrProfileAssignments).toEqual([mapping]);
  expect(plan.items.some((item) => item.kind === "movie" && item.action === "create")).toBe(true);
  const stored = await db
    .selectFrom("migration_reports")
    .selectAll()
    .where("id", "=", reportId)
    .executeTakeFirstOrThrow();
  expect(stored.plan).not.toContain(apiKey);
  expect(reviewed.body).not.toContain(apiKey);
  const beforeMovies = await db.selectFrom("movies").selectAll().execute();
  const beforeBackups = readdirSync(path.join(tmp, "backups")).sort();
  const applying = {
    method: "POST" as const,
    url: "/api/v1/migration/arr/apply",
    headers: { cookie },
    payload: { reportId, apiKey },
  };
  // Owner decision 2026-11-11: the import itself runs while Observe stays on. Everything below,
  // including the successful apply and the "no job started" proof, happens under deny-all.
  const overridden = await app.inject({
    ...applying,
    payload: { reportId, apiKey, arrProfileAssignments: [] },
  });
  expect(overridden.statusCode, overridden.body).toBe(400);
  // Format/profile edits and source edits must refuse the stored binding before backup.
  await db
    .updateTable("quality_profiles")
    .set({ upgrades_allowed: 1 })
    .where("id", "=", original.id)
    .execute();
  expect((await app.inject(applying)).statusCode).toBe(409);
  expect(readdirSync(path.join(tmp, "backups")).sort()).toEqual(beforeBackups);
  await db
    .updateTable("quality_profiles")
    .set({ upgrades_allowed: 0 })
    .where("id", "=", original.id)
    .execute();
  maximum = 32;
  expect((await app.inject(applying)).statusCode).toBe(409);
  expect(readdirSync(path.join(tmp, "backups")).sort()).toEqual(beforeBackups);
  maximum = 30;
  const targetBefore = await db.selectFrom("quality_profiles").selectAll().execute();
  const applied = await app.inject(applying);
  expect(applied.statusCode, applied.body).toBe(200);
  expect(applied.json<{ result: { failed: unknown[] } }>().result.failed).toEqual([]);
  expect(await db.selectFrom("quality_profiles").selectAll().execute()).toEqual(targetBefore);
  const afterMovies = await db.selectFrom("movies").selectAll().execute();
  expect(afterMovies).toHaveLength(beforeMovies.length + 1);
  const movie = afterMovies.find(
    (row) => !beforeMovies.some((previous) => previous.identity_id === row.identity_id)
  )!;
  expect(movie).toBeTruthy();
  for (const previous of beforeMovies)
    expect(afterMovies.find((row) => row.identity_id === previous.identity_id)).toEqual(previous);
  const representation = await db
    .selectFrom("representation_profiles")
    .selectAll()
    .where("id", "=", movie.representation_profile_id!)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(representation.slots)[0].qualityProfileId).toBe(original.id);
  expect(representation.is_default).toBe(0);
  expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  await createUser(db, {
    username: "mapping-viewer",
    password: "owned-profile-viewer-password",
    role: "user",
  });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "mapping-viewer", password: "owned-profile-viewer-password" },
  });
  const viewerCookie = `mediarr_session=${login.cookies.find((row) => row.name === "mediarr_session")!.value}`;
  expect(
    (
      await app.inject({
        method: "GET",
        url: "/api/v1/migration/arr/profile-targets",
        headers: { cookie: viewerCookie },
      })
    ).statusCode
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/migration/arr/preview",
        headers: { cookie: viewerCookie },
        payload: { ...request, arrProfileAssignments: [mapping] },
      })
    ).statusCode
  ).toBe(403);
  expect((await app.inject({ ...applying, headers: { cookie: viewerCookie } })).statusCode).toBe(
    403
  );
  await runtime.mode.setObserve(true);
});

it("applies only reviewed scoped policy and an exact existing-title assignment in Observe", async () => {
  const db = ctx.handle.db;
  const oldMovieId = movieId;
  scopedFixture = true;
  movieId = 987699;
  try {
    await runtime.mode.setObserve(true);
    const now = new Date().toISOString();
    const movie = await new MovieRepository(db).create({ title: "Existing local title", monitored: true });
    await new IdentityRepository(db).setExternalAlias(movie, {
      provider: "tmdb", namespace: "movie", value: String(movieId),
    });
    await db.insertInto("custom_formats").values({
      id: "local-scoped-fixture-format", name: "Scoped title fixture",
      spec: JSON.stringify({ conditions: [{ type: "title", patterns: ["different"] }] }),
      created_at: now, updated_at: now,
    }).execute();
    await db.insertInto("quality_profiles").values({
      id: "legacy-scoped-fixture-policy", name: "Legacy scoped fixture",
      items: JSON.stringify(QUALITIES), cutoff: QUALITIES[0]!, upgrades_allowed: 1,
      min_format_score: 0, format_scores: JSON.stringify({ "Unrelated orphan": 42 }),
      size_limits: "{}", created_at: now, updated_at: now,
    }).execute();
    const previewRequest = {
      method: "POST" as const, url: "/api/v1/migration/arr/preview", headers: { cookie },
      payload: { app: "radarr", url: donorUrl, apiKey, arrSizePolicy: "native-reviewed", arrPolicyRepair: true },
    };
    const wrongName = await app.inject(previewRequest);
    expect(wrongName.statusCode, wrongName.body).toBe(200);
    const held = wrongName.json<{ reportId: string; plan: MigrationPlan }>();
    expect(held.plan.conflicts.some((item) => item.area === "arr-policy-repair")).toBe(true);
    const refused = await app.inject({
      method: "POST", url: "/api/v1/migration/arr/apply", headers: { cookie },
      payload: { reportId: held.reportId, apiKey },
    });
    expect(refused.statusCode).toBe(409);
    await db.updateTable("quality_profiles").set({ format_scores: JSON.stringify({ "Scoped title fixture": 42 }) })
      .where("id", "=", "legacy-scoped-fixture-policy").execute();
    const preview = await app.inject(previewRequest);
    expect(preview.statusCode, preview.body).toBe(200);
    const { reportId, plan } = preview.json<{ reportId: string; plan: MigrationPlan }>();
    expect(plan.items.map((item) => item.kind).sort()).toEqual(["custom-format", "movie", "quality-profile"]);
    expect(plan.items.find((item) => item.kind === "movie")?.existingIdentityId).toBe(movie);
    const request = {
      method: "POST" as const, url: "/api/v1/migration/arr/apply", headers: { cookie },
      payload: { reportId, apiKey },
    };
    await runtime.mode.setObserve(false);
    expect((await app.inject(request)).statusCode).toBe(503);
    await runtime.mode.setObserve(true);
    const response = await app.inject(request);
    expect(response.statusCode, response.body).toBe(200);
    const result = response.json<{ result: { failed: unknown[] } }>().result;
    expect(result.failed).toEqual([]);
    const existing = await db.selectFrom("movies").selectAll()
      .where("identity_id", "=", movie).executeTakeFirstOrThrow();
    expect(existing.title).toBe("Existing local title");
    expect(existing.monitored).toBe(1);
    expect(existing.representation_profile_id).toBeTruthy();
    const legacy = await db.selectFrom("quality_profiles").select("format_scores")
      .where("id", "=", "legacy-scoped-fixture-policy").executeTakeFirstOrThrow();
    const newFormat = await db.selectFrom("custom_formats").select("id")
      .where("name", "like", "radarr % #701:%").executeTakeFirstOrThrow();
    expect(JSON.parse(legacy.format_scores)).toEqual({ [newFormat.id]: 42 });
    expect(await db.selectFrom("compat_tags").select("id")
      .where("label", "=", "outside-scoped-repair").execute()).toEqual([]);
    for (const table of ["jobs", "grabs", "outbox", "file_operations"] as const)
      expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
  } finally {
    scopedFixture = false;
    movieId = oldMovieId;
    await runtime.mode.setObserve(true);
  }
});

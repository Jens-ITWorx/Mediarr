import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, sql } from "@mediarr/database";
import { MetadataRepository, MovieRepository, RepresentationProfileRepository, RootFolderRepository, SeriesRepository } from "@mediarr/domain";
import { arrProfileRootRepairKey } from "@mediarr/migration";
import { expect, it } from "vitest";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

it("reviews and repairs only imported profile destinations atomically in Observe", async () => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), "mediarr-arr-roots-"));
  const movieRoot = path.join(dir, "Films");
  const seriesRoot = path.join(dir, "Series");
  const dataDir = path.join(dir, "config");
  await Promise.all([mkdir(movieRoot), mkdir(seriesRoot), mkdir(dataDir)]);
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const config = loadConfig({
    MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: dataDir,
    MEDIARR_MOVIE_ROOT: movieRoot, MEDIARR_SERIES_ROOT: seriesRoot, MEDIARR_MEDIA_ROOTS_READ_ONLY: "1",
  });
  const runtime = createRuntime(db, { dataDir, masterKey: config.secretKey.reveal(), appConfig: config });
  const app = await buildApp({ config, runtime, dbHandle: ctx.handle, webDistDir: path.join(dir, "none") });
  try {
    const setup = await app.inject({
      method: "POST", url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "disposable-profile-repair-admin" },
    });
    const headers = { cookie: "mediarr_session=" + setup.cookies.find(row => row.name === "mediarr_session")!.value };
    await runtime.mode.setObserve(true);
    const now = nowIso();
    await db.insertInto("quality_profiles").values({
      id: "fixture-quality", name: "Fixture", items: '["Bluray-1080p"]', cutoff: "Bluray-1080p",
      upgrades_allowed: 0, min_format_score: 0, cutoff_format_score: null,
      format_scores: "{}", quality_groups: null, size_limits: "{}", created_at: now, updated_at: now,
    }).execute();
    const profiles = new RepresentationProfileRepository(db);
    const roots = new RootFolderRepository(db);
    const fixtures = [];
    for (const spec of [
      { domain: "movie", source: "radarr", oldPath: "/config/media/movies", target: movieRoot },
      { domain: "series", source: "sonarr", oldPath: "/config/media/tv", target: seriesRoot },
    ] as const) {
      const old = await roots.create({ domain: spec.domain, path: spec.oldPath, label: "Old" });
      const target = await roots.create({ domain: spec.domain, path: spec.target, label: "Native" });
      const slot = { key: "default", label: "Standard", qualityProfileId: "fixture-quality", rootFolderId: old, clientTag: "keep-tag", required: true };
      const global = await profiles.create({ name: "Global", domain: spec.domain, slots: [slot], isDefault: true });
      const id = await profiles.create({
        name: `Arr ${spec.source} 1 ${spec.domain} · 0123456789abcdefffff`, domain: spec.domain, slots: [slot],
      });
      const owner = spec.domain === "movie"
        ? await new MovieRepository(db).create({ title: "Movie", representationProfileId: id })
        : await new SeriesRepository(db).create({ title: "Series", representationProfileId: id });
      const key = JSON.stringify([spec.source, "http://fixture", 1]);
      await new MetadataRepository(db).setField(owner, "arrProfileImport", {
        key, app: spec.source, location: "http://fixture", sourceId: 1,
      }, { provider: "arr-migration", sourceId: key });
      fixtures.push({ ...spec, global, id, owner, old, targetId: target, key });
    }
    const url = "/api/v1/migration/arr/profile-roots";
    const list = () => db.selectFrom("representation_profiles").selectAll().orderBy("id").execute();
    const before = await list();
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const activeGrab = randomUUID();
    await sql`insert into grabs (id, resource_ref, release_title, status, grabbed_at, correlation_id)
      values (${activeGrab}, ${"movie:" + fixtures[0]!.owner}, 'Fixture', 'completed', ${now}, ${activeGrab})`.execute(db);
    expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(409);
    await db.deleteFrom("grabs").where("id", "=", activeGrab).execute();
    const delay = randomUUID();
    await sql`insert into acquisition_delays (id, resource_ref, profile_id, policy_fingerprint, state, next_at, reason, correlation_id, created_at, updated_at)
      values (${delay}, ${"season:" + fixtures[1]!.owner + ":1"}, 'fixture-quality', 'fixture', 'pending', ${now}, 'fixture', ${delay}, ${now}, ${now})`.execute(db);
    expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(409);
    await db.deleteFrom("acquisition_delays").where("id", "=", delay).execute();
    const edition = randomUUID();
    await db.insertInto("movie_editions").values({
      id: edition, movie_identity_id: fixtures[0]!.owner, name: null, is_default: 1, created_at: now,
    }).execute();
    const realizedId = randomUUID();
    await db.insertInto("movie_representations").values({
      id: realizedId, edition_id: edition, slot_key: "default", quality_profile_id: "fixture-quality",
      root_folder_id: fixtures[0]!.old, monitored: 1, status: "wanted", created_at: now, updated_at: now,
    }).execute();
    const blocked = await app.inject({ method: "GET", url, headers });
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json().message).toMatch(/pinned destination/i);
    expect(await list()).toEqual(before);
    await db.updateTable("movie_representations").set({ root_folder_id: fixtures[0]!.targetId })
      .where("id", "=", realizedId).execute();
    const existingRepresentation = await db.selectFrom("movie_representations").selectAll()
      .where("id", "=", realizedId).executeTakeFirstOrThrow();
    const preview = await app.inject({ method: "GET", url, headers });
    expect(preview.statusCode, preview.body).toBe(200);
    const data = preview.json<{ revision: string; profiles: unknown[] }>();
    expect(data.profiles).toEqual(fixtures.map(f => ({
      id: f.id, name: expect.stringContaining(f.source), from: f.oldPath, to: f.target, assigned: 1,
    })));
    const apply = (revision = data.revision) => app.inject({ method: "POST", url, headers, payload: { revision } });
    expect((await apply("a".repeat(64))).statusCode).toBe(409);
    expect(await list()).toEqual(before);
    await runtime.mode.setObserve(false);
    expect((await apply()).statusCode).toBe(503);
    await runtime.mode.setObserve(true);
    const done = await apply();
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ profiles: data.profiles, backup: expect.stringMatching(/^backup-/) });
    const after = await list();
    for (const f of fixtures) {
      expect(after.find(row => row.id === f.global)).toEqual(before.find(row => row.id === f.global));
      const old = before.find(row => row.id === f.id)!;
      const updated = after.find(row => row.id === f.id)!;
      expect(updated).toEqual({ ...old, slots: expect.any(String), updated_at: expect.any(String) });
      expect(JSON.parse(updated.slots)).toEqual([{ ...JSON.parse(old.slots)[0], rootFolderId: f.targetId }]);
      const owner = await db.selectFrom(f.domain === "movie" ? "movies" : "series").select("representation_profile_id")
        .where("identity_id", "=", f.owner).executeTakeFirstOrThrow();
      expect(owner.representation_profile_id).toBe(f.id);
      expect(JSON.parse((await db.selectFrom("app_settings").select("value")
        .where("key", "=", arrProfileRootRepairKey(f.id)).executeTakeFirstOrThrow()).value))
        .toEqual({ sourceKey: f.key, previousRootFolderId: f.old, rootFolderId: f.targetId });
    }
    expect((await apply()).statusCode).toBe(409);
    expect(await list()).toEqual(after);
    expect(await db.selectFrom("movie_representations").selectAll()
      .where("id", "=", realizedId).executeTakeFirstOrThrow()).toEqual(existingRepresentation);
    expect((await app.inject({ method: "GET", url, headers })).json().profiles).toEqual([]);

    const implicitSeries = await new SeriesRepository(db).create({ title: "Native series" });
    const fallbackUrl = `${url}?scope=defaults`;
    const fallback = () => app.inject({ method: "GET", url: fallbackUrl, headers });
    const fallbackPreview = await fallback();
    expect(fallbackPreview.statusCode, fallbackPreview.body).toBe(200);
    expect(fallbackPreview.json().profiles).toEqual(fixtures.map((f) => ({
      id: f.global, name: "Global", from: f.oldPath, to: f.target, assigned: f.domain === "series" ? 1 : 0,
    })));
    const fallbackApply = (revision: string) => app.inject({
      method: "POST", url, headers, payload: { scope: "defaults", revision },
    });
    const secondImplicitSeries = await new SeriesRepository(db).create({ title: "Another native series" });
    expect((await fallbackApply(fallbackPreview.json().revision)).statusCode).toBe(409);
    expect(await list()).toEqual(after);
    const repairedDefaults = await fallbackApply((await fallback()).json().revision);
    expect(repairedDefaults.statusCode, repairedDefaults.body).toBe(200);
    expect(repairedDefaults.json().backup).toMatch(/^backup-/);
    const final = await list();
    for (const f of fixtures) {
      expect(JSON.parse(final.find(row => row.id === f.global)!.slots)).toEqual([
        { ...JSON.parse(after.find(row => row.id === f.global)!.slots)[0], rootFolderId: f.targetId },
      ]);
      expect(final.find(row => row.id === f.id)).toEqual(after.find(row => row.id === f.id));
      expect(await db.selectFrom("app_settings").select("key")
        .where("key", "=", arrProfileRootRepairKey(f.global)).executeTakeFirst()).toBeUndefined();
    }
    const inheritance = await db.selectFrom("series").select("representation_profile_id")
      .where("identity_id", "in", [implicitSeries, secondImplicitSeries]).execute();
    expect(inheritance).toEqual([{ representation_profile_id: null }, { representation_profile_id: null }]);
    expect((await fallback()).json().profiles).toEqual([]);
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

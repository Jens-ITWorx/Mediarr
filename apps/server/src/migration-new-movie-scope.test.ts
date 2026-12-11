import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, MovieRepository, RepresentationProfileRepository, RootFolderRepository } from "@mediarr/domain";
import { captureMigrationScope, resolveMigrationScopeResource, type MigrationScopeInput } from "./services/migrationScope.js";
import { MigrationTakeoverService } from "./services/migrationTakeover.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const ctx = await createSqliteTestDb();
  const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-new-movie-scope-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });
  const root = path.join(tmp, "films");
  const other = path.join(tmp, "alternate-films");
  mkdirSync(root);
  mkdirSync(other);
  const db = ctx.handle.db;
  const roots = new RootFolderRepository(db);
  const rootId = await roots.create({ domain: "movie", path: root, label: "Films" });
  const otherId = await roots.create({ domain: "movie", path: other, label: "Alt" });
  const qualityProfileId = randomUUID();
  const now = nowIso();
  await db.insertInto("quality_profiles").values({
    id: qualityProfileId, name: "Imported UHD", items: '["Bluray-2160p"]', cutoff: "Bluray-2160p",
    upgrades_allowed: 1, min_format_score: 0, cutoff_format_score: null,
    format_scores: "{}", size_limits: "{}", created_at: now, updated_at: now,
  }).execute();
  const profiles = new RepresentationProfileRepository(db);
  const setup = {
    domain: "movie",
    slots: [{ key: "default", label: "Default", required: true, rootFolderId: rootId, qualityProfileId, clientTag: null }],
  };
  const representationProfileId = await profiles.create({ name: "Imported Library", ...setup });
  const newMovie = {
    title: "Night of the Living Dead",
    tmdbId: 10331,
    year: 1968,
    qualityProfileId,
    representationProfileId,
  };
  const input = { version: 2, domain: "movie", rootFolderIds: [rootId], newMovie } satisfies MigrationScopeInput;
  const options = { configuredLibraryRoots: { movie: root } };
  return { db, tmp, root, other, rootId, otherId, setup, input, newMovie, now, options, profiles };
}

it("pins the new-film binding without creating an identity or admitting any existing title", async () => {
  const f = await fixture();
  const existing = await new MovieRepository(f.db).create({ title: "Existing", monitored: true, representationProfileId: f.newMovie.representationProfileId });
  const review = await captureMigrationScope(f.db, f.input, f.options);
  expect(review).toMatchObject({
    version: 2,
    selections: [],
    resourcePins: [],
    newMovie: {
      ...f.newMovie,
      qualityProfileUpdatedAt: f.now,
      representationProfileUpdatedAt: (await f.profiles.get(f.newMovie.representationProfileId))?.updatedAt,
    },
  });
  expect(await new IdentityRepository(f.db).findByExternalAlias("tmdb", "movie", "10331")).toEqual([]);
  await expect(resolveMigrationScopeResource(f.db, review, "movie:" + existing, "default")).rejects.toThrow();
});

it("refuses existing aliases, ambiguous bindings, unsafe names, invalid windows and noncanonical roots", async () => {
  const f = await fixture();
  await expect(captureMigrationScope(f.db, { ...f.input, version: 1 }, f.options)).rejects.toThrow();
  await expect(captureMigrationScope(f.db, { ...f.input, rootFolderIds: [f.rootId, f.rootId] }, f.options)).rejects.toThrow();
  await expect(captureMigrationScope(f.db, { ...f.input, rootFolderIds: [f.otherId] }, f.options)).rejects.toThrow();
  await expect(captureMigrationScope(f.db, f.input, { configuredLibraryRoots: { movie: f.other } })).rejects.toThrow();
  await expect(captureMigrationScope(f.db, { ...f.input, selections: [{ resourceRef: "movie:" + randomUUID(), slotKey: "default" }] }, f.options)).rejects.toThrow();
  for (const patch of [{ title: "../Wrong folder" }, { title: "Wrong\\folder" }, { tmdbId: 0 }, { year: 1 }])
    await expect(captureMigrationScope(f.db, { ...f.input, newMovie: { ...f.newMovie, ...patch } }, f.options)).rejects.toThrow();
  await f.profiles.create({ ...f.setup, name: "Ambiguous Library" });
  await expect(captureMigrationScope(f.db, f.input, f.options)).rejects.toThrow(/unique/i);
  const existing = await new MovieRepository(f.db).create({ title: "Same TMDB identity" });
  await new IdentityRepository(f.db).setExternalAlias(existing, { provider: "tmdb", namespace: "movie", value: "10331" });
  await expect(captureMigrationScope(f.db, f.input, f.options)).rejects.toThrow(/already/i);
});

it("does not arm a new film in Full and repins both profile revisions on review", async () => {
  const f = await fixture();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: f.tmp, MEDIARR_LOG_LEVEL: "error" });
  const service = new MigrationTakeoverService(f.db, config);
  const preview = await service.preview("full", {
    configurationReportIds: [], fileReportIds: [], backupName: "", donorsStopped: true, scope: f.input,
  });
  expect(preview.blockers).toContain("A new movie can only be reviewed under Partial takeover");
  const first = await captureMigrationScope(f.db, f.input, f.options);
  await f.profiles.update(f.newMovie.representationProfileId, { name: "Changed setup" });
  await f.db.updateTable("quality_profiles").set({ updated_at: "2030-01-01T00:00:00.000Z" }).where("id", "=", f.newMovie.qualityProfileId).execute();
  const next = await captureMigrationScope(f.db, f.input, f.options);
  expect(next.newMovie?.representationProfileUpdatedAt).not.toBe(first.newMovie?.representationProfileUpdatedAt);
  expect(next.newMovie?.qualityProfileUpdatedAt).toBe("2030-01-01T00:00:00.000Z");
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  FileAssetRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { MigrationExecution } from "./services/migrationExecution.js";
import { captureMigrationScope, resolveMigrationScopeResource } from "./services/migrationScope.js";
import { createRuntime } from "./services/runtime.js";

/**
 * Master TODO 218 / 2026-10-26 owner decision: Partial takeover of reviewed Series season packs.
 * Every covered episode is pinned at review; episodes that already have a file are skipped.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(options: { selectPack?: boolean } = {}) {
  const ctx = await createSqliteTestDb();
  const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-season-pack-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });
  const db = ctx.handle.db;
  const rootPath = path.join(tmp, "library");
  mkdirSync(rootPath);
  const rootId = await new RootFolderRepository(db).create({
    domain: "series",
    path: rootPath,
    label: "Series",
  });
  await new RepresentationProfileRepository(db).create({
    domain: "series",
    name: "Scoped",
    isDefault: true,
    slots: [
      {
        key: "hd",
        label: "HD",
        rootFolderId: rootId,
        qualityProfileId: null,
        clientTag: "video-hd",
        required: true,
      },
    ],
  });
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title: "Packshow" });
  await series.addSeason(seriesId, 1);
  await series.addSeason(seriesId, 2);
  const episodes: string[] = [];
  for (const episodeNumber of [1, 2, 3])
    episodes.push(await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber }));
  const otherSeason = await series.addEpisode(seriesId, { seasonNumber: 2, episodeNumber: 1 });
  const packRef = `season:${seriesId}:1`;
  const selection =
    options.selectPack === false
      ? { resourceRef: `episode:${episodes[0]}`, slotKey: "hd" }
      : { resourceRef: packRef, slotKey: "hd" };
  const scope = await captureMigrationScope(db, {
    version: 2,
    domain: "series",
    rootFolderIds: [rootId],
    selections: [selection],
  });
  await db
    .insertInto("app_settings")
    .values({
      key: "migration.takeover.state",
      value: JSON.stringify({ mode: "partial", version: 1, scope }),
      updated_at: nowIso(),
    })
    .execute();
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({
      value: (eb) => eb.ref("excluded.value"),
      updated_at: (eb) => eb.ref("excluded.updated_at"),
    }))
    .execute();
  return { db, tmp, rootPath, rootId, seriesId, episodes, otherSeason, packRef, scope };
}

async function packGrab(
  f: Awaited<ReturnType<typeof fixture>>,
  files: string[],
  resourceRef = f.packRef
) {
  const now = nowIso();
  const grabId = randomUUID();
  const clientId = randomUUID();
  const downloads = path.join(f.tmp, "downloads", "Packshow.S01.1080p.WEB-DL");
  mkdirSync(downloads, { recursive: true });
  for (const name of files) writeFileSync(path.join(downloads, name), `pack bytes ${name}`);
  await f.db
    .insertInto("download_clients")
    .values({
      id: clientId,
      name: "Fixture",
      kind: "fixture",
      enabled: 1,
      priority: 0,
      host: "localhost",
      port: 1,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: JSON.stringify({
        pathMappings: [
          { remotePrefix: path.join(f.tmp, "downloads"), localPrefix: path.join(f.tmp, "downloads") },
        ],
      }),
      created_at: now,
      updated_at: now,
    })
    .execute();
  await f.db
    .insertInto("grabs")
    .values({
      id: grabId,
      release_title: "Packshow.S01.1080p.WEB-DL",
      resource_ref: resourceRef,
      indexer_id: null,
      download_client_id: clientId,
      external_client_job_id: grabId,
      status: "completed",
      grabbed_at: now,
      completed_at: now,
      import_plan_id: null,
      correlation_id: grabId,
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: downloads,
      representation_slot: "hd",
      representation_slot_key: "hd",
      idempotency_key: grabId,
    })
    .execute();
  return { grabId, downloads };
}

const runtimeFor = (f: Awaited<ReturnType<typeof fixture>>) => {
  const runtime = createRuntime(f.db, {
    dataDir: f.tmp,
    libraryRoots: { movie: path.join(f.tmp, "movies"), series: f.rootPath },
  });
  cleanups.push(async () => runtime.stop());
  return runtime;
};

it("pins the pack's monitored episodes and requires a new review when they change", async () => {
  const f = await fixture();
  const pin = f.scope.resourcePins![0]!;
  expect(pin.resourceRef).toBe(f.packRef);
  expect(pin.episodeRefs).toEqual(f.episodes.map((id) => `episode:${id}`).sort());
  const current = await resolveMigrationScopeResource(f.db, f.scope, f.packRef, "hd");
  expect(current.episodeRefs).toEqual(pin.episodeRefs);

  // an episode added after review
  const added = await new SeriesRepository(f.db).addEpisode(f.seriesId, {
    seasonNumber: 1,
    episodeNumber: 4,
  });
  await expect(resolveMigrationScopeResource(f.db, f.scope, f.packRef, "hd")).rejects.toThrow(
    /changed after review/
  );
  await f.db.deleteFrom("episodes").where("identity_id", "=", added).execute();
  // an episode unmonitored after review
  await f.db
    .updateTable("episodes")
    .set({ monitored: 0 })
    .where("identity_id", "=", f.episodes[1]!)
    .execute();
  await expect(resolveMigrationScopeResource(f.db, f.scope, f.packRef, "hd")).rejects.toThrow(
    /changed after review/
  );
  await f.db
    .updateTable("episodes")
    .set({ monitored: 1 })
    .where("identity_id", "=", f.episodes[1]!)
    .execute();
  // the season unmonitored after review
  await f.db
    .updateTable("seasons")
    .set({ monitored: 0 })
    .where("series_identity_id", "=", f.seriesId)
    .where("season_number", "=", 1)
    .execute();
  await expect(resolveMigrationScopeResource(f.db, f.scope, f.packRef, "hd")).rejects.toThrow(
    /season is missing, ambiguous or unmonitored/
  );
});

it("accepts the pack's own episodes during import and nothing else", async () => {
  const f = await fixture();
  const { grabId } = await packGrab(f, []);
  const execution = new MigrationExecution(f.db);
  await execution.runJob("import.grab", { grabId }, async () => {
    expect(await execution.allowsImportResources([`episode:${f.episodes[0]}`])).toBe(true);
    expect(
      await execution.allowsImportResources(f.episodes.map((id) => `episode:${id}`))
    ).toBe(true);
    expect(await execution.allowsImportResources([`episode:${f.otherSeason}`])).toBe(false);
    expect(await execution.verifyTarget(path.join(f.rootPath, "Packshow", "x.mkv"))).toBe(true);
    expect(await execution.verifyTarget(path.join(f.tmp, "elsewhere.mkv"))).toBe(false);
  });
});

it("imports a partial pack, skips an episode that already has a file and keeps that file", async () => {
  const f = await fixture();
  // E03 already has a copy in the reviewed slot: it must stay exactly as it is
  const existingPath = path.join(f.rootPath, "existing", "Packshow.S01E03.mkv");
  mkdirSync(path.dirname(existingPath), { recursive: true });
  writeFileSync(existingPath, "existing episode bytes");
  const existing = await new FileAssetRepository(f.db).upsertByPath({
    path: existingPath,
    sizeBytes: 22,
    mtime: nowIso(),
  });
  await new SeriesRepository(f.db).mapFileToEpisodes(existing.id, [f.episodes[2]!]);
  const repId = await new EpisodeRepresentationRepository(f.db).ensureSlot({
    episodeIdentityId: f.episodes[2]!,
    slotKey: "hd",
    rootFolderId: f.rootId,
    monitored: true,
  });
  await new EpisodeRepresentationRepository(f.db).attachFile(repId, existing.id);

  // E01 and E03 in the pack; E02 is missing from it (a partial pack)
  const { grabId } = await packGrab(f, [
    "Packshow.S01E01.1080p.WEB-DL.mkv",
    "Packshow.S01E03.1080p.WEB-DL.mkv",
  ]);
  const runtime = runtimeFor(f);
  const result = await runtime.migrationExecution.runJob("import.grab", { grabId }, () =>
    runtime.orchestrator.importCompleted(grabId, { allowDestructive: false })
  );
  expect(result.status, JSON.stringify(result)).toBe("imported");
  const mapped = await f.db
    .selectFrom("episode_file_mappings")
    .select(["episode_identity_id", "file_asset_id"])
    .execute();
  expect(mapped.filter((row) => row.episode_identity_id === f.episodes[0])).toHaveLength(1);
  expect(mapped.filter((row) => row.episode_identity_id === f.episodes[1])).toHaveLength(0);
  // E03 keeps exactly its old file
  expect(mapped.filter((row) => row.episode_identity_id === f.episodes[2])).toEqual([
    { episode_identity_id: f.episodes[2], file_asset_id: existing.id },
  ]);
  expect(readFileSync(existingPath, "utf8")).toBe("existing episode bytes");
  const skipped = await f.db
    .selectFrom("events")
    .select("type")
    .where("type", "=", "import.pack_episode_skipped")
    .execute();
  expect(skipped).toHaveLength(1);
  const operations = await f.db.selectFrom("file_operations").selectAll().execute();
  expect(
    operations.every((op) =>
      (op.target_path ?? f.rootPath).replace(/\\/g, "/").startsWith(f.rootPath.replace(/\\/g, "/"))
    )
  ).toBe(true);
  expect(operations.some((op) => op.kind === "recycle" || op.kind === "unlink")).toBe(false);
});

it("refuses the whole pack when a file maps to an episode outside it", async () => {
  const f = await fixture();
  const { grabId } = await packGrab(f, [
    "Packshow.S01E01.1080p.WEB-DL.mkv",
    "Packshow.S02E01.1080p.WEB-DL.mkv",
  ]);
  const runtime = runtimeFor(f);
  const result = await runtime.migrationExecution.runJob("import.grab", { grabId }, () =>
    runtime.orchestrator.importCompleted(grabId, { allowDestructive: false })
  );
  expect(result.status).not.toBe("imported");
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toHaveLength(0);
  expect(await f.db.selectFrom("episode_file_mappings").select("file_asset_id").execute()).toEqual(
    []
  );
});

it("still denies a season pack that was never reviewed", async () => {
  const f = await fixture({ selectPack: false });
  const { grabId, downloads } = await packGrab(f, ["Packshow.S01E01.1080p.WEB-DL.mkv"]);
  const execution = new MigrationExecution(f.db);
  expect(await execution.allowsGrab(grabId)).toBe(false);
  await expect(
    execution.runJob("acquire.search", { resourceRef: f.packRef, representationSlot: "hd" }, async () => true)
  ).rejects.toThrow(/outside the reviewed selection/);
  expect(existsSync(downloads)).toBe(true);
});

it("sends only a release for exactly the pack's season", async () => {
  const f = await fixture();
  const execution = new MigrationExecution(f.db);
  await execution.runResource(f.packRef, "hd", async () => {
    // slot realization before any release is chosen
    expect(await execution.allowsDispatch(f.packRef, "hd")).toBe(true);
    expect(await execution.allowsDispatch(f.packRef, "hd", "Packshow.S01.1080p.WEB-DL")).toBe(true);
    expect(await execution.allowsDispatch(f.packRef, "hd", "Packshow.S01-S03.1080p.WEB-DL")).toBe(
      false
    );
    expect(
      await execution.allowsDispatch(f.packRef, "hd", "Packshow.Complete.Series.1080p.WEB-DL")
    ).toBe(false);
    expect(await execution.allowsDispatch(f.packRef, "hd", "Packshow.S02.1080p.WEB-DL")).toBe(
      false
    );
  });
});

it("never resolves a single-episode grab through a pack that contains it", async () => {
  const f = await fixture();
  const { grabId } = await packGrab(f, [], `episode:${f.episodes[0]}`);
  const execution = new MigrationExecution(f.db);
  expect(await execution.allowsGrab(grabId)).toBe(false);
});

import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
import {
  canonicalPackRef,
  captureMigrationScope,
  resolveMigrationScopeResource,
} from "./services/migrationScope.js";
import { createRuntime } from "./services/runtime.js";

/**
 * Master TODO 218 / 2026-10-29 owner decision 3: Partial takeover of reviewed multi-season packs,
 * adoption and import only. Season-pack semantics: covered episodes are pinned at review, episodes
 * that already have a file are skipped and keep it, and no multi-season search is ever dispatched.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(options: { version?: 2 | 3; seasons?: [number, number] } = {}) {
  const ctx = await createSqliteTestDb();
  const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-multiseason-pack-"));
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
  const bySeason: Record<number, string[]> = {};
  for (const season of [1, 2, 3]) {
    await series.addSeason(seriesId, season);
    bySeason[season] = [];
    for (const episodeNumber of [1, 2])
      bySeason[season]!.push(
        await series.addEpisode(seriesId, { seasonNumber: season, episodeNumber })
      );
  }
  const [first, last] = options.seasons ?? [1, 2];
  const packRef = `seasons:${seriesId}:${first}-${last}`;
  const scope = await captureMigrationScope(db, {
    version: options.version ?? 3,
    domain: "series",
    rootFolderIds: [rootId],
    selections: [{ resourceRef: packRef, slotKey: "hd" }],
  });
  await db
    .insertInto("app_settings")
    .values([
      {
        key: "migration.takeover.state",
        value: JSON.stringify({ mode: "partial", version: 1, scope }),
        updated_at: nowIso(),
      },
    ])
    .execute();
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({
      value: (eb) => eb.ref("excluded.value"),
      updated_at: (eb) => eb.ref("excluded.updated_at"),
    }))
    .execute();
  return { db, tmp, rootPath, rootId, seriesId, bySeason, packRef, scope };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function packGrab(f: Fixture, files: string[]) {
  const now = nowIso();
  const grabId = randomUUID();
  const clientId = randomUUID();
  const downloads = path.join(f.tmp, "downloads", "Packshow.S01-S02.1080p.WEB-DL");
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
          {
            remotePrefix: path.join(f.tmp, "downloads"),
            localPrefix: path.join(f.tmp, "downloads"),
          },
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
      release_title: "Packshow.S01-S02.1080p.WEB-DL",
      resource_ref: f.packRef,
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

const runtimeFor = (f: Fixture) => {
  const runtime = createRuntime(f.db, {
    dataDir: f.tmp,
    libraryRoots: { movie: path.join(f.tmp, "movies"), series: f.rootPath },
  });
  cleanups.push(async () => runtime.stop());
  return runtime;
};
const refs = (ids: string[]) => ids.map((id) => `episode:${id}`);

it("pins the union of the contiguous seasons' monitored episodes under v3 only", async () => {
  const f = await fixture();
  const pin = f.scope.resourcePins![0]!;
  expect(pin.seasonNumbers).toEqual([1, 2]);
  expect(pin.episodeRefs).toEqual(refs([...f.bySeason[1]!, ...f.bySeason[2]!]).sort());
  await expect(fixture({ version: 2 })).rejects.toThrow(/requires scope version 3/);
  // a single season, a reversed or a gapped range is never a multi-season unit
  for (const range of ["1-1", "2-1"])
    await expect(
      captureMigrationScope(f.db, {
        version: 3,
        domain: "series",
        rootFolderIds: [f.rootId],
        selections: [{ resourceRef: `seasons:${f.seriesId}:${range}`, slotKey: "hd" }],
      })
    ).rejects.toThrow(/at least two seasons/);
  await expect(
    captureMigrationScope(f.db, {
      version: 3,
      domain: "series",
      rootFolderIds: [f.rootId],
      selections: [{ resourceRef: `seasons:${f.seriesId}:2-4`, slotKey: "hd" }],
    })
  ).rejects.toThrow(/season is missing/);
  // the full series is never a Partial unit
  await expect(
    captureMigrationScope(f.db, {
      version: 3,
      domain: "series",
      rootFolderIds: [f.rootId],
      selections: [{ resourceRef: `series:${f.seriesId}`, slotKey: "hd" }],
    })
  ).rejects.toThrow(/not a reviewable Partial unit/);
  // overlapping packs in one review are ambiguous
  await expect(
    captureMigrationScope(f.db, {
      version: 3,
      domain: "series",
      rootFolderIds: [f.rootId],
      selections: [
        { resourceRef: f.packRef, slotKey: "hd" },
        { resourceRef: `season:${f.seriesId}:2`, slotKey: "hd" },
      ],
    })
  ).rejects.toThrow(/overlap/);
});

it("shares the 200-episode cap across every pack in one review", async () => {
  const f = await fixture();
  const series = new SeriesRepository(f.db);
  for (const season of [4, 5]) {
    await series.addSeason(f.seriesId, season);
    for (let episodeNumber = 1; episodeNumber <= 100; episodeNumber++)
      await series.addEpisode(f.seriesId, { seasonNumber: season, episodeNumber });
  }
  await expect(
    captureMigrationScope(f.db, {
      version: 3,
      domain: "series",
      rootFolderIds: [f.rootId],
      selections: [
        { resourceRef: f.packRef, slotKey: "hd" },
        { resourceRef: `seasons:${f.seriesId}:4-5`, slotKey: "hd" },
      ],
    })
  ).rejects.toThrow(/at most 200 episodes/);
});

it("goes stale when an episode is added or unmonitored, or the root is remounted", async () => {
  const f = await fixture();
  const series = new SeriesRepository(f.db);
  const added = await series.addEpisode(f.seriesId, { seasonNumber: 2, episodeNumber: 3 });
  await expect(resolveMigrationScopeResource(f.db, f.scope, f.packRef, "hd")).rejects.toThrow(
    /changed after review/
  );
  await f.db.deleteFrom("episodes").where("identity_id", "=", added).execute();
  await f.db
    .updateTable("episodes")
    .set({ monitored: 0 })
    .where("identity_id", "=", f.bySeason[1]![0]!)
    .execute();
  await expect(resolveMigrationScopeResource(f.db, f.scope, f.packRef, "hd")).rejects.toThrow(
    /changed after review/
  );
  await f.db
    .updateTable("episodes")
    .set({ monitored: 1 })
    .where("identity_id", "=", f.bySeason[1]![0]!)
    .execute();
  expect(
    (await resolveMigrationScopeResource(f.db, f.scope, f.packRef, "hd")).seasonNumbers
  ).toEqual([1, 2]);
  renameSync(f.rootPath, `${f.rootPath}-old`);
  mkdirSync(f.rootPath);
  await expect(resolveMigrationScopeResource(f.db, f.scope, f.packRef, "hd")).rejects.toThrow(
    /remounted after review/
  );
});

it("never searches a multi-season pack and accepts only its own episodes during import", async () => {
  const f = await fixture();
  const execution = new MigrationExecution(f.db);
  // 2026-10-29 decision 3: adoption and import only
  await expect(
    execution.runJob(
      "acquire.search",
      { resourceRef: f.packRef, representationSlot: "hd" },
      async () => true
    )
  ).rejects.toThrow(/no search dispatch/);
  await expect(execution.runResource(f.packRef, "hd", async () => true)).rejects.toThrow(
    /no search dispatch/
  );
  const { grabId } = await packGrab(f, []);
  await execution.runJob("import.grab", { grabId }, async () => {
    expect(await execution.allowsImportResources(refs(f.bySeason[2]!))).toBe(true);
    expect(await execution.allowsImportResources(refs(f.bySeason[3]!))).toBe(false);
    expect(await execution.allowsAdoptedPack(f.packRef)).toBe(true);
    expect(await execution.allowsAdoptedPack(`season:${f.seriesId}:1`)).toBe(false);
    expect(await execution.allows("import.execute", "destructive")).toBe(false);
    expect(await execution.allows("download.add", "acquire")).toBe(false);
    // an import context never dispatches a release
    expect(await execution.allowsDispatch(f.packRef, "hd", "Packshow.S01-S02.1080p.WEB-DL")).toBe(
      false
    );
  });
});

it("imports covered episodes, skips an episode that already has a file and keeps it", async () => {
  const f = await fixture();
  const existingEpisode = f.bySeason[2]![1]!;
  const existingPath = path.join(f.rootPath, "existing", "Packshow.S02E02.mkv");
  mkdirSync(path.dirname(existingPath), { recursive: true });
  writeFileSync(existingPath, "existing episode bytes");
  const existing = await new FileAssetRepository(f.db).upsertByPath({
    path: existingPath,
    sizeBytes: 22,
    mtime: nowIso(),
  });
  await new SeriesRepository(f.db).mapFileToEpisodes(existing.id, [existingEpisode]);
  const repId = await new EpisodeRepresentationRepository(f.db).ensureSlot({
    episodeIdentityId: existingEpisode,
    slotKey: "hd",
    rootFolderId: f.rootId,
    monitored: true,
  });
  await new EpisodeRepresentationRepository(f.db).attachFile(repId, existing.id);
  // S01E01, S02E01 and S02E02 in the pack; S01E02 is missing (a partial pack)
  const { grabId } = await packGrab(f, [
    "Packshow.S01E01.1080p.WEB-DL.mkv",
    "Packshow.S02E01.1080p.WEB-DL.mkv",
    "Packshow.S02E02.1080p.WEB-DL.mkv",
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
  const count = (episode: string) =>
    mapped.filter((row) => row.episode_identity_id === episode).length;
  expect(count(f.bySeason[1]![0]!)).toBe(1);
  expect(count(f.bySeason[1]![1]!)).toBe(0);
  expect(count(f.bySeason[2]![0]!)).toBe(1);
  expect(mapped.filter((row) => row.episode_identity_id === existingEpisode)).toEqual([
    { episode_identity_id: existingEpisode, file_asset_id: existing.id },
  ]);
  expect(readFileSync(existingPath, "utf8")).toBe("existing episode bytes");
  const skipped = await f.db
    .selectFrom("events")
    .select("type")
    .where("type", "=", "import.pack_episode_skipped")
    .execute();
  expect(skipped).toHaveLength(1);
  const operations = await f.db.selectFrom("file_operations").selectAll().execute();
  expect(operations.some((op) => op.kind === "recycle" || op.kind === "unlink")).toBe(false);
  expect(
    operations.every((op) =>
      (op.target_path ?? f.rootPath).replace(/\\/g, "/").startsWith(f.rootPath.replace(/\\/g, "/"))
    )
  ).toBe(true);
});

it("refuses the whole pack when a file maps to an episode of a season outside it", async () => {
  const f = await fixture();
  const { grabId } = await packGrab(f, [
    "Packshow.S01E01.1080p.WEB-DL.mkv",
    "Packshow.S03E01.1080p.WEB-DL.mkv",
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

it("matches a dispatched release only to exactly the pinned season set", async () => {
  const f = await fixture();
  // defense in depth: even a forged acquire context only sends an exact-range release
  const execution = new MigrationExecution(f.db) as unknown as {
    context: { run: <T>(store: unknown, action: () => Promise<T>) => Promise<T> };
    allowsDispatch: MigrationExecution["allowsDispatch"];
  };
  const resource = await resolveMigrationScopeResource(f.db, f.scope, f.packRef, "hd");
  await execution.context.run(
    { scope: f.scope, version: 1, resource, kind: "acquire" },
    async () => {
      expect(await execution.allowsDispatch(f.packRef, "hd", "Packshow.S01-S02.1080p.WEB-DL")).toBe(
        true
      );
      expect(await execution.allowsDispatch(f.packRef, "hd", "Packshow.S01.1080p.WEB-DL")).toBe(
        false
      );
      expect(await execution.allowsDispatch(f.packRef, "hd", "Packshow.S01-S03.1080p.WEB-DL")).toBe(
        false
      );
      expect(
        await execution.allowsDispatch(f.packRef, "hd", "Packshow.Complete.Series.1080p.WEB-DL")
      ).toBe(false);
    }
  );
});

it("canonicalizes pack refs, caps a pack at 50 seasons and flags an episode inside a pack", async () => {
  const f = await fixture();
  const loose = `seasons:${f.seriesId.toUpperCase()}:01-02`;
  const scope = await captureMigrationScope(f.db, {
    version: 3,
    domain: "series",
    rootFolderIds: [f.rootId],
    selections: [{ resourceRef: loose, slotKey: "hd" }],
  });
  expect(scope.selections).toEqual([{ resourceRef: f.packRef, slotKey: "hd" }]);
  expect(canonicalPackRef(loose)).toBe(f.packRef);
  expect(canonicalPackRef(`season:${f.seriesId.toUpperCase()}:003`)).toBe(`season:${f.seriesId}:3`);
  expect(canonicalPackRef("episode:x")).toBe("episode:x");
  // the same reviewed unit resolves under its loose spelling
  expect((await resolveMigrationScopeResource(f.db, scope, loose, "hd")).resourceRef).toBe(
    f.packRef
  );
  await expect(
    captureMigrationScope(f.db, {
      version: 3,
      domain: "series",
      rootFolderIds: [f.rootId],
      selections: [{ resourceRef: `seasons:${f.seriesId}:1-51`, slotKey: "hd" }],
    })
  ).rejects.toThrow(/contiguous ascending range/);
  await expect(
    captureMigrationScope(f.db, {
      version: 3,
      domain: "series",
      rootFolderIds: [f.rootId],
      selections: [
        { resourceRef: f.packRef, slotKey: "hd" },
        { resourceRef: `episode:${f.bySeason[2]![0]!}`, slotKey: "hd" },
      ],
    })
  ).rejects.toThrow(/overlap/);
});

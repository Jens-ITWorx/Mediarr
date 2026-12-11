import { mkdtempSync, mkdirSync, writeFileSync, rmSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository, RootFolderRepository, SeriesRepository } from "@mediarr/domain";
import { OwnershipGraph, type RegisteredRoot } from "@mediarr/storage";
import { coldArchiveProposals, type ArchiveObservation } from "./coldArchive.js";
import { STORAGE_TIERS_KEY } from "./storageBudget.js";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "../app.js";
import { createRuntime, type Runtime } from "./runtime.js";
import { RenamePreviewService } from "./renamePreview.js";
import { createUser } from "./users.js";

let ctx: TestDbContext;
let directory: string;
let hot: string;
let cold: string;
let roots: RegisteredRoot[];
let targetId: string;
let integrationId: string;
const now = new Date("2026-11-16T12:00:00Z");
const date = "2024-01-01T12:00:00.000Z";
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-cold-archive-"));
  hot = path.join(directory, "hot");
  cold = path.join(directory, "cold");
  mkdirSync(hot);
  mkdirSync(cold);
  roots = [
    { id: "hot-movies", kind: "library", domain: "movie", path: hot, writable: true },
    { id: "cold-movies", kind: "library", domain: "movie", path: cold, writable: true },
  ];
  targetId = await new RootFolderRepository(ctx.handle.db).create({
    domain: "movie",
    path: cold,
    label: "Cold Movies",
  });
  const device = String(lstatSync(hot).dev);
  await ctx.handle.db
    .insertInto("app_settings")
    .values({
      key: STORAGE_TIERS_KEY,
      value: JSON.stringify({ [device]: "hot", "fixture-cold-device": "cold" }),
      updated_at: now.toISOString(),
    })
    .execute();
  integrationId = randomUUID();
  await ctx.handle.db
    .insertInto("integrations")
    .values({
      id: integrationId,
      kind: "plex",
      name: "Fixture Plex",
      settings: "{}",
      enabled: 1,
      last_health: null,
      last_health_at: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    })
    .execute();
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(directory, { recursive: true, force: true });
});
// Two storage devices are synthetic; all file identity/containment/claim evidence is real disposable IO.
async function observe(file: string): Promise<ArchiveObservation> {
  const stat = lstatSync(file, { bigint: true });
  return {
    deviceId: file === cold ? "fixture-cold-device" : String(stat.dev),
    inode: String(stat.ino),
    sizeBytes: Number(stat.size),
    mtime: new Date(Number(stat.mtimeMs)).toISOString(),
    kind: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other",
  };
}
const proposals = (extra: { after?: string; limit?: number } = {}) =>
  coldArchiveProposals({
    db: ctx.handle.db,
    roots,
    adult: false,
    domain: "movie",
    now,
    observe,
    ...extra,
  });
async function movie(title = "Older Film") {
  const repository = new MovieRepository(ctx.handle.db);
  const id = await repository.create({ title, year: 2000 });
  const source = path.join(hot, `${id}.mkv`);
  writeFileSync(source, "inert fixture bytes");
  const stat = lstatSync(source, { bigint: true });
  const asset = await new FileAssetRepository(ctx.handle.db).upsertByPath({
    path: source,
    sizeBytes: Number(stat.size),
    mtime: new Date(Number(stat.mtimeMs)).toISOString(),
    deviceId: String(stat.dev),
    inode: String(stat.ino),
    linkCount: Number(stat.nlink),
  });
  await repository.attachFile((await repository.get(id))!.editions[0]!.id, asset.id);
  await new OwnershipGraph(ctx.handle.db).ingestLibraryFile(asset.id, source);
  await ctx.handle.db
    .insertInto("media_server_play_states")
    .values({
      integration_id: integrationId,
      file_asset_id: asset.id,
      played: 1,
      last_played_at: date,
      observed_at: now.toISOString(),
      file_size_bytes: Number(stat.size),
      file_mtime: new Date(Number(stat.mtimeMs)).toISOString(),
    })
    .execute();
  return { id, source, asset };
}

it("offers a known old played title on hot storage with only registered cold target IDs and existing reviewed relocation handoff", async () => {
  const item = await movie();
  const inventory = await ctx.handle.db.selectFrom("file_assets").selectAll().execute();
  const claims = await ctx.handle.db.selectFrom("ownership_claims").selectAll().execute();
  const result = await proposals();
  expect(result.proposals).toEqual([
    expect.objectContaining({
      resourceRef: `movie:${item.id}`,
      lastReportedPlayAt: date,
      bytes: 19,
      targetRootFolderIds: [targetId],
      handoff: expect.objectContaining({
        apply: "/library/root-move-apply",
        review: "/library/root-move-review",
      }),
    }),
  ]);
  expect(result.targets).toEqual([{ id: targetId, label: "Cold Movies" }]);
  expect(result.evidence).toMatchObject({
    movementRequiresFreshReview: true,
    activeTorrentObjectsExcluded: true,
  });
  expect(JSON.stringify(result)).not.toContain(directory.replace(/\\/g, "\\\\"));
  expect(readFileSync(item.source, "utf8")).toBe("inert fixture bytes");
  expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual(inventory);
  expect(await ctx.handle.db.selectFrom("ownership_claims").selectAll().execute()).toEqual(claims);
  for (const table of ["file_operations", "import_plans", "rename_operations", "jobs"] as const)
    expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
});

it("never treats unknown, stale, contradictory or byte-mismatched playback as old enough", async () => {
  const item = await movie();
  for (const change of [
    {
      played: 1,
      last_played_at: null,
      observed_at: now.toISOString(),
      file_size_bytes: item.asset.size_bytes,
    },
    {
      played: 1,
      last_played_at: date,
      observed_at: "2026-01-01T00:00:00.000Z",
      file_size_bytes: item.asset.size_bytes,
    },
    { played: 1, last_played_at: date, observed_at: now.toISOString(), file_size_bytes: 0 },
    {
      played: 1,
      last_played_at: "2026-11-15T00:00:00.000Z",
      observed_at: now.toISOString(),
      file_size_bytes: item.asset.size_bytes,
    },
  ]) {
    await ctx.handle.db.updateTable("media_server_play_states").set(change).execute();
    expect((await proposals()).proposals).toEqual([]);
  }
  await ctx.handle.db
    .updateTable("media_server_play_states")
    .set({ last_played_at: date })
    .execute();
  await ctx.handle.db
    .insertInto("trakt_watched")
    .values({
      identity_id: item.id,
      kind: "movie",
      last_watched_at: "2026-11-10T00:00:00.000Z",
      synced_at: now.toISOString(),
      plays: 1,
    })
    .execute();
  expect((await proposals()).proposals).toEqual([]);
});

it("does not discard a stale or unknown second enabled server behind one old played row", async () => {
  const item = await movie(), db = ctx.handle.db, other = randomUUID();
  await db.insertInto("integrations").values({ id: other, kind: "jellyfin", name: "Other server", settings: "{}", enabled: 1,
    last_health: null, last_health_at: null, created_at: now.toISOString(), updated_at: now.toISOString() }).execute();
  await db.insertInto("media_server_play_states").values({ integration_id: other, file_asset_id: item.asset.id, played: 0, last_played_at: null,
    observed_at: now.toISOString(), file_size_bytes: item.asset.size_bytes, file_mtime: "stale-file-binding" }).execute();
  expect((await proposals()).proposals).toHaveLength(0);
  await db.updateTable("media_server_play_states").set({ played: 1, last_played_at: date, file_size_bytes: null, file_mtime: item.asset.mtime })
    .where("integration_id", "=", other).execute();
  expect((await proposals()).proposals).toHaveLength(0);
});

it("includes a representation-only Movie asset in both the archive proposal and canonical root-move preview", async () => {
  const item = await movie(), db = ctx.handle.db, representationId = randomUUID();
  const edition = (await new MovieRepository(db).get(item.id))!.editions[0]!.id;
  await db.insertInto("movie_representations").values({ id: representationId, edition_id: edition, slot_key: "default", quality_profile_id: null,
    root_folder_id: null, monitored: 1, status: "filled", created_at: now.toISOString(), updated_at: now.toISOString() }).execute();
  await db.insertInto("movie_representation_files").values({ representation_id: representationId, file_asset_id: item.asset.id }).execute();
  await db.deleteFrom("movie_edition_files").where("file_asset_id", "=", item.asset.id).execute();
  expect((await proposals()).proposals).toMatchObject([{ resourceRef: `movie:${item.id}`, fileCount: 1 }]);
  const runtime = { libraryRoots: { movie: hot, series: hot }, workbench: { roots: () => roots } } as Runtime;
  const preview = await new RenamePreviewService(db, runtime).rootMovePreview(`movie:${item.id}`, targetId);
  expect(preview?.truncated).toBe(false); expect(preview?.totalFiles).toBe(1);
  expect(preview?.rows.map(row => row.fileAssetId)).toEqual([item.asset.id]);
  expect(await db.selectFrom("import_plans").selectAll().execute()).toHaveLength(0);
  const seed = await db.selectFrom("file_assets").selectAll().where("id", "=", item.asset.id).executeTakeFirstOrThrow();
  for (let offset = 0; offset < 250; offset += 25) {
    const files = Array.from({ length: 25 }, (_, index) => ({ ...seed, id: randomUUID(), path: path.join(hot, `budget-${offset + index}.mkv`) }));
    await db.insertInto("file_assets").values(files).execute();
    await db.insertInto("movie_representation_files").values(files.map(file => ({ representation_id: representationId, file_asset_id: file.id }))).execute();
  }
  expect((await proposals()).proposals).toHaveLength(0);
});

it("offers every Series asset through the existing complete root-move preview and refuses stale or missing episode proof", async () => {
  const db = ctx.handle.db, repo = new SeriesRepository(db), id = await repo.create({ title: "Older Series", year: 2000 });
  await repo.addSeason(id, 1);
  roots = roots.map(root => ({ ...root, domain: "series" }));
  await db.updateTable("root_folders").set({ domain: "series", label: "Cold Series" }).where("id", "=", targetId).execute();
  const assets: { id: string; mtime: string | null }[] = [];
  for (let episodeNumber = 1; episodeNumber <= 2; episodeNumber++) {
    const episode = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber, title: `Episode ${episodeNumber}`, airDate: "2000-01-01" });
    const source = path.join(hot, `Older.Series.S01E0${episodeNumber}.1080p.WEB-DL.mkv`);
    writeFileSync(source, `inert fixture ${episodeNumber}`);
    const stat = lstatSync(source, { bigint: true });
    const file = await new FileAssetRepository(db).upsertByPath({ path: source, sizeBytes: Number(stat.size), mtime: new Date(Number(stat.mtimeMs)).toISOString(),
      deviceId: String(stat.dev), inode: String(stat.ino), linkCount: Number(stat.nlink) });
    if (episodeNumber === 1) await repo.mapFileToEpisodes(file.id, [episode]);
    else {
      const representationId = randomUUID();
      await db.insertInto("episode_representations").values({ id: representationId, episode_identity_id: episode, slot_key: "default", quality_profile_id: null,
        root_folder_id: null, monitored: 1, status: "filled", created_at: now.toISOString(), updated_at: now.toISOString() }).execute();
      await db.insertInto("episode_representation_files").values([
        { representation_id: representationId, file_asset_id: file.id },
        { representation_id: representationId, file_asset_id: assets[0]!.id },
      ]).execute();
    }
    await new OwnershipGraph(db).ingestLibraryFile(file.id, source);
    await db.insertInto("media_server_play_states").values({ integration_id: integrationId, file_asset_id: file.id, played: 1, last_played_at: date,
      observed_at: now.toISOString(), file_size_bytes: Number(stat.size), file_mtime: file.mtime }).execute();
    assets.push(file);
  }
  const read = () => coldArchiveProposals({ db, roots, adult: false, domain: "series", now, observe });
  expect((await read()).proposals).toMatchObject([{ resourceRef: `series:${id}`, fileCount: 2, targetRootFolderIds: [targetId] }]);
  const runtime = { libraryRoots: { movie: hot, series: hot }, workbench: { roots: () => roots } } as Runtime;
  const preview = await new RenamePreviewService(db, runtime).rootMovePreview(`series:${id}`, targetId);
  expect(preview?.truncated).toBe(false); expect(preview?.totalFiles).toBe(2);
  expect(new Set(preview?.rows.map(row => row.fileAssetId))).toEqual(new Set(assets.map(file => file.id)));
  expect(preview?.rows.find(row => row.fileAssetId === assets[0]!.id)?.proposedPath).toMatch(/E01.*E02/);
  // The advice's 250-file scan budget must not become a product ceiling for root moves.
  for (let episodeNumber = 3; episodeNumber <= 251; episodeNumber++) {
    const episode = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber, title: `Episode ${episodeNumber}`, airDate: "2000-01-01" });
    const source = path.join(hot, `Older.Series.S01E${episodeNumber}.mkv`);
    writeFileSync(source, `inert fixture ${episodeNumber}`);
    const stat = lstatSync(source, { bigint: true });
    const file = await new FileAssetRepository(db).upsertByPath({ path: source, sizeBytes: Number(stat.size), mtime: new Date(Number(stat.mtimeMs)).toISOString(),
      deviceId: String(stat.dev), inode: String(stat.ino), linkCount: Number(stat.nlink) });
    const representationId = randomUUID();
    await db.insertInto("episode_representations").values({ id: representationId, episode_identity_id: episode, slot_key: "default", quality_profile_id: null,
      root_folder_id: null, monitored: 1, status: "filled", created_at: now.toISOString(), updated_at: now.toISOString() }).execute();
    await db.insertInto("episode_representation_files").values({ representation_id: representationId, file_asset_id: file.id }).execute();
    assets.push(file);
  }
  const complete = await new RenamePreviewService(db, runtime).rootMovePreview(`series:${id}`, targetId);
  expect(complete?.truncated).toBe(false); expect(complete?.totalFiles).toBe(251);
  expect(complete?.rows).toHaveLength(251);
  expect(new Set(complete?.rows.map(row => row.fileAssetId))).toEqual(new Set(assets.map(file => file.id)));
  // Restore the original two-file proposal so stale and missing evidence each prove the refusal.
  await db.deleteFrom("episode_representation_files").where("file_asset_id", "in", assets.slice(2).map(file => file.id)).execute();
  await db.updateTable("media_server_play_states").set({ observed_at: "2026-01-01T00:00:00Z" }).where("file_asset_id", "=", assets[1]!.id).execute();
  expect((await read()).proposals).toHaveLength(0);
  await db.updateTable("media_server_play_states").set({ observed_at: now.toISOString() }).execute();
  await db.updateTable("file_assets").set({ missing_since: now.toISOString() }).where("id", "=", assets[1]!.id).execute();
  expect((await read()).proposals).toHaveLength(0);
  expect(await db.selectFrom("import_plans").selectAll().execute()).toHaveLength(0);
  expect(await db.selectFrom("file_operations").selectAll().execute()).toHaveLength(0);
});

it("excludes unknown ownership, current file drift, private overlap and unregistered cold targets", async () => {
  const item = await movie();
  await ctx.handle.db.updateTable("ownership_claims").set({ active: 0 }).execute();
  expect((await proposals()).proposals).toEqual([]);
  await ctx.handle.db.updateTable("ownership_claims").set({ active: 1 }).execute();
  roots.push({ id: "library:adult", kind: "library", domain: "adult", path: hot, writable: true });
  expect((await proposals()).proposals).toEqual([]);
  roots.pop();
  roots = roots.filter((root) => root.id !== "cold-movies");
  expect((await proposals()).targets).toEqual([]);
  roots.push({ id: "cold-movies", kind: "library", domain: "movie", path: cold, writable: true });
  writeFileSync(item.source, "changed");
  expect((await proposals()).proposals).toEqual([]);
});

it("paginates proposals by stable title identity without requiring another copy of a reviewed plan", async () => {
  const a = await movie("A");
  const b = await movie("B");
  const first = await proposals({ limit: 1 });
  expect(first.proposals).toHaveLength(1);
  expect(first.nextCursor).not.toBeNull();
  const second = await proposals({ limit: 1, after: first.nextCursor! });
  expect(second.proposals, JSON.stringify(second)).toHaveLength(1);
  expect(new Set([...first.proposals, ...second.proposals].map((row) => row.resourceRef))).toEqual(
    new Set([`movie:${a.id}`, `movie:${b.id}`])
  );
  expect(second.nextCursor).toBeNull();
});

it("registers an authenticated admin read in Observe without enqueueing effects", async () => {
  const runtime = createRuntime(ctx.handle.db, { dataDir: directory, masterKey: "42".repeat(32) });
  runtime.workbench.roots = () => roots;
  const app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const url = "/api/v1/storage/cold-archive/proposals";
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(true);
    const response = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ proposals: [], targets: [] });
    await createUser(ctx.handle.db, {
      username: "viewer",
      password: "correct-horse-viewer",
      role: "user",
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    const viewer = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    expect((await app.inject({ method: "GET", url, headers: { cookie: viewer } })).statusCode).toBe(
      403
    );
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  } finally {
    await app.close();
  }
});

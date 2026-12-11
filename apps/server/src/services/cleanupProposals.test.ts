import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository, RepresentationProfileRepository } from "@mediarr/domain";
import { cleanupProposals } from "./cleanupProposals.js";
import { observeWeeklyCleanup, readWeeklyCleanup } from "./weeklyCleanupReport.js";
import type { JobContext } from "@mediarr/jobs";

let ctx: TestDbContext;
const now = new Date("2026-11-16T12:00:00.000Z");
const mtime = "2025-01-01T00:00:00.000Z";
const integrationId = "cleanup-test-server";
const roots = [{ id: "library:movie", path: "/media/movies", kind: "library" as const, domain: "movie", writable: true }];
const proposal = (targetBytes?: number) => cleanupProposals({ db: ctx.handle.db, roots, adult: false, adultRoot: null, now,
  ...(targetBytes === undefined ? {} : { targetBytes }) });
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  await ctx.handle.db.insertInto("integrations").values({ id: integrationId, kind: "plex", name: "Test", settings: "{}", enabled: 1,
    last_health: null, last_health_at: null, created_at: nowIso(), updated_at: nowIso() }).execute();
});
afterEach(async () => { await ctx.cleanup(); });
async function movie(title: string, bytes: number, links: number | null = 1) {
  const repo = new MovieRepository(ctx.handle.db);
  const id = await repo.create({ title, year: 2000 });
  const editionId = (await repo.get(id))!.editions[0]!.id;
  const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: `/media/movies/${id}.mkv`, sizeBytes: bytes, mtime });
  await ctx.handle.db.updateTable("file_assets").set({ link_count: links }).where("id", "=", file.id).execute();
  await repo.attachFile(editionId, file.id);
  await ctx.handle.db.insertInto("media_server_play_states").values({ integration_id: integrationId, file_asset_id: file.id,
    played: 1, last_played_at: "2025-11-01T00:00:00.000Z", observed_at: now.toISOString(), file_size_bytes: bytes, file_mtime: mtime }).execute();
  return { id, fileId: file.id, editionId };
}

it("builds old-watched proposals from current bytes and keeps a disk target distinct from recycling", async () => {
  const a = await movie("Older watched", 600), b = await movie("Other watched", 500), linked = await movie("Seeding hardlink", 900, 2);
  // The same file attached to another edition must not double its estimated yield.
  const edition = randomUUID();
  await ctx.handle.db.insertInto("movie_editions").values({ id: edition, movie_identity_id: a.id, name: "Other", is_default: 0, created_at: nowIso() }).execute();
  await ctx.handle.db.insertInto("movie_edition_files").values({ edition_id: edition, file_asset_id: a.fileId }).execute();
  const result = await proposal(1000);
  expect(result.candidates.find(row => row.id === `movie:${a.id}`)?.libraryBytes).toBe(600);
  expect(result.candidates.find(row => row.id === `movie:${linked.id}`)?.potentialDiskBytes).toBeNull();
  expect(new Set(result.selection.ids)).toEqual(new Set([`movie:${a.id}`, `movie:${b.id}`]));
  expect(result.selection).toMatchObject({ libraryBytes: 1100, potentialDiskBytes: 1100, targetCoveredByEstimate: true });
  expect(result.immediateFreedBytes).toBe(0);
  expect(result.requiresFreshReview).toBe(true);
  expect(JSON.stringify(result)).not.toContain("/media/movies/");
  expect((await ctx.handle.db.selectFrom("movie_edition_files").selectAll().execute())).toHaveLength(4);
  expect((await ctx.handle.db.selectFrom("recycle_items").selectAll().execute())).toHaveLength(0);
});

it("refuses unknown, stale, conflicting, protected and incomplete watch evidence", async () => {
  const unknown = await movie("Unknown", 100), stale = await movie("Stale file", 100), recent = await movie("Recently watched", 100),
    oldObservation = await movie("Old observation", 100), held = await movie("Protected", 100), incomplete = await movie("Incomplete", 100);
  await ctx.handle.db.deleteFrom("media_server_play_states").where("file_asset_id", "=", unknown.fileId).execute();
  await ctx.handle.db.updateTable("media_server_play_states").set({ file_mtime: "2024-01-01" }).where("file_asset_id", "=", stale.fileId).execute();
  await ctx.handle.db.updateTable("media_server_play_states").set({ last_played_at: "2026-11-15" }).where("file_asset_id", "=", recent.fileId).execute();
  await ctx.handle.db.updateTable("media_server_play_states").set({ observed_at: "2026-01-01" }).where("file_asset_id", "=", oldObservation.fileId).execute();
  await ctx.handle.db.insertInto("app_settings").values({ key: `representation.retention.hold.${held.fileId}`,
    value: "malformed-protection-is-not-permission", updated_at: nowIso() }).execute();
  const extra = await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: "/media/movies/unknown-second.mkv", sizeBytes: 100, mtime });
  await new MovieRepository(ctx.handle.db).attachFile(incomplete.editionId, extra.id);
  expect((await proposal()).candidates).toEqual([]);
  const conflict = await movie("Conflicting server", 100);
  await ctx.handle.db.updateTable("media_server_play_states").set({ played: 0 }).where("file_asset_id", "=", conflict.fileId).execute();
  expect((await proposal()).candidates).toEqual([]);
});

it("offers visible recycle review without inventing hardlink yield or counting it toward a disk target", async () => {
  await ctx.handle.db.insertInto("recycle_items").values({ id: "public-recycle", original_path: "/media/movies/old.mkv", recycle_path: "/recycle/private-path.mkv",
    size_bytes: 5000, reason: "test", deleted_at: "2026-01-01", retention_until: "2026-01-15", restored_at: null, purged_at: null }).execute();
  const result = await proposal(1000);
  expect(result.candidates).toMatchObject([{ source: "recycle", libraryBytes: 5000, potentialDiskBytes: null,
    review: { kind: "recycle-retention", recycleId: "public-recycle" } }]);
  expect(result.selection).toMatchObject({ ids: [], targetCoveredByEstimate: false });
  expect(JSON.stringify(result)).not.toContain("private-path");
  await expect(cleanupProposals({ db: ctx.handle.db, roots, adult: false, adultRoot: null, rootId: "hidden-root", now })).rejects.toThrow("Unknown visible");
});

it("does not discard a second enabled server's stale or unknown binding behind a current played row", async () => {
  const item = await movie("Conflicting server evidence", 100);
  await ctx.handle.db.insertInto("integrations").values({ id: "other-enabled", kind: "jellyfin", name: "Other", settings: "{}", enabled: 1,
    last_health: null, last_health_at: null, created_at: nowIso(), updated_at: nowIso() }).execute();
  await ctx.handle.db.insertInto("media_server_play_states").values({ integration_id: "other-enabled", file_asset_id: item.fileId,
    played: 0, last_played_at: null, observed_at: now.toISOString(), file_size_bytes: 100, file_mtime: "old-file" }).execute();
  expect((await proposal()).candidates).toHaveLength(0);
  await ctx.handle.db.updateTable("media_server_play_states").set({ played: 1, last_played_at: "2025-11-01", file_size_bytes: null, file_mtime: mtime })
    .where("integration_id", "=", "other-enabled").execute();
  expect((await proposal()).candidates).toHaveLength(0);
});

it("selects a proven mixed set, deduplicates overlapping assets and preserves the retained duplicate counterpart", async () => {
  const canonical = await movie("Canonical", 300), duplicate = await movie("Duplicate", 300), watched = await movie("Watched", 200);
  const db = ctx.handle.db, planId = randomUUID();
  for (const [item, inode] of [[canonical, "10"], [duplicate, "11"]] as const)
    await db.updateTable("file_assets").set({ device_id: "1", inode }).where("id", "=", item.fileId).execute();
  const files = await db.selectFrom("file_assets").selectAll().where("id", "in", [canonical.fileId, duplicate.fileId]).execute();
  const snapshot = (id: string) => { const file = files.find(row => row.id === id)!; return { assetId: id, path: file.path,
    identity: { deviceId: "1", inode: file.inode!, sizeBytes: 300, type: "file", mode: 420, uid: "0", gid: "0" } }; };
  const payload = { kind: "music-dedup", version: 1, id: planId, root: roots[0]!.path, canonical: snapshot(canonical.fileId), duplicate: snapshot(duplicate.fileId),
    sha256: "a".repeat(64), stagePath: "/media/movies/.stage", backupPath: "/media/movies/.backup" };
  const revision = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  await db.insertInto("import_plans").values({ id: planId, status: "planned", plan: JSON.stringify({ ...payload, revision }), correlation_id: `integrity-duplicate-remediation:${randomUUID()}:${duplicate.fileId}:${randomUUID()}`,
    created_at: now.toISOString(), updated_at: now.toISOString(), completed_at: null, error: null, op_count: 3 }).execute();
  const profileId = await new RepresentationProfileRepository(db).create({ name: "Keep newer copy", domain: "movie", slots: [
    { key: "old", label: "Old", qualityProfileId: null, rootFolderId: null, clientTag: null, required: true,
      lifecycle: { subtitlesEnabled: false, subtitleProfileId: null, publishToMediaServer: true, publishToTdarr: false,
        retention: { mode: "managed", minimumAgeDays: 0, gracePeriodDays: 0, requireWatched: false, requireStoragePressure: false } } },
    { key: "new", label: "New", qualityProfileId: null, rootFolderId: null, clientTag: null, required: true },
  ] });
  const managed = await movie("Managed", 100), kept = await movie("Kept version", 400);
  await db.updateTable("movies").set({ representation_profile_id: profileId }).where("identity_id", "=", managed.id).execute();
  await db.updateTable("file_assets").set({ created_at: "2025-01-01T00:00:00Z" }).where("id", "=", managed.fileId).execute();
  for (const [slot, fileId] of [["old", managed.fileId], ["new", kept.fileId]] as const) {
    const id = randomUUID();
    await db.insertInto("movie_representations").values({ id, edition_id: managed.editionId, slot_key: slot, quality_profile_id: null, root_folder_id: null,
      monitored: 1, status: "filled", created_at: nowIso(), updated_at: nowIso() }).execute();
    await db.insertInto("movie_representation_files").values({ representation_id: id, file_asset_id: fileId }).execute();
  }
  await db.insertInto("recycle_items").values({ id: "mixed-recycle", original_path: "/media/movies/recycled.mkv", recycle_path: "/recycle/item", size_bytes: 50,
    reason: "test", deleted_at: "2025-01-01", retention_until: "2025-02-01", restored_at: null, purged_at: null }).execute();
  const offered = await proposal();
  expect(new Set(offered.candidates.map(row => row.source))).toEqual(new Set(["watched-old", "recycle", "byte-duplicate", "redundant-representation"]));
  const retention = offered.candidates.find(row => row.source === "redundant-representation")!;
  const selected = await cleanupProposals({ db, roots, adult: false, adultRoot: null, now, targetBytes: 600,
    selectedIds: [`duplicate:${planId}`, `movie:${duplicate.id}`, `movie:${canonical.id}`, `movie:${watched.id}`, retention.id, "recycle:mixed-recycle"] });
  expect(selected.selection).toMatchObject({ libraryBytes: 650, potentialDiskBytes: 600, targetCoveredByEstimate: true, blockedIds: [`movie:${canonical.id}`] });
  expect(selected.immediateFreedBytes).toBe(0);
  expect(offered.candidates.find(row => row.source === "byte-duplicate")?.review).toMatchObject({ kind: "byte-duplicate-plan", surface: "storage-audio" });
  expect((await cleanupProposals({ db, roots, adult: false, adultRoot: null, now, targetBytes: 600, selectedIds: [] })).selection).toMatchObject({ ids: [], libraryBytes: 0, potentialDiskBytes: 0 });
  await db.updateTable("import_plans").set({ plan: JSON.stringify({ ...payload, sha256: "quick-hash-only", revision }) }).where("id", "=", planId).execute();
  expect((await proposal()).candidates.some(row => row.source === "byte-duplicate")).toBe(false);
});

it("continues beyond 5000 mappings and publishes a weekly ID-only report whose reads freshly reprove watch evidence", async () => {
  const base = await movie("Page seed", 10), db = ctx.handle.db;
  const template = await db.selectFrom("file_assets").selectAll().where("id", "=", base.fileId).executeTakeFirstOrThrow();
  const assets = Array.from({ length: 99 }, () => { const id = randomUUID(); return { ...template, id, path: `/media/movies/${id}.mkv` }; });
  for (let offset = 0; offset < assets.length; offset += 40) await db.insertInto("file_assets").values(assets.slice(offset, offset + 40)).execute();
  const assetIds = [base.fileId, ...assets.map(row => row.id)];
  for (const fileId of assetIds.slice(1)) await db.insertInto("media_server_play_states").values({ integration_id: integrationId, file_asset_id: fileId,
    played: 1, last_played_at: "2025-11-01T00:00:00.000Z", observed_at: now.toISOString(), file_size_bytes: 10, file_mtime: mtime }).execute();
  const editions = [base.editionId];
  for (let i = 0; i < 50; i++) { const repo = new MovieRepository(db), id = await repo.create({ title: `Page movie ${i}` }); editions.push((await repo.get(id))!.editions[0]!.id); }
  for (const edition of editions) {
    const ids = edition === base.editionId ? assetIds.slice(1) : assetIds;
    await db.insertInto("movie_edition_files").values(ids.map(fileAssetId => ({ edition_id: edition, file_asset_id: fileAssetId }))).execute();
  }
  const first = await proposal();
  expect(first.candidates).toHaveLength(50); expect(first.nextCursor).not.toBeNull();
  const second = await cleanupProposals({ db, roots, adult: false, adultRoot: null, now, cursor: first.nextCursor! });
  expect(second.candidates).toHaveLength(1); expect(second.nextCursor).toBeNull();
  const controller = new AbortController(), raise = vi.fn(async () => "incident");
  const context: JobContext = { jobId: "weekly", correlationId: "weekly", payload: {}, signal: controller.signal,
    assertActive: async () => { controller.signal.throwIfAborted(); }, setPhase: async () => {}, setProgress: async () => {}, enqueueChild: async () => "child" };
  const result = await observeWeeklyCleanup({ ctx: context, db, roots: () => roots, attention: { raise }, now });
  expect(result).toMatchObject({ complete: true, capturedCandidates: 51 }); expect(raise).toHaveBeenCalledTimes(1);
  const saved = await db.selectFrom("app_settings").select("value").where("key", "=", "cleanup.weekly.observation").executeTakeFirstOrThrow();
  expect(saved.value).not.toContain("Page seed"); expect(saved.value).not.toContain("/media/movies");
  expect((await readWeeklyCleanup({ db, roots, adultRoot: null, now })).candidates).toHaveLength(50);
  await db.updateTable("media_server_play_states").set({ played: 0 }).execute();
  expect((await readWeeklyCleanup({ db, roots, adultRoot: null, now })).candidates).toHaveLength(0);
  controller.abort(new Error("cancelled"));
  await expect(observeWeeklyCleanup({ ctx: context, db, roots: () => roots, attention: { raise }, now: new Date("2026-11-23T12:00:00Z") })).rejects.toThrow("cancelled");
  expect((await db.selectFrom("app_settings").select("value").where("key", "=", "cleanup.weekly.observation").executeTakeFirstOrThrow()).value).toBe(saved.value);
});

import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, utimes, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { CreatorRepository } from "@mediarr/creator";
import { NamingEngine } from "@mediarr/naming";
import { statIdentity } from "@mediarr/storage";
import { SafeHttpClient } from "@mediarr/networking";
import { loadConfig } from "@mediarr/config";
import type { RegisteredRoot } from "@mediarr/workbench";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { creatorDisplayArtworkFingerprint, resolveCreatorDisplayArtwork } from "./services/creator-display-artwork.js";
import { creatorFolder } from "./services/creatorArtwork.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp1sAAAAASUVORK5CYII=", "base64");
let ctx: TestDbContext, dir: string, roots: RegisteredRoot[], creator: string, media: string, thumbnail: string, snapshot: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-creator-display-"));
  ctx = await createSqliteTestDb();
  const root = path.join(dir, "media", "creators");
  roots = [{ id: "library:creator", kind: "library", domain: "creator", path: root, writable: false }];
  const folder = path.join(root, "Channel");
  await mkdir(folder, { recursive: true });
  const repo = new CreatorRepository(ctx.handle.db);
  creator = await repo.findOrCreateCreator({ providerChannelId: "channel", name: "Channel" });
  media = (await repo.upsertMedia({ providerMediaId: "clip", creatorIdentityId: creator, title: "Clip", url: "https://www.youtube.com/watch?v=clip", contentKind: "video", durationSeconds: 65 })).id;
  async function asset(name: string, bytes: Buffer | string) {
    const file = path.join(folder, name).replace(/\\/g, "/");
    await writeFile(file, bytes);
    const stat = await statIdentity(file), id = randomUUID(), at = new Date().toISOString();
    await ctx.handle.db.insertInto("file_assets").values({ id, path: file, size_bytes: stat.sizeBytes, mtime: stat.mtime, device_id: stat.deviceId, inode: stat.inode, link_count: stat.linkCount, media_info: null, quick_hash: null, import_quality: null, post_processing_until: null, verified_at: null, missing_since: null, discovered_at: at, created_at: at, updated_at: at }).execute();
    return { id, file };
  }
  await repo.linkMediaFile(media, (await asset("clip.mp4", "synthetic media")).id);
  thumbnail = (await asset("clip.png", png)).file;
  await asset("poster.png", png);
  await asset("fanart.png", png);
  snapshot = await repo.recordSnapshot({ mediaIdentityId: media, providerMediaId: "clip", channelId: "channel", playlistIds: [], title: "Clip", publishedAt: null, extractorVersion: "fixture", formatCandidates: [], selectedFormat: null, subtitles: [], assets: [{ kind: "thumbnail", path: thumbnail }], sourceUrl: "https://www.youtube.com/watch?v=clip", policyVersion: null, effectivePolicy: await repo.effectivePolicy(media) });
});
afterEach(async () => { vi.restoreAllMocks(); await ctx.cleanup(); await rm(dir, { recursive: true, force: true }); });

it("serves ID-bound creator poster/banner and recorded thumbnails through authenticated read-only routes", async () => {
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    const cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(true);
    const request = vi.spyOn(SafeHttpClient.prototype, "request");
    const detail = await app.inject({ url: `/api/v1/creators/${creator}`, headers: { cookie } });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().creator).toMatchObject({ posterUrl: `/api/v1/artwork/poster/${creator}`, backdropUrl: `/api/v1/artwork/backdrop/${creator}` });
    expect(detail.json().media[0]).toMatchObject({ posterUrl: `/api/v1/artwork/poster/${media}`, duration_seconds: 65 });
    for (const target of [`poster/${creator}`, `backdrop/${creator}`, `poster/${media}`]) {
      const response = await app.inject({ url: `/api/v1/artwork/${target}`, headers: { cookie } });
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).toEqual(png);
      expect(response.headers["cache-control"]).toContain("private");
      expect((await app.inject({ url: `/api/v1/artwork/${target}` })).statusCode).toBe(401);
    }
    await utimes(thumbnail, new Date(), new Date(Date.now() + 10000));
    expect((await app.inject({ url: `/api/v1/artwork/poster/${media}`, headers: { cookie } })).statusCode).toBe(404);
    expect(request).not.toHaveBeenCalled();
    await ctx.handle.db.updateTable("media_identities").set({ kind: "adult-scene" }).where("id", "=", creator).execute();
    expect((await app.inject({ url: `/api/v1/artwork/poster/${creator}`, headers: { cookie } })).statusCode).toBe(404);
  } finally { await app.close(); }
});

it("keeps absent, unrecorded, mismatched and ambiguous artwork unknown", async () => {
  expect((await resolveCreatorDisplayArtwork(ctx.handle.db, media, "poster", roots))?.bytes).toEqual(png);
  expect(await resolveCreatorDisplayArtwork(ctx.handle.db, media, "backdrop", roots)).toBeNull();
  expect(await resolveCreatorDisplayArtwork(ctx.handle.db, media, "poster", [])).toBeNull();
  await ctx.handle.db.updateTable("creator_extraction_snapshots").set({ assets: JSON.stringify([{ kind: "thumbnail", path: path.join(dir, "outside", "clip.png") }]) }).where("id", "=", snapshot).execute();
  expect(await resolveCreatorDisplayArtwork(ctx.handle.db, media, "poster", roots)).toBeNull();
  await ctx.handle.db.updateTable("creator_extraction_snapshots").set({ assets: "x".repeat(70000) }).where("id", "=", snapshot).execute();
  expect(await resolveCreatorDisplayArtwork(ctx.handle.db, media, "poster", roots)).toBeNull();
  await ctx.handle.db.updateTable("creator_extraction_snapshots").set({ assets: JSON.stringify([{ kind: "thumbnail", path: path.join(dir, "escape.png") }]) }).where("id", "=", snapshot).execute();
  expect(await resolveCreatorDisplayArtwork(ctx.handle.db, media, "poster", roots)).toBeNull();
  await ctx.handle.db.updateTable("creator_extraction_snapshots").set({ assets: " ".repeat(65537) }).where("id", "=", snapshot).execute();
  expect(await resolveCreatorDisplayArtwork(ctx.handle.db, media, "poster", roots)).toBeNull();
  await new CreatorRepository(ctx.handle.db).findOrCreateCreator({ providerChannelId: "other-channel", name: "Channel" });
  expect(await resolveCreatorDisplayArtwork(ctx.handle.db, creator, "poster", roots)).toBeNull();
});

it("rejects changed current image evidence instead of retaining stale bytes", async () => {
  expect(await creatorDisplayArtworkFingerprint(ctx.handle.db, media, "poster", roots)).toBeTruthy();
  const image = await ctx.handle.db.selectFrom("file_assets").select(["id", "mtime"]).where("path", "=", thumbnail).executeTakeFirstOrThrow();
  await ctx.handle.db.updateTable("file_assets").set({ mtime: null }).where("id", "=", image.id).execute();
  expect(await creatorDisplayArtworkFingerprint(ctx.handle.db, media, "poster", roots)).toBeNull();
  await ctx.handle.db.updateTable("file_assets").set({ mtime: image.mtime }).where("id", "=", image.id).execute();
  await utimes(thumbnail, new Date(), new Date(Date.now() + 10000));
  expect(await creatorDisplayArtworkFingerprint(ctx.handle.db, media, "poster", roots)).toBeNull();
  expect(await resolveCreatorDisplayArtwork(ctx.handle.db, media, "poster", roots)).toBeNull();
});

it("rejects a foreign creator claim in a folder containing a non-BMP character", async () => {
  const old = path.dirname(thumbnail), name = "Channel 😀";
  const folder = creatorFolder(new NamingEngine(), name, roots[0]!.path)!;
  await rename(old, folder);
  await ctx.handle.db.updateTable("creators").set({ name }).where("identity_id", "=", creator).execute();
  const assets = await ctx.handle.db.selectFrom("file_assets").select(["id", "path"]).execute();
  for (const asset of assets) await ctx.handle.db.updateTable("file_assets").set({ path: path.posix.join(folder, path.basename(asset.path)) }).where("id", "=", asset.id).execute();
  expect((await resolveCreatorDisplayArtwork(ctx.handle.db, creator, "poster", roots))?.bytes).toEqual(png);
  const repo = new CreatorRepository(ctx.handle.db);
  const foreign = await repo.findOrCreateCreator({ providerChannelId: "foreign-channel", name: "Foreign channel" });
  const other = await repo.upsertMedia({ providerMediaId: "foreign", creatorIdentityId: foreign, title: "Foreign clip", url: "https://www.youtube.com/watch?v=foreign", contentKind: "video" });
  const own = await repo.getMedia(media);
  await repo.linkMediaFile(other.id, own!.file_asset_id!);
  expect(await resolveCreatorDisplayArtwork(ctx.handle.db, creator, "poster", roots)).toBeNull();
});

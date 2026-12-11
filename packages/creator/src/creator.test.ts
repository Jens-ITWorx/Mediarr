import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EffectBroker, type EffectCapability } from "@mediarr/effects";
import { mintTestCapability } from "@mediarr/effects/testing";
import { createSqliteTestDb, testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import type { FfprobeRunner } from "@mediarr/storage";
import { CreatorRepository } from "./repository.js";
import { CreatorAcquisition } from "./pipeline.js";
import { CREATOR_REPRESENTATIONS } from "./format.js";
import { ExtractorError, type DownloadRequest, type DownloadResult, type ExtractorCapabilities, type ExtractorProvider, type ItemMetadata } from "./extractor.js";
import { testWriteAuthorizer, testDomainImportAuthority } from "@mediarr/storage/testing";

const videoProbe: FfprobeRunner = async () => JSON.stringify({ format: { format_name: "mp4", duration: "600" }, streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }, { codec_type: "audio", codec_name: "aac" }] });

/** A fake extractor: download() writes a staged file and returns evidence; can be scripted to fail. */
class FakeExtractor implements ExtractorProvider {
  readonly key = "youtube";
  fail: ExtractorError | null = null;
  async capabilities(): Promise<ExtractorCapabilities> {
    return { reachable: true, version: "2026.03.01", supportsFlatPlaylist: true, supportsFormatSelection: true, supportsSubtitles: true, supportsSponsorBlock: true };
  }
  async listSource() {
    return [];
  }
  async probe(): Promise<ItemMetadata> {
    throw new Error("not used");
  }
  async download(req: DownloadRequest): Promise<DownloadResult> {
    if (this.fail) throw this.fail;
    const media = path.join(req.stagingDir, "vid1.mp4");
    await writeFile(media, Buffer.from("video-bytes"));
    const sidecars: { kind: string; path: string }[] = [];
    if (req.assets?.infoJson) {
      const info = path.join(req.stagingDir, "vid1.info.json");
      await writeFile(info, "{}");
      sidecars.push({ kind: "info-json", path: info });
    }
    return { mediaFile: media, sidecars, selectedFormatId: "137+140", extractorVersion: "2026.03.01" };
  }
}

// ---- repository (both dialects) --------------------------------------------
for (const dialect of await testDialects()) {
  describe(`CreatorRepository [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let repo: CreatorRepository;
    beforeEach(async () => {
      ctx = await dialect.create();
      repo = new CreatorRepository(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("keys the creator on the stable channel id — a handle/name change keeps the SAME identity", async () => {
      const id1 = await repo.findOrCreateCreator({ providerChannelId: "UC123", name: "Old Name", handle: "@oldhandle" });
      const id2 = await repo.findOrCreateCreator({ providerChannelId: "UC123", name: "New Name", handle: "@newhandle" });
      expect(id2).toBe(id1); // same channel id → same Mediarr identity despite rename
    });

    it("dedupes media by provider media id (one canonical identity across sources)", async () => {
      const a = await repo.upsertMedia({ providerMediaId: "vidABC", title: "T", url: "u", contentKind: "video" });
      const b = await repo.upsertMedia({ providerMediaId: "vidABC", title: "T2", url: "u", contentKind: "video" });
      expect(a.created).toBe(true);
      expect(b.created).toBe(false);
      expect(b.id).toBe(a.id);
    });

    it("overlapping channel + playlist memberships → ONE media, deterministic effective policy", async () => {
      const now = nowIso();
      // two monitorable sources with policies: channel=review, playlist=auto
      await ctx.handle.db.insertInto("monitorable_sources").values([
        srcRow("src-chan", "channel", "youtube-channel", JSON.stringify({ futureMode: "review", initialHistory: { kind: "future-only" } }), now),
        srcRow("src-pl", "Homelab", "youtube-playlist", JSON.stringify({ futureMode: "auto", initialHistory: { kind: "future-only" } }), now),
      ]).execute();
      const mediaId = (await repo.upsertMedia({ providerMediaId: "vidX", title: "Homelab Tour", url: "u", contentKind: "video", durationSeconds: 1200 })).id;
      await repo.addMembership(mediaId, "src-chan", "channel");
      await repo.addMembership(mediaId, "src-pl", "playlist");
      await repo.addMembership(mediaId, "src-pl", "playlist"); // idempotent

      const memberships = await repo.listMemberships(mediaId);
      expect(memberships).toHaveLength(2); // ONE media, TWO memberships (not two media)
      const eff = await repo.effectivePolicy(mediaId);
      expect(eff.action).toBe("auto-acquire");
      expect(eff.decidedBySourceId).toBe("src-pl"); // playlist auto beats channel review
      expect(eff.explanation.find((e) => e.sourceId === "src-chan")?.action).toBe("review");
    });

    it("records durable failure state (permanent errors persist)", async () => {
      const id = (await repo.upsertMedia({ providerMediaId: "gone", title: "Gone", url: "u", contentKind: "video" })).id;
      await repo.recordFailure(id, { kind: "deleted", permanent: true, error: "removed by the uploader" });
      const f = await repo.getFailure(id);
      expect(f?.permanent).toBe(1);
      expect(f?.kind).toBe("deleted");
    });
  });
}

// ---- pipeline E2E (SQLite) --------------------------------------------------
describe("CreatorAcquisition pipeline (staging → Media Truth → journaled import)", () => {
  let ctx: TestDbContext;
  let repo: CreatorRepository;
  let tmp: string;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    await ctx.handle.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    repo = new CreatorRepository(ctx.handle.db);
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-creator-e2e-"));
  });
  afterEach(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  const svc = (ext: ExtractorProvider, authorizeAcquire: () => Promise<EffectCapability | null> = () => mintTestCapability("ACQUISITION")) =>
    new CreatorAcquisition(ctx.handle.db, ext, { authorizeAcquire, completionAuthority: testDomainImportAuthority(), authorizeWrite: testWriteAuthorizer(),  importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false }, libraryRoot: path.join(tmp, "library"), ffprobeRunner: videoProbe, stagingRoot: tmp });

  it("does not stage or download when Observe begins during awaited policy resolution", async () => {
    const mediaId = (await repo.upsertMedia({ providerMediaId: "late", title: "Late", url: "u", contentKind: "video" })).id;
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let observing = false;
    const broker = new EffectBroker({ authorize: async () => ({ allowed: !observing, planOnly: false, mode: observing ? "observe" : "normal", reason: "fixture mode" }) });
    const effectivePolicy = CreatorRepository.prototype.effectivePolicy;
    const policy = vi.spyOn(CreatorRepository.prototype, "effectivePolicy").mockImplementation(async function (this: CreatorRepository, id: string) {
      const result = await effectivePolicy.call(this, id);
      reached.resolve(); await resume.promise;
      return result;
    });
    const ext = new FakeExtractor();
    const download = vi.spyOn(ext, "download");
    const acquiring = svc(ext, async () => {
      const grant = await broker.authorize("ACQUISITION", "creator.download");
      return grant.granted ? grant.capability : null;
    }).acquire(mediaId, CREATOR_REPRESENTATIONS.archive!);
    try {
      await reached.promise;
      observing = true;
      resume.resolve();
      expect((await acquiring).status).toBe("skipped");
      expect(download).not.toHaveBeenCalled();
      expect(readdirSync(tmp)).toEqual([]);
      expect(await repo.getFailure(mediaId)).toBeUndefined();
    } finally { resume.resolve(); await acquiring; policy.mockRestore(); }
  });

  it("rechecks acquisition after staging and removes the owned empty staging directory on denial", async () => {
    const mediaId = (await repo.upsertMedia({ providerMediaId: "stage", title: "Stage", url: "u", contentKind: "video" })).id;
    const ext = new FakeExtractor();
    const download = vi.spyOn(ext, "download");
    let grants = 0;
    const result = await svc(ext, async () => ++grants === 1 ? mintTestCapability("ACQUISITION") : null).acquire(mediaId, CREATOR_REPRESENTATIONS.archive!);
    expect(result.status).toBe("skipped");
    expect(download).not.toHaveBeenCalled();
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("fails closed without an acquisition authorizer even when import writes are authorized", async () => {
    const mediaId = (await repo.upsertMedia({ providerMediaId: "unguarded", title: "Unguarded", url: "u", contentKind: "video" })).id;
    const ext = new FakeExtractor();
    const download = vi.spyOn(ext, "download");
    const pipeline = new CreatorAcquisition(ctx.handle.db, ext, { completionAuthority: testDomainImportAuthority(), authorizeWrite: testWriteAuthorizer(), importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false }, libraryRoot: path.join(tmp, "library"), stagingRoot: tmp });
    expect((await pipeline.acquire(mediaId, CREATOR_REPRESENTATIONS.archive!)).status).toBe("skipped");
    expect(download).not.toHaveBeenCalled();
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("acquires a video: extractor→staging→Media Truth→journaled import→link + immutable snapshot", async () => {
    const creatorId = await repo.findOrCreateCreator({ providerChannelId: "UCabc", name: "Example Creator" });
    const mediaId = (await repo.upsertMedia({ providerMediaId: "vid1", creatorIdentityId: creatorId, title: "My Homelab Tour", url: "https://youtube.com/watch?v=vid1", contentKind: "video", publishedAt: "2024-03-03T00:00:00Z" })).id;

    const res = await svc(new FakeExtractor()).acquire(mediaId, CREATOR_REPRESENTATIONS.archive!, { assets: { infoJson: true }, policyVersion: "v1" });
    expect(res.status).toBe("imported");
    expect(res.file).toMatch(/Example Creator[\\/]2024-03-03 - My Homelab Tour \[vid1\]\.mp4$/);
    expect(existsSync(res.file!)).toBe(true);
    expect((await repo.getMedia(mediaId))!.file_asset_id).toBeTruthy();
    // immutable snapshot recorded with extractor version + effective policy
    const snaps = await repo.listSnapshots(mediaId);
    expect(snaps[0]!.extractor_version).toBe("2026.03.01");
    expect(JSON.parse(snaps[0]!.effective_policy!)).toHaveProperty("action");
  });

  it("recovers original media and every sidecar with exactly one atomic immutable snapshot after a finalization crash", async () => {
    const mediaId = (await repo.upsertMedia({ providerMediaId: "recover", title: "Recover Me", url: "https://youtube.com/watch?v=recover", contentKind: "video" })).id;
    const ext = new FakeExtractor(), download = vi.spyOn(ext, "download");
    const original = CreatorRepository.prototype.recordSnapshot;
    const fail = vi.spyOn(CreatorRepository.prototype, "recordSnapshot").mockImplementationOnce(async function (this: CreatorRepository, input) {
      await original.call(this, input); throw new Error("crash after snapshot insert");
    });
    try {
      await expect(svc(ext).acquire(mediaId, CREATOR_REPRESENTATIONS.archive!, { assets: { infoJson: true, nfo: true } }))
        .rejects.toThrow("canonical metadata finalization failed");
      const context = await ctx.handle.db.selectFrom("domain_import_completions").select(["plan_id", "status"]).executeTakeFirstOrThrow();
      expect((await repo.getMedia(mediaId))!.file_asset_id).toBeNull();
      expect(await repo.listSnapshots(mediaId)).toEqual([]);
      expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
      const result = await svc(ext).acquire(mediaId, CREATOR_REPRESENTATIONS.archive!, { assets: { infoJson: true, nfo: true } });
      expect(result.status).toBe("imported");
      expect(download).toHaveBeenCalledTimes(1);
      expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: context.plan_id }]);
      const snapshots = await repo.listSnapshots(mediaId);
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]!.id).toBe(result.snapshotId);
      expect(JSON.parse(snapshots[0]!.assets)).toHaveLength(2);
      const assetPaths = (await ctx.handle.db.selectFrom("file_assets").select("path").execute()).map(asset => asset.path);
      expect(assetPaths).toHaveLength(3);
      expect(assetPaths.every(file => file === path.resolve(file))).toBe(true);
      const stem = path.basename(result.file!, path.extname(result.file!)), parent = path.dirname(result.file!);
      expect(JSON.parse(snapshots[0]!.assets)).toEqual([
        { kind: "info-json", path: path.join(parent, `${stem}.info.json`) },
        { kind: "nfo", path: path.join(parent, `${stem}.nfo`) },
      ]);
      expect(await ctx.handle.db.selectFrom("ownership_claims").select("id").where("active", "=", 1).where("owner_kind", "=", "library").execute()).toHaveLength(3);
    } finally { fail.mockRestore(); }
  });

  it("classifies a deleted video as PERMANENT and never re-attempts it", async () => {
    const mediaId = (await repo.upsertMedia({ providerMediaId: "gone", title: "Gone", url: "u", contentKind: "video" })).id;
    const ext = new FakeExtractor();
    ext.fail = new ExtractorError("deleted", "removed by the uploader");
    const first = await svc(ext).acquire(mediaId, CREATOR_REPRESENTATIONS.compat!);
    expect(first.status).toBe("failed");
    expect(first.failureKind).toBe("deleted");
    expect((await repo.getFailure(mediaId))?.permanent).toBe(1);
    // second attempt is SKIPPED — no hammering a permanently gone item
    const second = await svc(ext).acquire(mediaId, CREATOR_REPRESENTATIONS.compat!);
    expect(second.status).toBe("skipped");
  });

  it("SECURITY: a hostile title cannot traverse paths — the placed file stays inside the library", async () => {
    const creatorId = await repo.findOrCreateCreator({ providerChannelId: "UCsec", name: "../../etc" });
    const mediaId = (await repo.upsertMedia({ providerMediaId: "vidH", creatorIdentityId: creatorId, title: "../../../../etc/passwd ; rm -rf /", url: "u", contentKind: "video", publishedAt: "2024-01-01T00:00:00Z" })).id;
    const res = await svc(new FakeExtractor()).acquire(mediaId, CREATOR_REPRESENTATIONS.compat!);
    expect(res.status).toBe("imported");
    const libRoot = path.resolve(path.join(tmp, "library"));
    expect(path.resolve(res.file!).startsWith(libRoot)).toBe(true); // sanitized, no traversal
    expect(res.file).not.toContain(".."); // no parent-dir escape
  });
});

function srcRow(id: string, label: string, kind: string, policy: string, now: string) {
  return { id, kind, provider: "creator-extractor", locator: "u", label, identity_ref: null, mode: "auto_future" as const, filter: "{}", policy, cursor: null, backfill_state: null, paused: 0, poll_interval_seconds: 3600, next_check_at: now, last_check_at: null, last_success_at: null, last_change_at: null, last_error: null, check_generation: 0, backfill_generation: 0, created_at: now, updated_at: now };
}

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { RegisteredRoot } from "@mediarr/workbench";
import { PodcastGapReconciliationService } from "./podcastGapReconciliation.js";

for (const dialect of await testDialects()) {
  describe(`Podcast gap reconciliation [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let root: string;
    let registered: RegisteredRoot[];
    let service: PodcastGapReconciliationService;

    beforeEach(async () => {
      ctx = await dialect.create();
      root = mkdtempSync(path.join(tmpdir(), "mediarr-podcast-gap-"));
      registered = [
        { id: "library:podcast", kind: "library", domain: "podcast", path: root, writable: true },
      ];
      service = new PodcastGapReconciliationService(ctx.handle.db, dialect.name, registered);
    });

    afterEach(async () => {
      await ctx.cleanup();
      rmSync(root, { recursive: true, force: true });
    });

    async function seedGap(
      options: { missingSince?: string | null; wanted?: number; monitored?: number } = {}
    ) {
      const now = nowIso();
      const showId = randomUUID();
      const episodeId = randomUUID();
      const assetId = randomUUID();
      const episodePath = path.join(root, "episodes", "missing.mp3");
      mkdirSync(path.dirname(episodePath), { recursive: true });
      await ctx.handle.db
        .insertInto("media_identities")
        .values([
          { id: showId, kind: "podcast-show", created_at: now, updated_at: now } as never,
          { id: episodeId, kind: "podcast-episode", created_at: now, updated_at: now } as never,
        ])
        .execute();
      await ctx.handle.db
        .insertInto("podcast_shows")
        .values({
          identity_id: showId,
          title: "Safety Cast",
          feed_url: "https://example.invalid/safety.xml",
          author: null,
          description: null,
          image_url: null,
          language: null,
          monitored: 1,
          root_folder: null,
          retention_keep_recent: null,
          created_at: now,
          updated_at: now,
        } as never)
        .execute();
      await ctx.handle.db
        .insertInto("file_assets")
        .values({
          id: assetId,
          path: episodePath,
          size_bytes: 6,
          mtime: null,
          media_info: null,
          discovered_at: now,
          verified_at: null,
          missing_since: options.missingSince === undefined ? now : options.missingSince,
          created_at: now,
          updated_at: now,
          device_id: String(statSync(path.dirname(episodePath)).dev),
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      await ctx.handle.db
        .insertInto("podcast_episodes")
        .values({
          identity_id: episodeId,
          show_identity_id: showId,
          guid: `gap-${episodeId}`,
          title: "Missing attachment",
          enclosure_url: "https://example.invalid/missing.mp3",
          enclosure_type: "audio/mpeg",
          published_at: now,
          duration_seconds: 10,
          season: null,
          episode: null,
          description: null,
          monitored: options.monitored ?? 1,
          wanted: options.wanted ?? 0,
          file_asset_id: assetId,
          created_at: now,
          updated_at: now,
          image_url: null,
          episode_type: null,
          link: null,
          enclosure_length: null,
          chapters_url: null,
          transcript_url: null,
          last_attempt_at: null,
          last_error: null,
          extras: null,
        })
        .execute();
      return { episodeId, assetId, episodePath, targetRef: `podcast-episode:${episodeId}` };
    }

    it("reviews proven absence and returns only Wanted state while preserving historical evidence", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      expect(preview).toMatchObject({
        domain: "podcast",
        kind: "stale_asset",
        targetRef: gap.targetRef,
        beforeStatus: "attached",
        afterStatus: "wanted",
        fileAssetId: gap.assetId,
        mappingCount: 1,
        mediaBytesMutated: false,
      });
      const result = await service.apply({
        targetRef: gap.targetRef,
        evidenceToken: preview.evidenceToken,
      });
      expect(result).toMatchObject({
        status: "reconciled",
        afterStatus: "wanted",
        mappingsPreserved: 1,
      });
      const episode = await ctx.handle.db
        .selectFrom("podcast_episodes")
        .select(["wanted", "file_asset_id"])
        .where("identity_id", "=", gap.episodeId)
        .executeTakeFirstOrThrow();
      const asset = await ctx.handle.db
        .selectFrom("file_assets")
        .select(["missing_since"])
        .where("id", "=", gap.assetId)
        .executeTakeFirstOrThrow();
      expect(episode).toMatchObject({ wanted: 1, file_asset_id: gap.assetId });
      expect(asset.missing_since).not.toBeNull();
      expect(existsSync(gap.episodePath)).toBe(false);
      const event = await ctx.handle.db
        .selectFrom("events")
        .select(["payload"])
        .where("resource_ref", "=", gap.targetRef)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(event.payload)).toMatchObject({
        domain: "podcast",
        mediaBytesMutated: false,
      });
    });

    it("rejects stale review if the recorded file reappears", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      writeFileSync(gap.episodePath, "restored");
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
      const episode = await ctx.handle.db
        .selectFrom("podcast_episodes")
        .select("wanted")
        .where("identity_id", "=", gap.episodeId)
        .executeTakeFirstOrThrow();
      expect(episode.wanted).toBe(0);
    });

    it("rejects unavailable roots and a changed source device", async () => {
      const gap = await seedGap();
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ device_id: "unavailable-device" })
        .where("id", "=", gap.assetId)
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_STALE",
      });
      const unavailable = new PodcastGapReconciliationService(ctx.handle.db, dialect.name, [
        { ...registered[0]!, path: path.join(root, "unmounted") },
      ]);
      await expect(unavailable.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
    });

    it("rejects current ownership before presenting a reviewable reconciliation", async () => {
      const gap = await seedGap();
      const now = nowIso();
      const physicalFileId = randomUUID();
      await ctx.handle.db
        .insertInto("physical_files")
        .values({
          id: physicalFileId,
          device_id: "missing-device",
          inode: "missing-inode",
          size_bytes: 6,
          link_count: 1,
          sample_hash: null,
          first_seen_at: now,
          last_seen_at: now,
        })
        .execute();
      await ctx.handle.db
        .insertInto("ownership_claims")
        .values({
          id: randomUUID(),
          physical_file_id: physicalFileId,
          owner_kind: "library",
          owner_ref: gap.assetId,
          path: gap.episodePath,
          active: 1,
          created_at: now,
          removed_at: null,
        })
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
    });

    it("invalidates review when historical ownership evidence changes", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      const now = nowIso();
      const physicalFileId = randomUUID();
      await ctx.handle.db
        .insertInto("physical_files")
        .values({
          id: physicalFileId,
          device_id: "historical-device",
          inode: "historical-inode",
          size_bytes: 6,
          link_count: 1,
          sample_hash: null,
          first_seen_at: now,
          last_seen_at: now,
        })
        .execute();
      await ctx.handle.db
        .insertInto("ownership_claims")
        .values({
          id: randomUUID(),
          physical_file_id: physicalFileId,
          owner_kind: "library",
          owner_ref: gap.assetId,
          path: gap.episodePath,
          active: 0,
          created_at: now,
          removed_at: now,
        })
        .execute();
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
    });

    it("rejects Wanted, unmonitored and stale tokens", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      await ctx.handle.db
        .updateTable("podcast_episodes")
        .set({ updated_at: "later" })
        .where("identity_id", "=", gap.episodeId)
        .execute();
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
      await ctx.handle.db
        .updateTable("podcast_episodes")
        .set({ wanted: 1 })
        .where("identity_id", "=", gap.episodeId)
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INELIGIBLE",
      });
      await ctx.handle.db
        .updateTable("podcast_episodes")
        .set({ wanted: 0, monitored: 0 })
        .where("identity_id", "=", gap.episodeId)
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INELIGIBLE",
      });
    });
  });
}

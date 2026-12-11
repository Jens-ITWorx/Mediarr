import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { RegisteredRoot } from "@mediarr/workbench";
import { ComicGapReconciliationService } from "./comicGapReconciliation.js";

for (const dialect of await testDialects()) {
  describe(`Comic gap reconciliation [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let root: string;
    let registered: RegisteredRoot[];
    let service: ComicGapReconciliationService;

    beforeEach(async () => {
      ctx = await dialect.create();
      root = mkdtempSync(path.join(tmpdir(), "mediarr-comic-gap-"));
      registered = [
        { id: "library:comic", kind: "library", domain: "comic", path: root, writable: true },
      ];
      service = new ComicGapReconciliationService(ctx.handle.db, dialect.name, registered);
    });

    afterEach(async () => {
      await ctx.cleanup();
      rmSync(root, { recursive: true, force: true });
    });

    async function seedGap(
      options: { missingSince?: string | null; wanted?: number; monitored?: number } = {}
    ) {
      const now = nowIso();
      const seriesId = randomUUID();
      const issueId = randomUUID();
      const assetId = randomUUID();
      const issuePath = path.join(root, "issues", "missing.cbz");
      mkdirSync(path.dirname(issuePath), { recursive: true });
      await ctx.handle.db
        .insertInto("media_identities")
        .values([
          { id: seriesId, kind: "comic-series", created_at: now, updated_at: now } as never,
          { id: issueId, kind: "comic-issue", created_at: now, updated_at: now } as never,
        ])
        .execute();
      await ctx.handle.db
        .insertInto("comic_series")
        .values({
          identity_id: seriesId,
          title: "Safety Comics",
          sort_title: "Safety Comics",
          publisher: null,
          start_year: null,
          description: null,
          cover_url: null,
          status: "ongoing",
          monitored: 1,
          monitor_new_issues: 1,
          root_folder: null,
          total_issues: null,
          created_at: now,
          updated_at: now,
        } as never)
        .execute();
      await ctx.handle.db
        .insertInto("file_assets")
        .values({
          id: assetId,
          path: issuePath,
          size_bytes: 6,
          mtime: null,
          media_info: null,
          discovered_at: now,
          verified_at: null,
          missing_since: options.missingSince === undefined ? now : options.missingSince,
          created_at: now,
          updated_at: now,
          device_id: String(statSync(path.dirname(issuePath)).dev),
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      await ctx.handle.db
        .insertInto("comic_issues")
        .values({
          identity_id: issueId,
          series_identity_id: seriesId,
          issue_identifier: "1",
          issue_sort_key: "00001",
          issue_number: 1,
          issue_kind: "numbered",
          edition_type: "single",
          title: "Missing attachment",
          cover_date: null,
          store_date: null,
          description: null,
          cover_url: null,
          monitored: options.monitored ?? 1,
          wanted: options.wanted ?? 0,
          file_asset_id: assetId,
          created_at: now,
          updated_at: now,
        })
        .execute();
      return { issueId, assetId, issuePath, targetRef: `comic-issue:${issueId}` };
    }

    it("reviews proven absence and returns only Wanted state while preserving historical evidence", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      expect(preview).toMatchObject({
        domain: "comic",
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
      const issue = await ctx.handle.db
        .selectFrom("comic_issues")
        .select(["wanted", "file_asset_id"])
        .where("identity_id", "=", gap.issueId)
        .executeTakeFirstOrThrow();
      const asset = await ctx.handle.db
        .selectFrom("file_assets")
        .select(["missing_since"])
        .where("id", "=", gap.assetId)
        .executeTakeFirstOrThrow();
      expect(issue).toMatchObject({ wanted: 1, file_asset_id: gap.assetId });
      expect(asset.missing_since).not.toBeNull();
      expect(existsSync(gap.issuePath)).toBe(false);
      const event = await ctx.handle.db
        .selectFrom("events")
        .select(["payload"])
        .where("resource_ref", "=", gap.targetRef)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(event.payload)).toMatchObject({
        domain: "comic",
        mediaBytesMutated: false,
      });
    });

    it("rejects stale review if the recorded file reappears", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      writeFileSync(gap.issuePath, "restored");
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
      const issue = await ctx.handle.db
        .selectFrom("comic_issues")
        .select("wanted")
        .where("identity_id", "=", gap.issueId)
        .executeTakeFirstOrThrow();
      expect(issue.wanted).toBe(0);
    });

    it("binds the exact reviewed asset path even when metadata timestamps do not change", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ path: path.join(root, "issues", "different-missing.cbz") })
        .where("id", "=", gap.assetId)
        .execute();
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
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
      const unavailable = new ComicGapReconciliationService(ctx.handle.db, dialect.name, [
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
          path: gap.issuePath,
          active: 1,
          created_at: now,
          removed_at: null,
        })
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
    });

    it("refuses a FileAsset shared by another Comic issue", async () => {
      const gap = await seedGap();
      const now = nowIso();
      const otherId = randomUUID();
      const seriesId = (
        await ctx.handle.db
          .selectFrom("comic_issues")
          .select("series_identity_id")
          .where("identity_id", "=", gap.issueId)
          .executeTakeFirstOrThrow()
      ).series_identity_id;
      await ctx.handle.db
        .insertInto("media_identities")
        .values({ id: otherId, kind: "comic-issue", created_at: now, updated_at: now } as never)
        .execute();
      await ctx.handle.db
        .insertInto("comic_issues")
        .values({
          identity_id: otherId,
          series_identity_id: seriesId,
          issue_identifier: "2",
          issue_sort_key: "00002",
          issue_number: 2,
          issue_kind: "numbered",
          edition_type: "single",
          title: null,
          cover_date: null,
          store_date: null,
          description: null,
          cover_url: null,
          monitored: 1,
          wanted: 0,
          file_asset_id: gap.assetId,
          created_at: now,
          updated_at: now,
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
          path: gap.issuePath,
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
        .updateTable("comic_issues")
        .set({ updated_at: "later" })
        .where("identity_id", "=", gap.issueId)
        .execute();
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
      await ctx.handle.db
        .updateTable("comic_issues")
        .set({ wanted: 1 })
        .where("identity_id", "=", gap.issueId)
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INELIGIBLE",
      });
      await ctx.handle.db
        .updateTable("comic_issues")
        .set({ wanted: 0, monitored: 0 })
        .where("identity_id", "=", gap.issueId)
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INELIGIBLE",
      });
    });
  });
}

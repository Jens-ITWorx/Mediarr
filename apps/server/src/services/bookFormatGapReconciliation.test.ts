import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { RegisteredRoot } from "@mediarr/workbench";
import { BookFormatGapReconciliationService } from "./bookFormatGapReconciliation.js";

for (const dialect of await testDialects()) {
  describe(`Book-format gap reconciliation [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let root: string;
    let roots: RegisteredRoot[];
    let service: BookFormatGapReconciliationService;

    beforeEach(async () => {
      ctx = await dialect.create();
      root = mkdtempSync(path.join(tmpdir(), "mediarr-book-gap-"));
      roots = [{ id: "library:book", kind: "library", domain: "book", path: root, writable: true }];
      service = new BookFormatGapReconciliationService(ctx.handle.db, dialect.name, roots);
    });

    afterEach(async () => {
      await ctx.cleanup();
      rmSync(root, { recursive: true, force: true });
    });

    async function seedGap(
      options: { editionPinned?: boolean; missingSince?: string | null } = {}
    ) {
      const now = nowIso();
      const authorId = randomUUID();
      const workId = randomUUID();
      const editionId = randomUUID();
      const targetId = randomUUID();
      const assetId = randomUUID();
      const assetPath = path.join(root, "Author", "Book", "missing.epub");
      mkdirSync(path.dirname(assetPath), { recursive: true });
      await ctx.handle.db
        .insertInto("media_identities")
        .values([
          { id: authorId, kind: "book-author", created_at: now, updated_at: now } as never,
          { id: workId, kind: "book-work", created_at: now, updated_at: now } as never,
        ])
        .execute();
      await ctx.handle.db
        .insertInto("authors")
        .values({
          identity_id: authorId,
          name: "Safety Author",
          sort_name: "Safety Author",
          monitored: 1,
          added_at: now,
        })
        .execute();
      await ctx.handle.db
        .insertInto("works")
        .values({
          identity_id: workId,
          author_identity_id: authorId,
          title: "Safety Book",
          series_name: null,
          series_position: null,
          first_published_year: 2026,
          monitored: 1,
        })
        .execute();
      await ctx.handle.db
        .insertInto("book_editions")
        .values({
          id: editionId,
          work_identity_id: workId,
          isbn: null,
          language: null,
          edition_name: null,
          kind: "ebook",
          narrator: null,
          monitored: 1,
        })
        .execute();
      await ctx.handle.db
        .insertInto("file_assets")
        .values({
          id: assetId,
          path: assetPath,
          size_bytes: 8,
          mtime: null,
          media_info: null,
          discovered_at: now,
          verified_at: null,
          missing_since: options.missingSince === undefined ? now : options.missingSince,
          created_at: now,
          updated_at: now,
          device_id: String(statSync(path.dirname(assetPath)).dev),
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      await ctx.handle.db
        .insertInto("edition_format_assets")
        .values({
          edition_id: editionId,
          file_asset_id: assetId,
          format: "epub",
          part_number: null,
        })
        .execute();
      await ctx.handle.db
        .insertInto("book_format_targets")
        .values({
          id: targetId,
          work_identity_id: workId,
          edition_id: options.editionPinned ? editionId : null,
          format: "epub",
          requirement: "required",
          monitored: 1,
          state: "fulfilled",
          fulfilled_asset_id: assetId,
          last_evaluated_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute();
      return {
        workId,
        editionId,
        targetId,
        assetId,
        assetPath,
        targetRef: `book-format-target:${targetId}`,
      };
    }

    it.each([false, true])(
      "returns a proven missing %s edition target to Wanted without changing canonical evidence",
      async (editionPinned) => {
        const gap = await seedGap({ editionPinned });
        const preview = await service.preview(gap.targetRef);
        expect(preview).toMatchObject({
          domain: "book",
          kind: "stale_asset",
          beforeStatus: "fulfilled",
          afterStatus: "wanted",
          fileAssetId: gap.assetId,
          mappingCount: 1,
          mediaBytesMutated: false,
        });
        const result = await service.apply({
          targetRef: gap.targetRef,
          evidenceToken: preview.evidenceToken,
        });
        expect(result).toMatchObject({ status: "reconciled", mappingsPreserved: 1 });
        const target = await ctx.handle.db
          .selectFrom("book_format_targets")
          .select(["state", "fulfilled_asset_id"])
          .where("id", "=", gap.targetId)
          .executeTakeFirstOrThrow();
        expect(target).toMatchObject({ state: "wanted", fulfilled_asset_id: null });
        expect(
          await ctx.handle.db
            .selectFrom("edition_format_assets")
            .select("file_asset_id")
            .where("edition_id", "=", gap.editionId)
            .executeTakeFirstOrThrow()
        ).toMatchObject({ file_asset_id: gap.assetId });
        expect(existsSync(gap.assetPath)).toBe(false);
        const event = await ctx.handle.db
          .selectFrom("events")
          .select("payload")
          .where("resource_ref", "=", `book:${gap.workId}`)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(event.payload)).toMatchObject({
          domain: "book",
          mediaBytesMutated: false,
        });
        expect(event.payload).not.toContain(root);
      }
    );

    it("rejects a returned file and unavailable or changed registered-root evidence", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      writeFileSync(gap.assetPath, "restored");
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
      rmSync(gap.assetPath);
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ device_id: "changed" })
        .where("id", "=", gap.assetId)
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_STALE",
      });
      const unavailable = new BookFormatGapReconciliationService(ctx.handle.db, dialect.name, [
        { ...roots[0]!, path: path.join(root, "unmounted") },
      ]);
      await expect(unavailable.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
    });

    it("rejects an alternative live mapping for the same format", async () => {
      const gap = await seedGap();
      const now = nowIso();
      const liveId = randomUUID();
      const livePath = path.join(root, "Author", "Book", "current.epub");
      writeFileSync(livePath, "current");
      await ctx.handle.db
        .insertInto("file_assets")
        .values({
          id: liveId,
          path: livePath,
          size_bytes: 7,
          mtime: null,
          media_info: null,
          discovered_at: now,
          verified_at: null,
          missing_since: null,
          created_at: now,
          updated_at: now,
          device_id: String(statSync(livePath).dev),
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      await ctx.handle.db
        .insertInto("edition_format_assets")
        .values({
          edition_id: gap.editionId,
          file_asset_id: liveId,
          format: "epub",
          part_number: null,
        })
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INELIGIBLE",
      });
    });

    it("keeps unproven or unlinked cache contradictions for operator review", async () => {
      const unproven = await seedGap({ missingSince: null });
      await expect(service.preview(unproven.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INELIGIBLE",
      });
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ missing_since: nowIso() })
        .where("id", "=", unproven.assetId)
        .execute();
      await ctx.handle.db
        .deleteFrom("edition_format_assets")
        .where("edition_id", "=", unproven.editionId)
        .where("file_asset_id", "=", unproven.assetId)
        .execute();
      await expect(service.preview(unproven.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
      const target = await ctx.handle.db
        .selectFrom("book_format_targets")
        .select(["state", "fulfilled_asset_id"])
        .where("id", "=", unproven.targetId)
        .executeTakeFirstOrThrow();
      expect(target).toMatchObject({ state: "fulfilled", fulfilled_asset_id: unproven.assetId });
    });

    it("invalidates a reviewed token when the target or historical ownership changes", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      await ctx.handle.db
        .updateTable("book_format_targets")
        .set({ updated_at: "later" })
        .where("id", "=", gap.targetId)
        .execute();
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
      const refreshed = await service.preview(gap.targetRef);
      const now = nowIso();
      const physicalId = randomUUID();
      await ctx.handle.db
        .insertInto("physical_files")
        .values({
          id: physicalId,
          device_id: "historical-device",
          inode: "historical-inode",
          size_bytes: 8,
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
          physical_file_id: physicalId,
          owner_kind: "library",
          owner_ref: gap.assetId,
          path: gap.assetPath,
          active: 0,
          created_at: now,
          removed_at: now,
        })
        .execute();
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: refreshed.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
      await ctx.handle.db
        .updateTable("ownership_claims")
        .set({ active: 1, removed_at: null })
        .where("owner_ref", "=", gap.assetId)
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
    });
  });
}

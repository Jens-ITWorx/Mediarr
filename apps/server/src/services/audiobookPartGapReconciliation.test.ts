import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, IdentityRepository } from "@mediarr/domain";
import type { RegisteredRoot } from "@mediarr/workbench";
import { AudiobookPartGapReconciliationService } from "./audiobookPartGapReconciliation.js";
import { listWanted } from "./wanted.js";

for (const dialect of await testDialects()) {
  describe(`Audiobook part gap reconciliation [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let root: string;
    let registered: RegisteredRoot[];
    let service: AudiobookPartGapReconciliationService;

    beforeEach(async () => {
      ctx = await dialect.create();
      root = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-gap-"));
      registered = [
        {
          id: "library:audiobook",
          kind: "library",
          domain: "audiobook",
          path: root,
          writable: true,
        },
      ];
      service = new AudiobookPartGapReconciliationService(ctx.handle.db, dialect.name, registered);
    });

    afterEach(async () => {
      await ctx.cleanup();
      rmSync(root, { recursive: true, force: true });
    });

    async function seedGap(options: { missingSince?: string | null; monitored?: number } = {}) {
      const db = ctx.handle.db;
      const now = nowIso();
      const books = new BookRepository(db);
      const authorId = await books.createAuthor({ name: "Fixture Author" });
      const workId = await books.addWork(authorId, { title: "Fixture Audiobook" });
      const editionId = await new IdentityRepository(db).create("audiobook-edition");
      const representationId = randomUUID();
      const partId = randomUUID();
      const assetId = randomUUID();
      const assetPath = path.join(root, "Fixture Audiobook", "missing-part.mp3");
      mkdirSync(path.dirname(assetPath), { recursive: true });
      await db
        .insertInto("audiobook_editions")
        .values({
          identity_id: editionId,
          work_identity_id: workId,
          subtitle: null,
          language: null,
          abridged: null,
          publisher: null,
          publication_date: null,
          isbn: null,
          total_duration_seconds: null,
          expected_part_count: 1,
          quality_profile_id: null,
          monitored: options.monitored ?? 1,
          manual_locks: "[]",
          created_at: now,
          updated_at: now,
        })
        .execute();
      await db
        .insertInto("audiobook_representations")
        .values({
          id: representationId,
          edition_identity_id: editionId,
          kind: "multi-file",
          container: "mp3",
          quality: null,
          source: "acquired",
          total_duration_seconds: null,
          part_count: 1,
          is_default: 1,
          status: "filled",
          provenance: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await db
        .insertInto("file_assets")
        .values({
          id: assetId,
          path: assetPath,
          size_bytes: 6,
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
      await db
        .insertInto("audiobook_parts")
        .values({
          id: partId,
          representation_id: representationId,
          disc_number: 1,
          part_number: 1,
          file_asset_id: assetId,
          title: "Part one",
          duration_seconds: 60,
          status: "present",
        })
        .execute();
      return {
        authorId,
        workId,
        editionId,
        representationId,
        partId,
        assetId,
        assetPath,
        targetRef: `audiobook-part:${partId}`,
      };
    }

    it("returns only one proven-missing part and its representation to incomplete", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      expect(preview).toMatchObject({
        domain: "audiobook",
        kind: "stale_asset",
        targetRef: gap.targetRef,
        beforeStatus: "present",
        afterStatus: "missing",
        representationBeforeStatus: "filled",
        representationAfterStatus: "incomplete",
        fileAssetId: gap.assetId,
        mediaBytesMutated: false,
      });
      const result = await service.apply({
        targetRef: gap.targetRef,
        evidenceToken: preview.evidenceToken,
      });
      expect(result).toMatchObject({ status: "reconciled", mappingsPreserved: 1 });
      const part = await ctx.handle.db
        .selectFrom("audiobook_parts")
        .select(["status", "file_asset_id"])
        .where("id", "=", gap.partId)
        .executeTakeFirstOrThrow();
      const representation = await ctx.handle.db
        .selectFrom("audiobook_representations")
        .select("status")
        .where("id", "=", gap.representationId)
        .executeTakeFirstOrThrow();
      const asset = await ctx.handle.db
        .selectFrom("file_assets")
        .select("missing_since")
        .where("id", "=", gap.assetId)
        .executeTakeFirstOrThrow();
      expect(part).toMatchObject({ status: "missing", file_asset_id: gap.assetId });
      expect(representation.status).toBe("incomplete");
      expect(asset.missing_since).not.toBeNull();
      expect(existsSync(gap.assetPath)).toBe(false);
      const event = await ctx.handle.db
        .selectFrom("events")
        .select("payload")
        .where("resource_ref", "=", `audiobook-edition:${gap.editionId}`)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(event.payload)).toMatchObject({
        domain: "audiobook",
        targetRef: gap.targetRef,
        mediaBytesMutated: false,
      });
      expect(event.payload).not.toContain(root);
    });

    it("rejects reappearing source bytes and changed representation evidence", async () => {
      const gap = await seedGap();
      const preview = await service.preview(gap.targetRef);
      writeFileSync(gap.assetPath, "restored");
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
      rmSync(gap.assetPath);
      await ctx.handle.db
        .updateTable("audiobook_representations")
        .set({ updated_at: "changed" })
        .where("id", "=", gap.representationId)
        .execute();
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
      const part = await ctx.handle.db
        .selectFrom("audiobook_parts")
        .select("status")
        .where("id", "=", gap.partId)
        .executeTakeFirstOrThrow();
      expect(part.status).toBe("present");
    });

    it("leaves an alternate complete representation usable", async () => {
      const gap = await seedGap();
      const db = ctx.handle.db;
      const now = nowIso();
      const alternateId = randomUUID();
      const alternatePartId = randomUUID();
      const liveAssetId = randomUUID();
      const livePath = path.join(root, "Fixture Audiobook", "alternate.mp3");
      writeFileSync(livePath, "alternate fixture bytes");
      await db
        .insertInto("file_assets")
        .values({
          id: liveAssetId,
          path: livePath,
          size_bytes: 23,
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
      await db
        .insertInto("audiobook_representations")
        .values({
          id: alternateId,
          edition_identity_id: gap.editionId,
          kind: "single-file",
          container: "mp3",
          quality: null,
          source: "acquired",
          total_duration_seconds: null,
          part_count: 1,
          is_default: 0,
          status: "filled",
          provenance: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await db
        .insertInto("audiobook_parts")
        .values({
          id: alternatePartId,
          representation_id: alternateId,
          disc_number: 1,
          part_number: 1,
          file_asset_id: liveAssetId,
          title: "Complete alternate",
          duration_seconds: 60,
          status: "present",
        })
        .execute();
      const preview = await service.preview(gap.targetRef);
      await service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken });
      const alternate = await db
        .selectFrom("audiobook_representations")
        .select("status")
        .where("id", "=", alternateId)
        .executeTakeFirstOrThrow();
      const alternatePart = await db
        .selectFrom("audiobook_parts")
        .select(["status", "file_asset_id"])
        .where("id", "=", alternatePartId)
        .executeTakeFirstOrThrow();
      expect(alternate.status).toBe("filled");
      expect(alternatePart).toMatchObject({ status: "present", file_asset_id: liveAssetId });
      expect((await listWanted(db, { state: "missing", domain: "audiobook" })).items).toEqual([]);
      expect(existsSync(livePath)).toBe(true);
    });

    it("rejects unmonitored, non-missing, shared and uncontained parts", async () => {
      const gap = await seedGap({ monitored: 0 });
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INELIGIBLE",
      });
      await ctx.handle.db
        .updateTable("audiobook_editions")
        .set({ monitored: 1 })
        .where("identity_id", "=", gap.editionId)
        .execute();
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ missing_since: null })
        .where("id", "=", gap.assetId)
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INELIGIBLE",
      });
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ missing_since: nowIso() })
        .where("id", "=", gap.assetId)
        .execute();
      const outside = new AudiobookPartGapReconciliationService(ctx.handle.db, dialect.name, [
        { ...registered[0]!, path: path.join(root, "unmounted") },
      ]);
      await expect(outside.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
      await ctx.handle.db
        .insertInto("audiobook_parts")
        .values({
          id: randomUUID(),
          representation_id: gap.representationId,
          disc_number: 1,
          part_number: 2,
          file_asset_id: gap.assetId,
          title: null,
          duration_seconds: null,
          status: "present",
        })
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
    });

    it("rejects current ownership and invalidates review on historical claim changes", async () => {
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
      const claimId = randomUUID();
      await ctx.handle.db
        .insertInto("ownership_claims")
        .values({
          id: claimId,
          physical_file_id: physicalFileId,
          owner_kind: "library",
          owner_ref: gap.assetId,
          path: gap.assetPath,
          active: 1,
          created_at: now,
          removed_at: null,
        })
        .execute();
      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
      await ctx.handle.db
        .updateTable("ownership_claims")
        .set({ active: 0, removed_at: now })
        .where("id", "=", claimId)
        .execute();
      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });
    });
  });
}

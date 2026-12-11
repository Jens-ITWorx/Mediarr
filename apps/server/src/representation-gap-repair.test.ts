import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  RepresentationGapRepairError,
  RepresentationGapRepairService,
} from "./services/representationGapRepair.js";

interface SeededGap {
  targetRef: string;
  representationId: string;
  fileAssetId: string | null;
  mediaPath: string | null;
}

for (const dialect of await testDialects()) {
  describe(`representation-gap reconciliation [${dialect.name}]`, () => {
    let dbCtx: TestDbContext;
    let tmp: string;

    beforeEach(async () => {
      dbCtx = await dialect.create();
      tmp = mkdtempSync(path.join(tmpdir(), "mediarr-representation-gap-"));
    });

    afterEach(async () => {
      await dbCtx.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    });

    async function seedMovie(options?: {
      monitored?: boolean;
      status?: "wanted" | "filled" | "upgradable" | "unmet";
      mapping?: "none" | "stale" | "live";
    }): Promise<SeededGap> {
      const now = nowIso();
      const movieId = randomUUID();
      const editionId = randomUUID();
      const representationId = randomUUID();
      await dbCtx.handle.db
        .insertInto("media_identities")
        .values({ id: movieId, kind: "movie", created_at: now, updated_at: now } as never)
        .execute();
      await dbCtx.handle.db
        .insertInto("movies")
        .values({
          identity_id: movieId,
          title: "Reviewed gap movie",
          sort_title: "Reviewed gap movie",
          year: 2026,
          status: "released",
          monitored: 1,
          monitor_policy: null,
          representation_profile_id: null,
          added_at: now,
          updated_at: now,
        })
        .execute();
      await dbCtx.handle.db
        .insertInto("movie_editions")
        .values({
          id: editionId,
          movie_identity_id: movieId,
          name: null,
          is_default: 1,
          created_at: now,
        })
        .execute();
      await dbCtx.handle.db
        .insertInto("movie_representations")
        .values({
          id: representationId,
          edition_id: editionId,
          slot_key: "1080p",
          quality_profile_id: null,
          root_folder_id: null,
          monitored: options?.monitored === false ? 0 : 1,
          status: options?.status ?? "filled",
          created_at: now,
          updated_at: now,
        })
        .execute();

      if ((options?.mapping ?? "stale") === "none") {
        return {
          targetRef: `movie-representation:${representationId}`,
          representationId,
          fileAssetId: null,
          mediaPath: null,
        };
      }
      const fileAssetId = randomUUID();
      const mediaPath = path.join(tmp, `${fileAssetId}.mkv`);
      writeFileSync(mediaPath, Buffer.from("immutable movie bytes"));
      await dbCtx.handle.db
        .insertInto("file_assets")
        .values({
          id: fileAssetId,
          path: mediaPath,
          size_bytes: 21,
          mtime: now,
          media_info: null,
          discovered_at: now,
          verified_at: now,
          missing_since: options?.mapping === "live" ? null : now,
          created_at: now,
          updated_at: now,
          device_id: "movie-device",
          inode: fileAssetId,
          link_count: 1,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      await dbCtx.handle.db
        .insertInto("movie_representation_files")
        .values({ representation_id: representationId, file_asset_id: fileAssetId })
        .execute();
      return {
        targetRef: `movie-representation:${representationId}`,
        representationId,
        fileAssetId,
        mediaPath,
      };
    }

    async function seedEpisode(): Promise<SeededGap> {
      const now = nowIso();
      const seriesId = randomUUID();
      const episodeId = randomUUID();
      const representationId = randomUUID();
      await dbCtx.handle.db
        .insertInto("media_identities")
        .values([
          { id: seriesId, kind: "series", created_at: now, updated_at: now },
          { id: episodeId, kind: "episode", created_at: now, updated_at: now },
        ] as never)
        .execute();
      await dbCtx.handle.db
        .insertInto("series")
        .values({
          identity_id: seriesId,
          title: "Reviewed gap series",
          sort_title: "Reviewed gap series",
          year: 2026,
          status: "continuing",
          monitored: 1,
          monitor_policy: null,
          representation_profile_id: null,
          added_at: now,
          updated_at: now,
        })
        .execute();
      await dbCtx.handle.db
        .insertInto("episodes")
        .values({
          identity_id: episodeId,
          series_identity_id: seriesId,
          season_number: 1,
          episode_number: 2,
          absolute_number: null,
          title: "The gap",
          air_date: null,
          monitored: 1,
          updated_at: now,
        })
        .execute();
      await dbCtx.handle.db
        .insertInto("episode_representations")
        .values({
          id: representationId,
          episode_identity_id: episodeId,
          slot_key: "1080p",
          quality_profile_id: null,
          root_folder_id: null,
          monitored: 1,
          status: "upgradable",
          created_at: now,
          updated_at: now,
        })
        .execute();
      return {
        targetRef: `episode-representation:${representationId}`,
        representationId,
        fileAssetId: null,
        mediaPath: null,
      };
    }

    it("reconciles reviewed Movie and Episode contradictions to wanted with an atomic audit and no byte mutation", async () => {
      const movie = await seedMovie();
      const episode = await seedEpisode();
      const before = readFileSync(movie.mediaPath!);
      const service = new RepresentationGapRepairService(dbCtx.handle.db, dialect.name);

      for (const target of [movie, episode]) {
        const preview = await service.preview(target.targetRef);
        expect(preview).toMatchObject({
          status: "ready",
          targetRef: target.targetRef,
          mediaBytesMutated: false,
        });
        const applied = await service.apply({
          targetRef: target.targetRef,
          evidenceToken: preview.evidenceToken,
          actorId: "admin-user",
          correlationId: "request-1",
        });
        expect(applied).toMatchObject({
          status: "reconciled",
          targetRef: target.targetRef,
          beforeStatus: preview.representationStatus,
          afterStatus: "wanted",
          mappingsPreserved: preview.mappingCount,
          mediaBytesMutated: false,
        });
      }

      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representations")
          .select("status")
          .where("id", "=", movie.representationId)
          .executeTakeFirstOrThrow()
      ).toEqual({ status: "wanted" });
      expect(
        await dbCtx.handle.db
          .selectFrom("episode_representations")
          .select("status")
          .where("id", "=", episode.representationId)
          .executeTakeFirstOrThrow()
      ).toEqual({ status: "wanted" });
      expect(
        await dbCtx.handle.db.selectFrom("movie_representation_files").selectAll().execute()
      ).toEqual([{ representation_id: movie.representationId, file_asset_id: movie.fileAssetId }]);
      const events = await dbCtx.handle.db
        .selectFrom("events")
        .selectAll()
        .where("type", "=", "workbench.representation_gap.reconciled")
        .orderBy("resource_ref")
        .execute();
      expect(events).toHaveLength(2);
      for (const event of events) {
        expect(event.correlation_id).toBe("request-1");
        expect(event.payload).not.toContain(tmp);
        expect(JSON.parse(event.payload)).toMatchObject({
          actorUserId: "admin-user",
          mediaBytesMutated: false,
        });
      }
      expect(readFileSync(movie.mediaPath!)).toEqual(before);
    });

    it("rejects stale evidence, newly-live assets, unmonitored or unsupported targets and ambiguous mappings", async () => {
      const service = new RepresentationGapRepairService(dbCtx.handle.db, dialect.name);
      const changed = await seedMovie({ mapping: "stale" });
      const preview = await service.preview(changed.targetRef);
      await dbCtx.handle.db
        .updateTable("file_assets")
        .set({ missing_since: null, updated_at: nowIso() })
        .where("id", "=", changed.fileAssetId!)
        .execute();
      await expect(
        service.apply({ targetRef: changed.targetRef, evidenceToken: preview.evidenceToken })
      ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_STALE" });

      const unmonitored = await seedMovie({ monitored: false, mapping: "none" });
      await expect(service.preview(unmonitored.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INELIGIBLE",
      });
      await expect(service.preview("book-format-target:not-supported")).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_INVALID_TARGET",
      });

      const ambiguous = await seedMovie({ mapping: "stale" });
      const secondAsset = randomUUID();
      const now = nowIso();
      await dbCtx.handle.db
        .insertInto("file_assets")
        .values({
          id: secondAsset,
          path: path.join(tmp, `${secondAsset}.mkv`),
          size_bytes: 1,
          mtime: now,
          media_info: null,
          discovered_at: now,
          verified_at: now,
          missing_since: now,
          created_at: now,
          updated_at: now,
          device_id: "second-device",
          inode: secondAsset,
          link_count: 1,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      await dbCtx.handle.db
        .insertInto("movie_representation_files")
        .values({ representation_id: ambiguous.representationId, file_asset_id: secondAsset })
        .execute();
      await expect(service.preview(ambiguous.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
    });

    it("fails closed on inconsistent or ambiguous active library holders", async () => {
      const service = new RepresentationGapRepairService(dbCtx.handle.db, dialect.name);
      const gap = await seedMovie({ mapping: "stale" });
      const now = nowIso();
      const firstPhysicalId = randomUUID();
      await dbCtx.handle.db
        .insertInto("physical_files")
        .values({
          id: firstPhysicalId,
          device_id: "holder-device-1",
          inode: "holder-inode-1",
          size_bytes: 21,
          link_count: 1,
          sample_hash: null,
          first_seen_at: now,
          last_seen_at: now,
        })
        .execute();
      const firstClaimId = randomUUID();
      await dbCtx.handle.db
        .insertInto("ownership_claims")
        .values({
          id: firstClaimId,
          physical_file_id: firstPhysicalId,
          owner_kind: "library",
          owner_ref: gap.fileAssetId!,
          path: gap.mediaPath!,
          active: 1,
          created_at: now,
          removed_at: now,
        })
        .execute();

      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });

      await dbCtx.handle.db
        .updateTable("ownership_claims")
        .set({ removed_at: null })
        .where("id", "=", firstClaimId)
        .execute();
      const secondPhysicalId = randomUUID();
      await dbCtx.handle.db
        .insertInto("physical_files")
        .values({
          id: secondPhysicalId,
          device_id: "holder-device-2",
          inode: "holder-inode-2",
          size_bytes: 21,
          link_count: 1,
          sample_hash: null,
          first_seen_at: now,
          last_seen_at: now,
        })
        .execute();
      await dbCtx.handle.db
        .insertInto("ownership_claims")
        .values({
          id: randomUUID(),
          physical_file_id: secondPhysicalId,
          owner_kind: "library",
          owner_ref: gap.fileAssetId!,
          path: gap.mediaPath!,
          active: 1,
          created_at: now,
          removed_at: null,
        })
        .execute();

      await expect(service.preview(gap.targetRef)).rejects.toMatchObject({
        code: "REPRESENTATION_GAP_AMBIGUOUS",
      });
    });

    it("serializes competing applies so exactly one reviewed transition and audit commit", async () => {
      const gap = await seedMovie({ mapping: "none" });
      const first = new RepresentationGapRepairService(dbCtx.handle.db, dialect.name);
      const second = new RepresentationGapRepairService(dbCtx.handle.db, dialect.name);
      const reviewed = await first.preview(gap.targetRef);
      const attempts = await Promise.allSettled([
        first.apply({ targetRef: gap.targetRef, evidenceToken: reviewed.evidenceToken }),
        second.apply({ targetRef: gap.targetRef, evidenceToken: reviewed.evidenceToken }),
      ]);

      expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
      expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representations")
          .select("status")
          .where("id", "=", gap.representationId)
          .executeTakeFirstOrThrow()
      ).toEqual({ status: "wanted" });
      expect(
        await dbCtx.handle.db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "workbench.representation_gap.reconciled")
          .execute()
      ).toHaveLength(1);
    });

    it("rolls the representation transition back when the audit insert fails", async () => {
      if (dialect.name !== "sqlite") return;
      const gap = await seedMovie({ mapping: "none" });
      const service = new RepresentationGapRepairService(dbCtx.handle.db, dialect.name);
      const reviewed = await service.preview(gap.targetRef);
      await dbCtx.handle.db.schema
        .createIndex("events_singleton_reconciliation_test")
        .unique()
        .on("events")
        .column("type")
        .execute();
      await dbCtx.handle.db
        .insertInto("events")
        .values({
          id: randomUUID(),
          type: "workbench.representation_gap.reconciled",
          occurred_at: nowIso(),
          correlation_id: null,
          resource_ref: "fixture",
          job_id: null,
          payload: "{}",
        })
        .execute();

      await expect(
        service.apply({ targetRef: gap.targetRef, evidenceToken: reviewed.evidenceToken })
      ).rejects.toBeDefined();
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representations")
          .select("status")
          .where("id", "=", gap.representationId)
          .executeTakeFirstOrThrow()
      ).toEqual({ status: "filled" });
    });
  });
}

it("exposes stable typed repair errors", () => {
  expect(new RepresentationGapRepairError("REPRESENTATION_GAP_STALE", "changed")).toMatchObject({
    name: "RepresentationGapRepairError",
    code: "REPRESENTATION_GAP_STALE",
  });
});

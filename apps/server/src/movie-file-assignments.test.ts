import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepresentationRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { isWithin, OwnershipGraph, statIdentity } from "@mediarr/storage";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { MovieFileAssignmentsService } from "./services/movieFileAssignments.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    if (!isWithin(tmpdir(), dir) || !path.basename(dir).startsWith("mediarr-assign-"))
      throw new Error("Unsafe fixture cleanup");
    rmSync(dir, { recursive: true, force: true });
  }
});
async function fixture(db: Db) {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-assign-"));
  dirs.push(dir);
  const source = path.join(dir, "movie.mkv");
  writeFileSync(source, "unchanged assignment bytes");
  const physical = await statIdentity(source);
  const fileId = randomUUID();
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id: fileId,
      path: source,
      size_bytes: physical.sizeBytes,
      mtime: physical.mtime,
      device_id: physical.deviceId,
      inode: physical.inode,
      link_count: physical.linkCount,
      media_info: null,
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      quick_hash: null,
      import_quality: "WEB-1080p",
      import_revision: null,
      post_processing_until: null,
    })
    .execute();
  await new OwnershipGraph(db).ingestLibraryFile(fileId, source);
  const repo = new MovieRepository(db);
  const movieId = await repo.create({ title: "Assignments" });
  const editions: string[] = [];
  const targets: string[] = [];
  const reps = new MovieRepresentationRepository(db);
  for (let number = 1; number <= 3; number++) {
    const id = await repo.addEdition(movieId, `Edition ${number}`);
    editions.push(id);
    targets.push(await reps.ensureSlot({ editionId: id, slotKey: "hd" }));
  }
  for (const edition of editions.slice(0, 2)) await repo.attachFile(edition, fileId);
  for (const target of targets.slice(0, 2)) await reps.attachFile(target, fileId);
  const artifactId = randomUUID();
  await db
    .insertInto("subtitle_artifacts")
    .values({
      id: artifactId,
      media_file_asset_id: fileId,
      language: "en",
      forced: 0,
      hearing_impaired: 0,
      kind: "embedded",
      origin: "original",
      parent_artifact_id: null,
      path: null,
      stream_index: 2,
      provider: null,
      score: null,
      format: "srt",
      superseded_at: null,
      created_at: now,
    })
    .execute();
  const service = new MovieFileAssignmentsService(db, async () => true);
  const apply = async (targetIds: string[], revision?: string) =>
    service.replace({
      movieId,
      fileAssetId: fileId,
      revision: revision ?? (await service.detail(movieId, fileId)).revision,
      targetIds,
      actorId: "fixture-admin",
      correlationId: randomUUID(),
    });
  const applySelection = async (targetIds: string[], revision?: string) =>
    service.replace({
      movieId,
      fileAssetId: fileId,
      reviewMode: "selection",
      revision: revision ?? (await service.review(movieId, fileId, targetIds)).revision,
      targetIds,
      actorId: "fixture-admin",
      correlationId: randomUUID(),
    });
  const bindings = async () => ({
    editions: await db
      .selectFrom("movie_edition_files")
      .selectAll()
      .where("file_asset_id", "=", fileId)
      .orderBy("edition_id")
      .execute(),
    reps: await db
      .selectFrom("movie_representation_files")
      .selectAll()
      .where("file_asset_id", "=", fileId)
      .orderBy("representation_id")
      .execute(),
  });
  return {
    dir,
    source,
    fileId,
    movieId,
    editions,
    targets,
    service,
    apply,
    applySelection,
    bindings,
    reps,
    repo,
  };
}

for (const dialect of await testDialects())
  describe(`Movie file assignment correction (${dialect.name})`, () => {
    it("pages beyond the legacy file bound with global numeric size ordering and detached scope", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        await f.apply([]);
        const original = await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", f.fileId)
          .executeTakeFirstOrThrow();
        const files = Array.from({ length: 2005 }, (_, i) => ({
          ...original,
          id: randomUUID(),
          path: `/synthetic/paged-movie/${String(i).padStart(4, "0")}.mkv`,
          size_bytes: i * 1024,
        }));
        for (let i = 0; i < files.length; i += 100) {
          const batch = files.slice(i, i + 100);
          await db.insertInto("file_assets").values(batch).execute();
          await db
            .insertInto("movie_edition_files")
            .values(batch.map((file) => ({ edition_id: f.editions[0]!, file_asset_id: file.id })))
            .execute();
        }
        await fixture(db);
        const legacy = await f.service.list(f.movieId);
        expect(legacy.truncated).toBe(true);
        expect(legacy.files).toHaveLength(2000);
        const first = await f.service.list(f.movieId, {
          page: 1,
          pageSize: 100,
          sort: "size-desc",
        });
        expect(first).toMatchObject({
          page: 1,
          pageSize: 100,
          totalFiles: 2006,
          hasMore: true,
          truncated: false,
        });
        expect(first.files).toHaveLength(100);
        expect(first.files[0]?.fileAssetId).toBe(files[2004]!.id);
        const second = await f.service.list(f.movieId, {
          page: 2,
          pageSize: 100,
          sort: "size-desc",
        });
        expect(second.files[0]?.fileAssetId).toBe(files[1904]!.id);
        expect(
          second.files.some((file) =>
            first.files.some((prior) => prior.fileAssetId === file.fileAssetId)
          )
        ).toBe(false);
        const last = await f.service.list(f.movieId, {
          page: 21,
          pageSize: 100,
          sort: "size-desc",
        });
        expect(last).toMatchObject({ totalFiles: 2006, hasMore: false, truncated: false });
        expect(last.files).toHaveLength(6);
        expect(last.files.find((file) => file.fileAssetId === f.fileId)?.detached).toBe(true);
        const ascending = await f.service.list(f.movieId, {
          page: 1,
          pageSize: 2,
          sort: "size-asc",
        });
        expect(ascending.files.map((file) => file.fileAssetId)).toEqual([files[0]!.id, f.fileId]);
        expect((await f.service.list(f.movieId, { page: 999, pageSize: 100 })).files).toEqual([]);
        expect((await f.service.detail(f.movieId, f.fileId)).truncated).toBe(false);
        await f.apply([f.targets[0]!]);
        expect((await f.bindings()).reps).toHaveLength(1);
        const crowdedTargets: string[] = [];
        for (let i = 0; i < 5; i++)
          crowdedTargets.push(
            await f.reps.ensureSlot({ editionId: f.editions[2]!, slotKey: `crowded-${i}` })
          );
        for (let i = 0; i < files.length; i += 100)
          await db
            .insertInto("movie_representation_files")
            .values(
              files.slice(i, i + 100).flatMap((file) =>
                crowdedTargets.map((target) => ({
                  representation_id: target,
                  file_asset_id: file.id,
                }))
              )
            )
            .execute();
        expect((await f.service.list(f.movieId, { page: 1, pageSize: 1 })).truncated).toBe(true);
        const beforeRefusal = await f.bindings();
        await expect(f.apply([])).rejects.toThrow("Complete");
        expect(await f.bindings()).toEqual(beforeRefusal);
        const inventory = await f.service.list(f.movieId, {
          page: 1,
          reviewMode: "selection",
        });
        expect(inventory).toMatchObject({ targets: [], truncated: false, totalFiles: 2006 });
        const current = await f.service.detail(f.movieId, f.fileId, "selection");
        expect(current.truncated).toBe(false);
        expect(current.targets.map((target) => target.id)).toEqual([f.targets[0]!]);
        await f.applySelection([f.targets[1]!]);
        expect((await f.bindings()).editions.map((row) => row.edition_id)).toEqual([
          f.editions[1]!,
        ]);

        // The same large binding set must refuse detach once it affects this file's current targets.
        for (const target of crowdedTargets) await f.reps.attachFile(target, f.fileId);
        await f.repo.attachFile(f.editions[2]!, f.fileId);
        const beforeAffectedRefusal = await f.bindings();
        await expect(f.applySelection([])).rejects.toThrow();
        expect(await f.bindings()).toEqual(beforeAffectedRefusal);
      } finally {
        await ctx.cleanup();
      }
    });

    it("binds selection reviews to the proposal and relevant evidence without staling on unrelated targets", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const other = await fixture(db);
        const before = await f.bindings();
        for (const targets of [
          [other.targets[0]!],
          [f.targets[2]!, f.targets[2]!],
          Array.from({ length: 501 }, () => randomUUID()),
        ])
          await expect(f.service.review(f.movieId, f.fileId, targets)).rejects.toThrow();
        await expect(f.service.targetPage(other.movieId, f.fileId, {})).rejects.toThrow();
        await f.reps.attachFile(f.targets[2]!, other.fileId);
        const occupied = await f.service.targetPage(f.movieId, f.fileId, {});
        expect(occupied.targets.find((target) => target.id === f.targets[2])?.available).toBe(
          false
        );
        expect(occupied.targets.find((target) => target.id === f.targets[0])?.available).toBe(true);
        await expect(f.applySelection([f.targets[2]!])).rejects.toThrow();
        expect(await f.bindings()).toEqual(before);
        await db
          .deleteFrom("movie_representation_files")
          .where("representation_id", "=", f.targets[2]!)
          .where("file_asset_id", "=", other.fileId)
          .execute();

        const proposal = [f.targets[0]!, f.targets[2]!];
        const reviewed = await f.service.review(f.movieId, f.fileId, proposal);
        const legacy = await f.service.detail(f.movieId, f.fileId);
        await expect(f.applySelection(proposal, legacy.revision)).rejects.toThrow();
        await expect(f.apply(proposal, reviewed.revision)).rejects.toThrow();
        // Both proposals have the same current+selected union, so the token must bind the proposal itself.
        await expect(
          f.applySelection([f.targets[1]!, f.targets[2]!], reviewed.revision)
        ).rejects.toThrow();
        const detail = await f.service.detail(f.movieId, f.fileId, "selection");
        await expect(f.applySelection(proposal, detail.revision)).rejects.toThrow();
        expect(await f.bindings()).toEqual(before);
        const unrelatedEdition = await f.repo.addEdition(f.movieId, "Unrelated edition");
        const unrelated = await f.reps.ensureSlot({
          editionId: unrelatedEdition,
          slotKey: "other",
        });
        await db
          .updateTable("movie_representations")
          .set({ slot_key: "unrelated-edit" })
          .where("id", "=", unrelated)
          .execute();
        await f.reps.attachFile(unrelated, other.fileId);
        expect((await f.service.review(f.movieId, f.fileId, proposal)).revision).toBe(
          reviewed.revision
        );
        await f.applySelection(proposal, reviewed.revision);
        expect((await f.bindings()).reps.map((row) => row.representation_id).sort()).toEqual(
          [...proposal].sort()
        );

        const changes = [
          [
            "file metadata",
            () =>
              db
                .updateTable("file_assets")
                .set({ import_quality: "Bluray-1080p" })
                .where("id", "=", f.fileId)
                .execute(),
          ],
          [
            "subtitle artifact",
            () =>
              db
                .updateTable("subtitle_artifacts")
                .set({ score: 42 })
                .where("media_file_asset_id", "=", f.fileId)
                .execute(),
          ],
          [
            "current target",
            () =>
              db
                .updateTable("movie_representations")
                .set({ slot_key: "current-edit" })
                .where("id", "=", f.targets[0]!)
                .execute(),
          ],
          [
            "selected target",
            () =>
              db
                .updateTable("movie_representations")
                .set({ slot_key: "selected-edit" })
                .where("id", "=", f.targets[1]!)
                .execute(),
          ],
          [
            "selected edition",
            () =>
              db
                .updateTable("movie_editions")
                .set({ name: "Edited selected edition" })
                .where("id", "=", f.editions[1]!)
                .execute(),
          ],
          [
            "scope anchor",
            () =>
              db
                .updateTable("movie_file_assignments")
                .set({ revision: randomUUID() })
                .where("file_asset_id", "=", f.fileId)
                .execute(),
          ],
          [
            "legacy mapping",
            () =>
              db.deleteFrom("movie_edition_files").where("file_asset_id", "=", f.fileId).execute(),
          ],
          ["late occupancy", () => f.reps.attachFile(f.targets[1]!, other.fileId)],
        ] as const;
        for (const [label, change] of changes) {
          const review = await f.service.review(f.movieId, f.fileId, [f.targets[1]!]);
          await change();
          const afterChange = await f.bindings();
          await expect(f.applySelection([f.targets[1]!], review.revision), label).rejects.toThrow();
          expect(await f.bindings(), label).toEqual(afterChange);
        }

        const detach = await f.service.review(f.movieId, f.fileId, []);
        const beforeDenied = await f.bindings();
        let grants = 0;
        for (const service of [
          new MovieFileAssignmentsService(db, async () => false),
          new MovieFileAssignmentsService(db, async () => ++grants === 1),
        ])
          await expect(
            service.replace({
              movieId: f.movieId,
              fileAssetId: f.fileId,
              reviewMode: "selection",
              revision: detach.revision,
              targetIds: [],
              actorId: "admin",
              correlationId: "selection-revoked",
            })
          ).rejects.toThrow("disabled");
        expect(await f.bindings()).toEqual(beforeDenied);
        expect(readFileSync(f.source, "utf8")).toBe("unchanged assignment bytes");
      } finally {
        await ctx.cleanup();
      }
    });

    it("repairs legacy-only and representation-only bindings without losing detached scope", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const defaultEdition = (await f.repo.get(f.movieId))!.editions.find((e) => e.isDefault)!;
        const defaultTarget = await f.reps.ensureSlot({
          editionId: defaultEdition.id,
          slotKey: "default",
        });
        expect(
          (await f.service.detail(f.movieId, f.fileId)).targets.find((t) => t.id === defaultTarget)
        ).toMatchObject({ editionId: defaultEdition.id, editionName: "Default edition" });
        await db
          .deleteFrom("movie_representation_files")
          .where("file_asset_id", "=", f.fileId)
          .execute();
        expect((await f.service.list(f.movieId)).files[0]?.detached).toBe(false);
        await f.apply([f.targets[2]!]);
        expect((await f.bindings()).editions.map((r) => r.edition_id)).toEqual([f.editions[2]!]);
        await db.deleteFrom("movie_edition_files").where("file_asset_id", "=", f.fileId).execute();
        expect((await f.service.list(f.movieId)).files[0]?.detached).toBe(false);
        await f.apply([f.targets[2]!]);
        expect((await f.bindings()).editions).toHaveLength(1);
        const review = await f.service.detail(f.movieId, f.fileId);
        await db
          .updateTable("movie_editions")
          .set({ name: "Renamed edition" })
          .where("id", "=", f.editions[2]!)
          .execute();
        await expect(f.apply([], review.revision)).rejects.toThrow("changed");
        await f.apply([]);
        const other = await fixture(db);
        await expect(f.service.detail(other.movieId, f.fileId)).rejects.toThrow();
        await new MovieRepository(db).attachFile(other.editions[0]!, f.fileId);
        await expect(f.service.detail(other.movieId, f.fileId)).rejects.toThrow("different movie");
        const series = new SeriesRepository(db);
        const seriesId = await series.create({ title: "Detached ownership" });
        await db
          .insertInto("series_file_assignments")
          .values({
            file_asset_id: f.fileId,
            series_identity_id: seriesId,
            revision: randomUUID(),
            updated_at: nowIso(),
          })
          .execute();
        await db.deleteFrom("movie_edition_files").where("file_asset_id", "=", f.fileId).execute();
        await expect(f.service.detail(f.movieId, f.fileId)).rejects.toThrow("domain");
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(["legacy", "selection"] as const)(
      "admits only one file into a concurrently claimed representation (%s)",
      async (mode) => {
        const ctx = await dialect.create();
        const db = ctx.handle.db;
        try {
          const first = await fixture(db);
          const second = await fixture(db);
          await db
            .deleteFrom("movie_representation_files")
            .where("file_asset_id", "=", second.fileId)
            .execute();
          await db
            .deleteFrom("movie_edition_files")
            .where("file_asset_id", "=", second.fileId)
            .execute();
          await first.repo.attachFile(first.editions[0]!, second.fileId);
          const review =
            mode === "selection"
              ? await first.service.review(first.movieId, second.fileId, [first.targets[2]!])
              : await first.service.detail(first.movieId, second.fileId);
          const results = await Promise.allSettled([
            mode === "selection"
              ? first.applySelection([first.targets[2]!])
              : first.apply([first.targets[2]!]),
            first.service.replace({
              movieId: first.movieId,
              fileAssetId: second.fileId,
              reviewMode: mode === "selection" ? "selection" : undefined,
              revision: review.revision,
              targetIds: [first.targets[2]!],
              actorId: "fixture",
              correlationId: "concurrent-claim",
            }),
          ]);
          expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
          expect(
            await db
              .selectFrom("movie_representation_files")
              .selectAll()
              .where("representation_id", "=", first.targets[2]!)
              .execute()
          ).toHaveLength(1);
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("refuses incomplete evidence and does not mark missing media as filled", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        await db
          .updateTable("file_assets")
          .set({ missing_since: nowIso() })
          .where("id", "=", f.fileId)
          .execute();
        await f.apply([f.targets[2]!]);
        expect(
          (
            await db
              .selectFrom("movie_representations")
              .select("status")
              .where("id", "=", f.targets[2]!)
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("wanted");
        const artifact = await db
          .selectFrom("subtitle_artifacts")
          .selectAll()
          .where("media_file_asset_id", "=", f.fileId)
          .executeTakeFirstOrThrow();
        for (let i = 0; i < 5; i++)
          await db
            .insertInto("subtitle_artifacts")
            .values(Array.from({ length: 100 }, () => ({ ...artifact, id: randomUUID() })))
            .execute();
        const before = await f.bindings();
        expect((await f.service.detail(f.movieId, f.fileId)).truncated).toBe(true);
        await expect(f.apply([])).rejects.toThrow("Complete");
        expect(await f.bindings()).toEqual(before);
      } finally {
        await ctx.cleanup();
      }
    });

    it("blocks active renames and preserves a sibling file while deduplicating edition mappings", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const now = nowIso();
        await db
          .insertInto("import_plans")
          .values({
            id: "held-rename",
            status: "planned",
            plan: "{}",
            correlation_id: "held",
            created_at: now,
            updated_at: now,
            completed_at: null,
            error: null,
            op_count: 0,
          })
          .execute();
        await db
          .insertInto("rename_operations")
          .values({
            plan_id: "held-rename",
            resource_ref: `movie:${f.movieId}`,
            file_asset_id: f.fileId,
            active_file_asset_id: f.fileId,
            payload: "{}",
            status: "planned",
            actor_id: null,
            error: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
        const before = await f.bindings();
        await expect(f.apply([])).rejects.toThrow("active rename");
        expect(await f.bindings()).toEqual(before);
        await db
          .updateTable("rename_operations")
          .set({ active_file_asset_id: null, status: "cancelled" })
          .where("plan_id", "=", "held-rename")
          .execute();
        const additional = await f.reps.ensureSlot({
          editionId: f.editions[2]!,
          slotKey: "sd",
        });
        await f.apply([f.targets[2]!, additional]);
        expect((await f.bindings()).editions).toHaveLength(1);
        expect((await f.bindings()).reps).toHaveLength(2);
        const other = await fixture(db);
        await f.reps.attachFile(additional, other.fileId);
        const siblingBefore = await db
          .selectFrom("movie_representation_files")
          .selectAll()
          .where("file_asset_id", "=", other.fileId)
          .orderBy("representation_id")
          .execute();
        await f.apply([]);
        expect(
          await db
            .selectFrom("movie_representation_files")
            .selectAll()
            .where("file_asset_id", "=", other.fileId)
            .orderBy("representation_id")
            .execute()
        ).toEqual(siblingBefore);
        expect(
          (
            await db
              .selectFrom("movie_representations")
              .select("status")
              .where("id", "=", additional)
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("filled");
      } finally {
        await ctx.cleanup();
      }
    });

    it("corrects multi-edition mappings, preserves file/subtitles/ownership, and supports durable detach/reattach", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const before = {
          files: await db.selectFrom("file_assets").selectAll().execute(),
          claims: await db.selectFrom("ownership_claims").selectAll().execute(),
          artifacts: await db.selectFrom("subtitle_artifacts").selectAll().execute(),
        };
        await f.apply([f.targets[1]!, f.targets[2]!]);
        expect((await f.bindings()).editions.map((r) => r.edition_id)).toEqual(
          f.editions.slice(1).sort()
        );
        expect(
          (
            await db
              .selectFrom("movie_representations")
              .select("status")
              .where("id", "=", f.targets[0]!)
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("wanted");
        await f.apply([]);
        const restarted = new MovieFileAssignmentsService(db, async () => true);
        expect((await restarted.list(f.movieId)).files).toEqual([
          {
            fileAssetId: f.fileId,
            path: f.source,
            sizeBytes: Buffer.byteLength("unchanged assignment bytes"),
            currentTargetIds: [],
            detached: true,
          },
        ]);
        expect(await f.bindings()).toEqual({ editions: [], reps: [] });
        await f.apply([f.targets[0]!]);
        const review = await f.service.detail(f.movieId, f.fileId);
        await f.apply([f.targets[0]!], review.revision);
        expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(before.files);
        expect(await db.selectFrom("ownership_claims").selectAll().execute()).toEqual(
          before.claims
        );
        expect(await db.selectFrom("subtitle_artifacts").selectAll().execute()).toEqual(
          before.artifacts
        );
        expect(readFileSync(f.source, "utf8")).toBe("unchanged assignment bytes");
        expect(
          await db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "library.movie.file-assignment.changed")
            .execute()
        ).toHaveLength(3);
      } finally {
        await ctx.cleanup();
      }
    });
    it("rejects stale, duplicate, occupied, cross-Movie and cross-domain assignments without partial changes", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const before = await f.bindings();
        const stale = (await f.service.detail(f.movieId, f.fileId)).revision;
        await db
          .updateTable("file_assets")
          .set({ import_quality: "Bluray-1080p" })
          .where("id", "=", f.fileId)
          .execute();
        await expect(f.apply([f.targets[2]!], stale)).rejects.toThrow("changed");
        await expect(f.apply([f.targets[2]!, f.targets[2]!])).rejects.toThrow("unique");
        const other = await fixture(db);
        await expect(f.apply([other.targets[0]!])).rejects.toThrow("foreign");
        await f.reps.attachFile(f.targets[2]!, other.fileId);
        await expect(f.apply([f.targets[2]!])).rejects.toThrow("occupied");
        const series = new SeriesRepository(db);
        const seriesId = await series.create({ title: "Cross-domain" });
        await series.addSeason(seriesId, 1);
        const episode = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1 });
        await series.mapFileToEpisodes(f.fileId, [episode]);
        await expect(f.service.detail(f.movieId, f.fileId)).rejects.toThrow("domain");
        expect(await f.bindings()).toEqual(before);
      } finally {
        await ctx.cleanup();
      }
    });
    it("rolls back both mapping tables, statuses, anchor and audit when the last write fails", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const before = await f.bindings();
        const states = await db
          .selectFrom("movie_representations")
          .selectAll()
          .orderBy("id")
          .execute();
        if (dialect.name === "sqlite")
          await sql`CREATE TRIGGER assignment_audit_failure BEFORE INSERT ON events WHEN NEW.type = 'library.movie.file-assignment.changed' BEGIN SELECT RAISE(ABORT, 'synthetic assignment audit failure'); END`.execute(
            db
          );
        else {
          await sql`CREATE FUNCTION assignment_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type = 'library.movie.file-assignment.changed' THEN RAISE EXCEPTION 'synthetic assignment audit failure'; END IF; RETURN NEW; END $$`.execute(
            db
          );
          await sql`CREATE TRIGGER assignment_audit_failure BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION assignment_audit_failure()`.execute(
            db
          );
        }
        await expect(f.apply([f.targets[2]!])).rejects.toThrow(
          "synthetic assignment audit failure"
        );
        expect(await f.bindings()).toEqual(before);
        expect(
          await db.selectFrom("movie_representations").selectAll().orderBy("id").execute()
        ).toEqual(states);
        expect(await db.selectFrom("movie_file_assignments").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });
    it("serializes concurrent revisions and denies current Observe authority and post-processing", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const review = await f.service.detail(f.movieId, f.fileId);
        const results = await Promise.allSettled([
          f.apply([f.targets[2]!], review.revision),
          f.apply([], review.revision),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const denied = new MovieFileAssignmentsService(db, async () => false);
        await expect(
          denied.replace({
            movieId: f.movieId,
            fileAssetId: f.fileId,
            revision: (await f.service.detail(f.movieId, f.fileId)).revision,
            targetIds: [],
            actorId: "admin",
            correlationId: "denied",
          })
        ).rejects.toThrow("disabled");
        let grants = 0;
        const revoked = new MovieFileAssignmentsService(db, async () => ++grants === 1);
        const fresh = await f.service.detail(f.movieId, f.fileId);
        const beforeRevocation = await f.bindings();
        await expect(
          revoked.replace({
            movieId: f.movieId,
            fileAssetId: f.fileId,
            revision: fresh.revision,
            targetIds: fresh.currentTargetIds.length ? [] : [f.targets[0]!],
            actorId: "admin",
            correlationId: "revoked",
          })
        ).rejects.toThrow("disabled");
        expect(await f.bindings()).toEqual(beforeRevocation);
        await db
          .updateTable("file_assets")
          .set({ post_processing_until: "2099-01-01T00:00:00Z" })
          .where("id", "=", f.fileId)
          .execute();
        await expect(f.apply([])).rejects.toThrow("post-processor");
      } finally {
        await ctx.cleanup();
      }
    });
    it("enforces HTTP role/Observe and accepts only reviewed identifier sets", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const f = await fixture(db);
      const runtime = createRuntime(db, { dataDir: f.dir, masterKey: "42".repeat(32) });
      const app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: f.dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
      });
      try {
        await app.ready();
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        const admin = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
        await createUser(db, {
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
        const url = `/api/v1/movies/${f.movieId}/file-assignments/${f.fileId}`;
        const review = await app.inject({ url, headers: { cookie: admin } });
        expect(review.statusCode).toBe(200);
        const inventoryUrl = `/api/v1/movies/${f.movieId}/file-assignments`;
        const legacyInventory = await app.inject({
          url: inventoryUrl,
          headers: { cookie: viewer },
        });
        expect(legacyInventory.statusCode).toBe(200);
        expect(legacyInventory.json().page).toBeUndefined();
        expect(legacyInventory.json().files).toHaveLength(1);
        const page = await app.inject({
          url: `${inventoryUrl}?page=1&pageSize=1&sort=size-desc`,
          headers: { cookie: viewer },
        });
        expect(page.statusCode).toBe(200);
        expect(page.json()).toMatchObject({ page: 1, pageSize: 1, totalFiles: 1, hasMore: false });
        for (const invalid of ["page=0", "pageSize=201", "sort=invalid", "path=/unreviewed"])
          expect(
            (await app.inject({ url: `${inventoryUrl}?${invalid}`, headers: { cookie: admin } }))
              .statusCode
          ).toBe(400);
        const payload = { revision: review.json().revision, targetIds: [f.targets[2]!] };
        expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(401);
        expect(
          (await app.inject({ method: "POST", url, payload, headers: { cookie: viewer } }))
            .statusCode
        ).toBe(403);
        await runtime.mode.setObserve(true);
        expect(
          (await app.inject({ method: "POST", url, payload, headers: { cookie: admin } }))
            .statusCode
        ).toBe(503);
        await runtime.mode.setObserve(false);
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: { ...payload, path: "/not-reviewed" },
              headers: { cookie: admin },
            })
          ).statusCode
        ).toBe(400);
        const applied = await app.inject({
          method: "POST",
          url,
          payload,
          headers: { cookie: admin },
        });
        expect(applied.statusCode, applied.body).toBe(200);
        expect(applied.json()).toMatchObject({
          mediaBytesMutated: false,
          targetIds: [f.targets[2]!],
        });
        const selectedDetail = await app.inject({
          url: `${url}?reviewMode=selection`,
          headers: { cookie: viewer },
        });
        expect(selectedDetail.statusCode, selectedDetail.body).toBe(200);
        expect(selectedDetail.json().currentTargetIds).toEqual([f.targets[2]!]);
        const targetPage = await app.inject({
          url: `${url}/targets?page=1&pageSize=1`,
          headers: { cookie: viewer },
        });
        expect(targetPage.statusCode, targetPage.body).toBe(200);
        expect(targetPage.json()).toMatchObject({
          page: 1,
          pageSize: 1,
          totalTargets: 3,
          hasMore: true,
        });
        const selectionInventory = await app.inject({
          url: `${inventoryUrl}?page=1&reviewMode=selection`,
          headers: { cookie: viewer },
        });
        expect(selectionInventory.statusCode, selectionInventory.body).toBe(200);
        expect(selectionInventory.json()).toMatchObject({ targets: [], truncated: false });
        for (const invalidUrl of [
          `${url}?reviewMode=invalid`,
          `${url}?reviewMode=selection&path=/unreviewed`,
          `${url}/targets?page=0`,
          `${url}/targets?pageSize=201`,
          `${url}/targets?path=/unreviewed`,
          `${inventoryUrl}?reviewMode=invalid`,
        ])
          expect(
            (await app.inject({ url: invalidUrl, headers: { cookie: viewer } })).statusCode
          ).toBe(400);
        for (const invalidBody of [
          { targetIds: [f.targets[0]!, f.targets[0]!] },
          { targetIds: Array.from({ length: 501 }, () => randomUUID()) },
          { targetIds: [f.targets[0]!], path: "/unreviewed" },
          {},
        ])
          expect(
            (
              await app.inject({
                method: "POST",
                url: `${url}/review`,
                payload: invalidBody,
                headers: { cookie: viewer },
              })
            ).statusCode
          ).toBe(400);

        await runtime.mode.setObserve(true);
        const beforeReview = await f.bindings();
        const auditBeforeReview = await db.selectFrom("events").selectAll().orderBy("id").execute();
        const selectedReview = await app.inject({
          method: "POST",
          url: `${url}/review`,
          payload: { targetIds: [f.targets[0]!] },
          headers: { cookie: viewer },
        });
        expect(selectedReview.statusCode, selectedReview.body).toBe(200);
        expect(await f.bindings()).toEqual(beforeReview);
        expect(await db.selectFrom("events").selectAll().orderBy("id").execute()).toEqual(
          auditBeforeReview
        );
        const selectedPayload = {
          reviewMode: "selection",
          revision: selectedReview.json().revision,
          targetIds: [f.targets[0]!],
        };
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: selectedPayload,
              headers: { cookie: admin },
            })
          ).statusCode
        ).toBe(503);
        await runtime.mode.setObserve(false);
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: selectedPayload,
              headers: { cookie: viewer },
            })
          ).statusCode
        ).toBe(403);
        expect(
          (
            await app.inject({
              method: "POST",
              url: `${url}/review`,
              payload: { targetIds: [f.targets[0]!] },
            })
          ).statusCode
        ).toBe(401);
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: { ...selectedPayload, reviewMode: "invalid" },
              headers: { cookie: admin },
            })
          ).statusCode
        ).toBe(400);
        const selectedApply = await app.inject({
          method: "POST",
          url,
          payload: selectedPayload,
          headers: { cookie: admin },
        });
        expect(selectedApply.statusCode, selectedApply.body).toBe(200);
        const history = await app.inject({
          url: `/api/v1/activity/history?entity=movie:${f.movieId}`,
          headers: { cookie: viewer },
        });
        expect(history.statusCode, history.body).toBe(200);
        const audit = history
          .json()
          .items.find(
            (item: { type: string }) => item.type === "library.movie.file-assignment.changed"
          );
        expect(audit).toMatchObject({
          phase: "COMPLETED",
          state: "file_assignments_updated",
          source: "Manual assignment",
        });
        const auditDetail = await app.inject({
          url: `/api/v1/activity/${encodeURIComponent(audit.id)}`,
          headers: { cookie: viewer },
        });
        expect(auditDetail.statusCode, auditDetail.body).toBe(200);
        expect(auditDetail.json().activity.subjobs).toEqual([]);
        expect(auditDetail.json().activity.transitions).toHaveLength(1);
        expect((await f.bindings()).reps.map((row) => row.representation_id)).toEqual([
          f.targets[0]!,
        ]);
      } finally {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
      }
    }, 30000);
  });

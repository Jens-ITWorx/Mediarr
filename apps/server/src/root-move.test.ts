import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  statSync,
  chmodSync,
  utimesSync,
  linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  MovieRepresentationRepository,
  MovieRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  SeriesRepository,
  resolveVideoRoots,
  readVideoRootOverrides,
} from "@mediarr/domain";
import * as mountBoundary from "../../../packages/storage/src/mount-boundary.js";
import * as storage from "@mediarr/storage";
import { isWithin, statIdentity, OwnershipGraph, type PlannedFile } from "@mediarr/storage";
import { EffectBroker } from "./effects/broker.js";
import { MutationGuard, RuntimeModeService } from "./services/operations.js";
import type { Runtime } from "./services/runtime.js";
import { RenameOperationsService } from "./services/renameOperations.js";
import { RenamePreviewService } from "./services/renamePreview.js";
import { ROOT_MOVE_WARNINGS, assertRootMoveExecutionSupported } from "./services/rootMove.js";
import { queueRootMoveBatch } from "./services/rootMoveBatch.js";
import { prepareEmptyMovieRoot, reviewEmptyMovieRoot } from "./services/emptyMovieRoot.js";

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    if (
      !(
        isWithin(tmpdir(), directory) ||
        (process.platform === "linux" && isWithin("/dev/shm", directory))
      ) ||
      !path.basename(directory).startsWith("mediarr-root-move-")
    )
      throw new Error("Unsafe fixture cleanup");
    rmSync(directory, { recursive: true, force: true });
  }
});

async function insertFile(db: Db, source: string, missing = false) {
  const identity = await statIdentity(source);
  const id = randomUUID();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: source,
      size_bytes: identity.sizeBytes,
      mtime: identity.mtime,
      device_id: identity.deviceId,
      inode: identity.inode,
      link_count: identity.linkCount,
      media_info: null,
      discovered_at: nowIso(),
      verified_at: nowIso(),
      missing_since: missing ? nowIso() : null,
      created_at: nowIso(),
      updated_at: nowIso(),
      quick_hash: null,
      import_quality: "Bluray-1080p",
      import_revision: null,
      post_processing_until: null,
    })
    .execute();
  if (!missing) await new OwnershipGraph(db).ingestLibraryFile(id, source);
  return { id, identity };
}

const slot = (rootFolderId: string) => ({
  key: "hd",
  label: "HD",
  qualityProfileId: null,
  rootFolderId,
  clientTag: null,
  required: true,
});

async function fixture(db: Db, archiveOverride?: string) {
  const root = mkdtempSync(path.join(tmpdir(), "mediarr-root-move-"));
  directories.push(root);
  const movies = path.join(root, "movies");
  const archive = archiveOverride ?? path.join(root, "movies-archive");
  const series = path.join(root, "series");
  const adult = path.join(root, "adult");
  for (const directory of [movies, archive, series, adult])
    mkdirSync(directory, { recursive: true });
  const roots = new RootFolderRepository(db);
  const rootA = await roots.create({ domain: "movie", path: movies, label: "Movies" });
  const rootB = await roots.create({ domain: "movie", path: archive, label: "Archive" });
  // The owner changed the profile's HD root from Movies to Archive; files still live in Movies.
  const profileId = await new RepresentationProfileRepository(db).create({
    name: "Movie HD",
    domain: "movie",
    slots: [slot(rootB)],
  });
  const source = path.join(movies, "before.mkv");
  writeFileSync(source, "synthetic root move bytes");
  const { id, identity } = await insertFile(db, source);
  const repository = new MovieRepository(db);
  const movieId = await repository.create({ title: "Moved", year: 2026 });
  await db
    .updateTable("movies")
    .set({ representation_profile_id: profileId })
    .where("identity_id", "=", movieId)
    .execute();
  const edition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", movieId)
    .executeTakeFirstOrThrow();
  await repository.attachFile(edition.id, id);
  const representations = new MovieRepresentationRepository(db);
  const representationId = await representations.ensureSlot({
    editionId: edition.id,
    slotKey: "hd",
    rootFolderId: rootA,
  });
  await representations.attachFile(representationId, id);
  await db
    .insertInto("app_settings")
    .values({
      key: "naming.movieFile",
      value: "{MovieTitle} ({Year}) - {Quality}",
      updated_at: nowIso(),
    })
    .execute();
  let denied = false;
  const broker = (database: Db) =>
    new EffectBroker(new MutationGuard(new RuntimeModeService(database), async () => denied));
  const runtime = {
    libraryRoots: { movie: movies, series },
    workbench: {
      roots: () => [
        { id: "movies", path: movies, kind: "library", domain: "movie", writable: true },
        { id: "movies-archive", path: archive, kind: "library", domain: "movie", writable: true },
        { id: "series", path: series, kind: "library", domain: "series", writable: true },
        { id: "library:adult", path: adult, kind: "library", domain: "adult", writable: true },
      ],
    },
    effectBroker: broker(db),
    effectBrokerForDatabase: broker,
    authorizeDatabaseMutation: async (transaction: Db, op: string) => {
      const grant = await broker(transaction).authorize("DB_MUTATE", op);
      return grant.granted ? grant.capability : null;
    },
  } as unknown as Pick<
    Runtime,
    | "libraryRoots"
    | "workbench"
    | "effectBroker"
    | "effectBrokerForDatabase"
    | "authorizeDatabaseMutation"
  >;
  return {
    root,
    movies,
    archive,
    series,
    adult,
    rootA,
    rootB,
    profileId,
    source,
    id,
    identity,
    movieId,
    editionId: edition.id,
    representationId,
    runtime,
    service: new RenameOperationsService(db, runtime),
    preview: new RenamePreviewService(db, runtime as Runtime),
    resourceRef: `movie:${movieId}`,
    deny: () => {
      denied = true;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function tableCounts(db: Db) {
  return {
    renames: (await db.selectFrom("rename_operations").select("plan_id").execute()).length,
    plans: (await db.selectFrom("import_plans").select("id").execute()).length,
    operations: (await db.selectFrom("file_operations").select("id").execute()).length,
    jobs: (await db.selectFrom("jobs").select("id").where("type", "=", "library.rename").execute())
      .length,
  };
}

async function representationRoot(db: Db, id: string) {
  return (
    await db
      .selectFrom("movie_representations")
      .select("root_folder_id")
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).root_folder_id;
}

async function prepareMove(f: Fixture, ref = f.resourceRef, fileId = f.id, target = f.rootB) {
  const review = await f.service.evidence.reviewRootMove(ref, fileId, target);
  const planId = await f.service.prepare(ref, fileId, review.token, null, false, undefined, target);
  return { review, planId };
}

/** A Series with two episode files in the TV root whose profile slot now names TV Archive. */
async function seriesFixture(db: Db, f: Fixture, archiveOverride?: string) {
  const tv = path.join(f.series, "tv");
  const tvArchive = archiveOverride ?? path.join(f.series, "archive");
  mkdirSync(tv);
  mkdirSync(tvArchive, { recursive: true });
  const roots = new RootFolderRepository(db);
  const tvRoot = await roots.create({ domain: "series", path: tv, label: "TV" });
  const archiveRoot = await roots.create({
    domain: "series",
    path: tvArchive,
    label: "TV Archive",
  });
  const profileId = await new RepresentationProfileRepository(db).create({
    name: "Series HD",
    domain: "series",
    slots: [slot(archiveRoot)],
  });
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title: "Proof Series", year: 2026 });
  await db
    .updateTable("series")
    .set({ representation_profile_id: profileId })
    .where("identity_id", "=", seriesId)
    .execute();
  await series.addSeason(seriesId, 1);
  const reps = new EpisodeRepresentationRepository(db);
  const files: { id: string; inode: string; repId: string; source: string }[] = [];
  for (const episodeNumber of [1, 2]) {
    const source = path.join(tv, `episode-${episodeNumber}.mkv`);
    writeFileSync(source, `synthetic episode ${episodeNumber}`);
    const file = await insertFile(db, source);
    const episode = await series.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber,
      title: `Episode ${episodeNumber}`,
    });
    await series.mapFileToEpisodes(file.id, [episode]);
    const repId = await reps.ensureSlot({
      episodeIdentityId: episode,
      slotKey: "hd",
      rootFolderId: tvRoot,
    });
    await reps.attachFile(repId, file.id);
    files.push({ id: file.id, inode: file.identity.inode, repId, source });
  }
  return { ref: `series:${seriesId}`, tvArchive, archiveRoot, files };
}

async function batchReviews(f: Fixture, ref: string, target: string, fileIds: string[]) {
  const files = [];
  for (const fileAssetId of fileIds)
    files.push({
      fileAssetId,
      token: (await f.service.evidence.reviewRootMove(ref, fileAssetId, target)).token,
    });
  return files;
}

for (const dialect of await testDialects())
  describe(`item root-folder move (${dialect.name})`, () => {
    it("prepares an empty movie's destination without moving media", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        f.runtime.workbench.roots = () => [
          { id: "films", path: f.movies, kind: "library", domain: "movie", writable: false },
        ];
        const emptyId = await new MovieRepository(db).create({ title: "Empty", year: 2026 });
        await db.updateTable("movies").set({ representation_profile_id: f.profileId })
          .where("identity_id", "=", emptyId).execute();
        const input = { resourceRef: `movie:${emptyId}`, targetRootFolderId: f.rootA,
          override: { slotKey: "hd", rootFolderId: f.rootA, expectedRevision: 0 } };
        const before = await db.selectFrom("representation_profiles").selectAll().execute();
        await expect(reviewEmptyMovieRoot(db, f.runtime, { ...input, resourceRef: f.resourceRef }))
          .rejects.toThrow(/empty/i);
        const review = await reviewEmptyMovieRoot(db, f.runtime, input);
        expect(review).toMatchObject({ totalFiles: 0, policyOnly: true, targetRoot: { path: f.movies } });
        const authorize = vi.fn(async (_trx: Db) => {});
        await expect(prepareEmptyMovieRoot(db, f.runtime, input, "0".repeat(64), "admin", authorize))
          .rejects.toThrow(/changed/i);
        await expect(prepareEmptyMovieRoot(db, f.runtime, input, review.destinationReview, "admin", authorize))
          .resolves.toEqual({ queued: [], policyOnly: true });
        expect(await readVideoRootOverrides(db, { domain: "movie", id: emptyId })).toEqual([
          expect.objectContaining({ root_folder_id: f.rootA, revision: 2, pending_move_token: null }),
        ]);
        expect(await db.selectFrom("representation_profiles").selectAll().execute()).toEqual(before);
        expect(await db.selectFrom("rename_operations").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });
    it.runIf(process.platform === "linux")("reviews, journals and recovers a copied move across mounts sharing one physical device", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        vi.spyOn(mountBoundary, "observeMountContext").mockImplementation(async (file, kind, expected) => {
          const current = statSync(file, { bigint: true });
          const identity = { deviceId: String(current.dev), inode: String(current.ino) };
          if (expected && (expected.deviceId !== identity.deviceId || expected.inode !== identity.inode)) return null;
          return { ...identity, key: kind === "file" ? "namespace:source-mount" : "namespace:target-mount" };
        });
        vi.spyOn(storage, "directPlacementMountsMatch").mockResolvedValue(false);
        const preview = await f.preview.rootMovePreview(f.resourceRef, f.rootB);
        expect(preview?.transfer).toMatchObject({ mode: "copy", requiredBytes: f.identity.sizeBytes, supported: true });
        const { review, planId } = await prepareMove(f);
        expect(review.plan.files[0]).toMatchObject({ crossDevice: false, strategy: "move", moveMode: "copy-verify-retire" });
        expect(review.plan.requiredBytes).toBe(f.identity.sizeBytes);
        const crashing = new RenameOperationsService(ctx.handle.db, f.runtime, { failpoint: { stepIndex: 5, when: "after-execute" } });
        expect((await crashing.execute(planId)).status).toBe("needs_review");
        expect(existsSync(f.source)).toBe(false);
        const target = review.files[0]!.targetPath;
        expect(readFileSync(target, "utf8")).toBe("synthetic root move bytes");
        expect(String(statSync(target, { bigint: true }).ino)).not.toBe(f.identity.inode);
        expect(await f.service.execute(planId, true)).toMatchObject({ status: "completed" });
        const asset = await ctx.handle.db.selectFrom("file_assets").selectAll().where("id", "=", f.id).executeTakeFirstOrThrow();
        expect(asset.path).toBe(target); expect(asset.device_id).toBe(f.identity.deviceId);
        expect(asset.inode).toBe(String(statSync(target, { bigint: true }).ino));
        const claims = await ctx.handle.db.selectFrom("ownership_claims").select(["path", "active"]).where("owner_ref", "=", f.id).where("active", "=", 1).execute();
        expect(claims).toEqual([{ path: target, active: 1 }]);
      } finally { await ctx.cleanup(); }
    });

    it("sets an empty item's root policy without creating filesystem journals", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db),
          db = ctx.handle.db;
        const owner = await new MovieRepository(db).create({ title: "Future item", year: 2026 });
        await db
          .updateTable("movies")
          .set({ representation_profile_id: f.profileId })
          .where("identity_id", "=", owner)
          .execute();
        const custom = path.join(f.archive, "future");
        mkdirSync(custom);
        const root = await new RootFolderRepository(db).create({
          domain: "movie",
          path: custom,
          label: "Future root",
        });
        const before = await tableCounts(db);
        expect(
          await queueRootMoveBatch(db, f.runtime, {
            resourceRef: `movie:${owner}`,
            targetRootFolderId: root,
            files: [],
            actorUserId: "owner",
            override: { slotKey: "hd", rootFolderId: root, expectedRevision: 0 },
          })
        ).toEqual({ queued: [] });
        expect(await tableCounts(db)).toEqual(before);
        const profile = (await new RepresentationProfileRepository(db).get(f.profileId))!;
        expect(
          await resolveVideoRoots(db, { domain: "movie", id: owner }, profile, "hd", "split")
        ).toMatchObject({ configuredRootFolderId: root, overrideRevision: 2 });
        expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
      } finally {
        await ctx.cleanup();
      }
    });

    it("clears an override already aligned with its profile without moving bytes again", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db),
          db = ctx.handle.db;
        const override = { slotKey: "hd", rootFolderId: f.rootB, expectedRevision: 0 };
        const review = await f.service.evidence.reviewRootMove(
          f.resourceRef,
          f.id,
          f.rootB,
          override
        );
        const queued = await queueRootMoveBatch(db, f.runtime, {
          resourceRef: f.resourceRef,
          targetRootFolderId: f.rootB,
          files: [{ fileAssetId: f.id, token: review.token }],
          actorUserId: "owner",
          override,
        });
        expect(await f.service.execute(queued.queued[0]!.planId)).toMatchObject({
          status: "completed",
        });
        const before = await tableCounts(db),
          identity = statSync(review.files[0]!.targetPath);
        expect(
          await queueRootMoveBatch(db, f.runtime, {
            resourceRef: f.resourceRef,
            targetRootFolderId: f.rootB,
            files: [],
            actorUserId: "owner",
            override: { slotKey: "hd", rootFolderId: null, expectedRevision: 2 },
          })
        ).toEqual({ queued: [] });
        expect(await tableCounts(db)).toEqual(before);
        expect(statSync(review.files[0]!.targetPath).ino).toBe(identity.ino);
        expect(
          (await readVideoRootOverrides(db, { domain: "movie", id: f.movieId }))[0]
        ).toMatchObject({ root_folder_id: null, revision: 4, pending_move_token: null });
      } finally {
        await ctx.cleanup();
      }
    });

    it("moves a Movie slot to an item override without changing the shared profile", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db),
          db = ctx.handle.db;
        const custom = path.join(f.archive, "custom");
        mkdirSync(custom);
        const root = await new RootFolderRepository(db).create({
          domain: "movie",
          path: custom,
          label: "Item override",
        });
        const override = { slotKey: "hd", rootFolderId: root, expectedRevision: 0 };
        const review = await f.service.evidence.reviewRootMove(f.resourceRef, f.id, root, override);
        const queued = await queueRootMoveBatch(db, f.runtime, {
          resourceRef: f.resourceRef,
          targetRootFolderId: root,
          files: [{ fileAssetId: f.id, token: review.token }],
          actorUserId: "owner",
          override,
        });
        const profile = (await new RepresentationProfileRepository(db).get(f.profileId))!;
        await expect(
          resolveVideoRoots(db, { domain: "movie", id: f.movieId }, profile, "hd", "split")
        ).rejects.toThrow("PENDING");
        expect(await f.service.execute(queued.queued[0]!.planId)).toMatchObject({
          status: "completed",
        });
        expect(
          await resolveVideoRoots(db, { domain: "movie", id: f.movieId }, profile, "hd", "split")
        ).toMatchObject({
          configuredRootFolderId: root,
          overrideRevision: 2,
          pendingMoveToken: null,
        });
        expect(
          (await new RepresentationProfileRepository(db).get(f.profileId))!.slots[0]!.rootFolderId
        ).toBe(f.rootB);
        expect(await representationRoot(db, f.representationId)).toBe(root);
        expect(readFileSync(review.files[0]!.targetPath, "utf8")).toBe("synthetic root move bytes");
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(["split", "merged"] as const)(
      "isolates logical slot roots during %s item relocation",
      async (placement) => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db,
            f = await fixture(db);
          const secondaryRoot = placement === "merged" ? f.rootB : f.rootA;
          await new RepresentationProfileRepository(db).update(f.profileId, {
            slots: [slot(f.rootA), { ...slot(secondaryRoot), key: "uhd", label: "UHD" }],
          });
          await db
            .insertInto("app_settings")
            .values({ key: "representation.placement", value: placement, updated_at: nowIso() })
            .execute();
          await db
            .insertInto("app_settings")
            .values({
              key: "naming.movieFileMerged",
              value: "{MovieTitle} ({Year}) - {Representation} - {Quality}",
              updated_at: nowIso(),
            })
            .execute();
          const secondPath = path.join(f.movies, "second.mkv");
          writeFileSync(secondPath, "untouched second slot");
          const second = await insertFile(db, secondPath);
          await new MovieRepository(db).attachFile(f.editionId, second.id);
          const reps = new MovieRepresentationRepository(db);
          const secondRep = await reps.ensureSlot({
            editionId: f.editionId,
            slotKey: "uhd",
            rootFolderId: secondaryRoot,
          });
          await reps.attachFile(secondRep, second.id);
          const override = { slotKey: "hd", rootFolderId: f.rootB, expectedRevision: 0 };
          const preview = await f.preview.rootMovePreview(f.resourceRef, f.rootB, override);
          const selected: string[] = placement === "merged" ? [f.id, second.id] : [f.id];
          expect(
            preview!.rows
              .filter((row) => selected.includes(row.fileAssetId))
              .map((row) => ({ status: row.status, warnings: row.warnings }))
          ).toEqual(selected.map(() => ({ status: "ready", warnings: [] })));
          if (placement === "split")
            expect(preview!.rows.find((row) => row.fileAssetId === second.id)).toMatchObject({
              proposedPath: secondPath,
              warnings: [ROOT_MOVE_WARNINGS.otherOverrideSlot],
            });
          const files = [];
          for (const fileAssetId of selected)
            files.push({
              fileAssetId,
              token: (
                await f.service.evidence.reviewRootMove(
                  f.resourceRef,
                  fileAssetId,
                  f.rootB,
                  override
                )
              ).token,
            });
          const queued = await queueRootMoveBatch(db, f.runtime, {
            resourceRef: f.resourceRef,
            targetRootFolderId: f.rootB,
            files,
            actorUserId: "owner",
            override,
          });
          for (const item of queued.queued)
            expect(await f.service.execute(item.planId)).toMatchObject({ status: "completed" });
          expect(await representationRoot(db, f.representationId)).toBe(f.rootB);
          expect(await representationRoot(db, secondRep)).toBe(secondaryRoot);
          const secondStored = await db
            .selectFrom("file_assets")
            .select("path")
            .where("id", "=", second.id)
            .executeTakeFirstOrThrow();
          expect(isWithin(f.archive, secondStored.path)).toBe(placement === "merged");
          expect(readFileSync(secondStored.path, "utf8")).toBe("untouched second slot");
          const profile = (await new RepresentationProfileRepository(db).get(f.profileId))!;
          expect(profile.slots.map((entry) => entry.rootFolderId)).toEqual([
            f.rootA,
            secondaryRoot,
          ]);
          expect(
            await resolveVideoRoots(
              db,
              { domain: "movie", id: f.movieId },
              profile,
              "uhd",
              placement
            )
          ).toMatchObject({
            configuredRootFolderId: secondaryRoot,
            placementRootFolderId: placement === "merged" ? f.rootB : f.rootA,
          });
          if (placement === "merged") {
            // Clearing to a null primary inherits the runtime domain root. A secondary
            // logical root must never become the primary physical fallback.
            await new RepresentationProfileRepository(db).update(f.profileId, {
              slots: [{ ...profile.slots[0]!, rootFolderId: null }, profile.slots[1]!],
            });
            const clear = { slotKey: "hd", rootFolderId: null, expectedRevision: 2 };
            const clearFiles = [];
            for (const fileAssetId of selected)
              clearFiles.push({
                fileAssetId,
                token: (
                  await f.service.evidence.reviewRootMove(
                    f.resourceRef,
                    fileAssetId,
                    f.rootA,
                    clear
                  )
                ).token,
              });
            const back = await queueRootMoveBatch(db, f.runtime, {
              resourceRef: f.resourceRef,
              targetRootFolderId: f.rootA,
              files: clearFiles,
              actorUserId: "owner",
              override: clear,
            });
            for (const item of back.queued)
              expect(await f.service.execute(item.planId)).toMatchObject({ status: "completed" });
            expect(await representationRoot(db, f.representationId)).toBeNull();
            expect(await representationRoot(db, secondRep)).toBe(secondaryRoot);
            expect((await f.preview.preview(f.resourceRef))!.rows.map((row) => row.status)).toEqual(
              ["unchanged", "unchanged"]
            );
          }
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("resumes an interrupted override without activating policy ahead of its journal", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db,
          f = await fixture(db);
        const override = { slotKey: "hd", rootFolderId: f.rootB, expectedRevision: 0 };
        const review = await f.service.evidence.reviewRootMove(
          f.resourceRef,
          f.id,
          f.rootB,
          override
        );
        const queued = await queueRootMoveBatch(db, f.runtime, {
          resourceRef: f.resourceRef,
          targetRootFolderId: f.rootB,
          files: [{ fileAssetId: f.id, token: review.token }],
          actorUserId: "owner",
          override,
        });
        const planId = queued.queued[0]!.planId;
        const crashed = new RenameOperationsService(db, f.runtime, {
          failpoint: { stepIndex: 1, when: "after-execute" },
        });
        expect(await crashed.execute(planId)).toMatchObject({ status: "needs_review" });
        expect(
          (await readVideoRootOverrides(db, { domain: "movie", id: f.movieId }))[0]!
            .pending_move_token
        ).not.toBeNull();
        expect(await f.service.execute(planId, true)).toMatchObject({ status: "completed" });
        expect(
          (await readVideoRootOverrides(db, { domain: "movie", id: f.movieId }))[0]
        ).toMatchObject({ pending_move_token: null, revision: 2 });
        expect(await f.service.recover(planId)).toMatchObject({ status: "completed" });
        expect(readFileSync(review.files[0]!.targetPath, "utf8")).toBe("synthetic root move bytes");
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(["Observe", "profile drift"])(
      "refuses an override before staging policy or journals on %s",
      async (reason) => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db,
            f = await fixture(db);
          const override = { slotKey: "hd", rootFolderId: f.rootB, expectedRevision: 0 };
          const review = await f.service.evidence.reviewRootMove(
            f.resourceRef,
            f.id,
            f.rootB,
            override
          );
          if (reason === "Observe") f.deny();
          else
            await new RepresentationProfileRepository(db).update(f.profileId, {
              slots: [{ ...slot(f.rootB), label: "Reviewed label changed" }],
            });
          await expect(
            queueRootMoveBatch(db, f.runtime, {
              resourceRef: f.resourceRef,
              targetRootFolderId: f.rootB,
              files: [{ fileAssetId: f.id, token: review.token }],
              actorUserId: "owner",
              override,
            })
          ).rejects.toThrow();
          expect(await readVideoRootOverrides(db, { domain: "movie", id: f.movieId })).toEqual([]);
          expect(await tableCounts(db)).toEqual({ renames: 0, plans: 0, operations: 0, jobs: 0 });
          expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
          expect(existsSync(review.files[0]!.targetPath)).toBe(false);
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("does not normalize an unreviewed sibling override revision during execution", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db,
          f = await fixture(db);
        await new RepresentationProfileRepository(db).update(f.profileId, {
          slots: [slot(f.rootB), { ...slot(f.rootA), key: "uhd", label: "UHD" }],
        });
        const override = { slotKey: "hd", rootFolderId: f.rootB, expectedRevision: 0 };
        const review = await f.service.evidence.reviewRootMove(
          f.resourceRef,
          f.id,
          f.rootB,
          override
        );
        const queued = await queueRootMoveBatch(db, f.runtime, {
          resourceRef: f.resourceRef,
          targetRootFolderId: f.rootB,
          files: [{ fileAssetId: f.id, token: review.token }],
          actorUserId: "owner",
          override,
        });
        // Simulate out-of-band drift; normal policy writers are fenced while pending.
        await db
          .insertInto("movie_representation_root_overrides")
          .values({
            movie_identity_id: f.movieId,
            slot_key: "uhd",
            root_folder_id: null,
            revision: 2,
            previous_root_folder_id: null,
            pending_move_token: null,
            updated_at: nowIso(),
          })
          .execute();
        expect(await f.service.execute(queued.queued[0]!.planId)).toMatchObject({
          status: "needs_review",
        });
        expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it("cancels an unstarted override and retains a revision tombstone against stale retry", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db),
          db = ctx.handle.db;
        const override = { slotKey: "hd", rootFolderId: f.rootB, expectedRevision: 0 };
        const review = await f.service.evidence.reviewRootMove(
          f.resourceRef,
          f.id,
          f.rootB,
          override
        );
        const queued = await queueRootMoveBatch(db, f.runtime, {
          resourceRef: f.resourceRef,
          targetRootFolderId: f.rootB,
          files: [{ fileAssetId: f.id, token: review.token }],
          actorUserId: "owner",
          override,
        });
        expect(await f.service.cancel(queued.queued[0]!.planId)).toMatchObject({
          status: "cancelled",
        });
        expect(
          (await readVideoRootOverrides(db, { domain: "movie", id: f.movieId }))[0]
        ).toMatchObject({ root_folder_id: null, revision: 2, pending_move_token: null });
        expect(await f.service.cancel(queued.queued[0]!.planId)).toMatchObject({
          status: "cancelled",
        });
        await expect(
          f.service.evidence.reviewRootMove(f.resourceRef, f.id, f.rootB, override)
        ).rejects.toThrow("CONFLICT");
        expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
      } finally {
        await ctx.cleanup();
      }
    });

    it("keeps a partially completed Series override held and refuses a cancellation that would strand it", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db),
          db = ctx.handle.db,
          series = await seriesFixture(db, f);
        const override = { slotKey: "hd", rootFolderId: series.archiveRoot, expectedRevision: 0 };
        const files = [];
        for (const file of series.files)
          files.push({
            fileAssetId: file.id,
            token: (
              await f.service.evidence.reviewRootMove(
                series.ref,
                file.id,
                series.archiveRoot,
                override
              )
            ).token,
          });
        const queued = await queueRootMoveBatch(db, f.runtime, {
          resourceRef: series.ref,
          targetRootFolderId: series.archiveRoot,
          files,
          actorUserId: "owner",
          override,
        });
        expect(await f.service.execute(queued.queued[0]!.planId)).toMatchObject({
          status: "completed",
        });
        expect(
          (await readVideoRootOverrides(db, { domain: "series", id: series.ref.slice(7) }))[0]!
            .pending_move_token
        ).not.toBeNull();
        await expect(f.service.cancel(queued.queued[1]!.planId)).rejects.toThrow("ALREADY_MOVING");
        expect(await f.service.execute(queued.queued[1]!.planId)).toMatchObject({
          status: "completed",
        });
        expect(
          (await readVideoRootOverrides(db, { domain: "series", id: series.ref.slice(7) }))[0]
        ).toMatchObject({
          root_folder_id: series.archiveRoot,
          pending_move_token: null,
          revision: 2,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it.runIf(process.platform === "linux" && existsSync("/dev/shm"))(
      "keeps a same-byte occupant and the original source when cross-device placement races",
      async () => {
        const ctx = await dialect.create();
        try {
          const archive = mkdtempSync("/dev/shm/mediarr-root-move-");
          directories.push(archive);
          const f = await fixture(ctx.handle.db, archive);
          const { review, planId } = await prepareMove(f);
          const racing = new RenameOperationsService(ctx.handle.db, f.runtime, {
            beforeMoveRename: async (_source, target) => {
              writeFileSync(target, "synthetic root move bytes");
            },
          });
          expect((await racing.execute(planId)).status).toBe("needs_review");
          expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
          const occupant = statSync(review.files[0]!.targetPath);
          expect((await f.service.execute(planId, true)).status).toBe("needs_review");
          expect(statSync(review.files[0]!.targetPath).ino).toBe(occupant.ino);
          expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it.runIf(process.platform === "linux" && existsSync("/dev/shm"))(
      "moves across real filesystems, preserves permissions/time, and recovers after source retirement",
      async () => {
        const ctx = await dialect.create();
        try {
          const archive = mkdtempSync("/dev/shm/mediarr-root-move-");
          directories.push(archive);
          const f = await fixture(ctx.handle.db, archive);
          expect(statSync(f.source).dev).not.toBe(statSync(archive).dev);
          chmodSync(f.source, 0o640);
          const timestamp = new Date("2020-02-03T04:05:06.000Z");
          utimesSync(f.source, timestamp, timestamp);
          await ctx.handle.db
            .updateTable("file_assets")
            .set({ mtime: timestamp.toISOString() })
            .where("id", "=", f.id)
            .execute();
          const { review, planId } = await prepareMove(f);
          expect(review.plan.files[0]!.crossDevice).toBe(true);
          const crashing = new RenameOperationsService(ctx.handle.db, f.runtime, {
            failpoint: { stepIndex: 5, when: "after-execute" },
          });
          expect((await crashing.execute(planId)).status).toBe("needs_review");
          expect(existsSync(f.source)).toBe(false);
          const target = review.files[0]!.targetPath;
          expect(readFileSync(target, "utf8")).toBe("synthetic root move bytes");
          expect(statSync(target).mode & 0o777).toBe(0o640);
          expect(statSync(target).mtime.toISOString()).toBe(timestamp.toISOString());
          expect(await f.service.execute(planId, true)).toMatchObject({ status: "completed" });
          const stored = await ctx.handle.db
            .selectFrom("file_assets")
            .selectAll()
            .where("id", "=", f.id)
            .executeTakeFirstOrThrow();
          expect(stored.path).toBe(target);
          expect(stored.device_id).toBe(String(statSync(target).dev));
          expect(stored.inode).toBe(String(statSync(target).ino));
          expect(await representationRoot(ctx.handle.db, f.representationId)).toBe(f.rootB);
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it.runIf(process.platform === "linux" && existsSync("/dev/shm"))(
      "cancels a copied cross-device move and removes only its recorded partial",
      async () => {
        const ctx = await dialect.create();
        try {
          const archive = mkdtempSync("/dev/shm/mediarr-root-move-");
          directories.push(archive);
          const f = await fixture(ctx.handle.db, archive);
          const { review, planId } = await prepareMove(f);
          const crashing = new RenameOperationsService(ctx.handle.db, f.runtime, {
            failpoint: { stepIndex: 1, when: "after-execute" },
          });
          expect((await crashing.execute(planId)).status).toBe("needs_review");
          const partial = path.join(
            path.dirname(review.files[0]!.targetPath),
            `.${path.basename(review.files[0]!.targetPath)}.mediarr-partial`
          );
          expect(existsSync(partial)).toBe(true);
          expect(await f.service.cancel(planId)).toMatchObject({ status: "cancelled" });
          expect(existsSync(partial)).toBe(false);
          expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
          expect(existsSync(review.files[0]!.targetPath)).toBe(false);
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it.runIf(process.platform === "linux" && existsSync("/dev/shm"))(
      "retains an override hold until every cancelled sibling partial is cleaned",
      async () => {
        const ctx = await dialect.create();
        try {
          const archive = mkdtempSync("/dev/shm/mediarr-root-move-");
          directories.push(archive);
          const db = ctx.handle.db,
            f = await fixture(db),
            s = await seriesFixture(db, f, archive);
          const registered = f.runtime.workbench.roots();
          f.runtime.workbench.roots = () => [
            ...registered,
            { id: "tv-cross", path: archive, kind: "library", domain: "series", writable: true },
          ];
          expect(statSync(s.files[0]!.source).dev).not.toBe(statSync(archive).dev);
          const override = { slotKey: "hd", rootFolderId: s.archiveRoot, expectedRevision: 0 };
          const reviews = [];
          for (const file of s.files)
            reviews.push(
              await f.service.evidence.reviewRootMove(s.ref, file.id, s.archiveRoot, override)
            );
          const queued = await queueRootMoveBatch(db, f.runtime, {
            resourceRef: s.ref,
            targetRootFolderId: s.archiveRoot,
            files: reviews.map((review, i) => ({
              fileAssetId: s.files[i]!.id,
              token: review.token,
            })),
            actorUserId: "owner",
            override,
          });
          const crashing = new RenameOperationsService(db, f.runtime, {
            failpoint: { stepIndex: 1, when: "after-execute" },
          });
          for (const entry of queued.queued)
            expect(await crashing.execute(entry.planId)).toMatchObject({ status: "needs_review" });
          const first = queued.queued[0]!,
            firstReview = reviews.find((review) => review.fileAsset.id === first.fileAssetId)!;
          const partial = path.join(
            path.dirname(firstReview.files[0]!.targetPath),
            `.${path.basename(firstReview.files[0]!.targetPath)}.mediarr-partial`
          );
          const extraLink = `${partial}.synthetic-extra-link`;
          linkSync(partial, extraLink);
          await expect(f.service.cancel(first.planId)).rejects.toThrow("UNOWNED_REVIEWED_PARTIAL");
          expect(
            (await readVideoRootOverrides(db, { domain: "series", id: s.ref.slice(7) }))[0]!
              .pending_move_token
          ).not.toBeNull();
          rmSync(extraLink);
          expect(await f.service.cancel(queued.queued[1]!.planId)).toMatchObject({
            status: "cancelled",
          });
          expect(existsSync(partial)).toBe(false);
          expect(
            (await readVideoRootOverrides(db, { domain: "series", id: s.ref.slice(7) }))[0]
          ).toMatchObject({ pending_move_token: null, root_folder_id: null, revision: 2 });
          for (const file of s.files)
            expect(readFileSync(file.source, "utf8")).toContain("synthetic episode");
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("previews every file under the profile's root without any effect", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const before = await tableCounts(db);
        const preview = await f.preview.rootMovePreview(f.resourceRef, f.rootB);
        expect(preview?.targetRoot).toEqual({ id: f.rootB, label: "Archive", path: f.archive });
        expect(preview?.rows).toHaveLength(1);
        const row = preview!.rows[0]!;
        expect(row.status).toBe("ready");
        expect(row.currentPath).toBe(f.source);
        expect(path.resolve(row.proposedPath!)).toBe(
          path.join(f.archive, "Moved (2026)", "Moved (2026) - Bluray-1080p.mkv")
        );
        const review = await f.service.evidence.reviewRootMove(f.resourceRef, f.id, f.rootB);
        expect(review.rootMove).toEqual({
          version: 1,
          targetRootFolderId: f.rootB,
          targetRootPath: f.archive,
          registeredRootId: "movies-archive",
          representationIds: [f.representationId],
        });
        expect(await tableCounts(db)).toEqual(before);
        expect(existsSync(path.join(f.archive, "Moved (2026)"))).toBe(false);
        expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
        const rename = await f.service.evidence.review(f.resourceRef, f.id);
        expect(rename.rootMove).toBeUndefined();
        expect(path.resolve(rename.files[0]!.targetPath).startsWith(f.movies)).toBe(true);
        expect(rename.token).not.toBe(review.token);
      } finally {
        await ctx.cleanup();
      }
    });

    it("moves on the same filesystem, keeps the inode and asset id, and realigns the representation root", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const sidecar = f.source.replace(/\.mkv$/, ".en.srt");
        writeFileSync(sidecar, "1\n00:00:00,000 --> 00:00:01,000\nProof\n");
        // Every known companion travels with the film: subtitles in other formats and flags, the
        // NFO and the film's own Kodi artwork. A file Mediarr does not know stays where it is,
        // listed in the review, never dropped.
        const companions = [".nl.forced.srt", ".en.sdh.ass", ".nfo", "-thumb.jpg", "-fanart.png"].map(
          (suffix) => f.source.replace(/\.mkv$/, suffix)
        );
        const unknown = f.source.replace(/\.mkv$/, ".edl");
        writeFileSync(unknown, "0 10 0");
        for (const companion of companions) writeFileSync(companion, `companion ${companion}`);
        const { review, planId } = await prepareMove(f);
        expect(review.files).toHaveLength(2 + companions.length);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "completed" });
        expect(existsSync(f.source)).toBe(false);
        expect(existsSync(sidecar)).toBe(false);
        for (const companion of companions) expect(existsSync(companion)).toBe(false);
        for (const moved of review.files.slice(1))
          expect(existsSync(moved.targetPath), moved.targetPath).toBe(true);
        expect(readFileSync(unknown, "utf8")).toBe("0 10 0");
        const target = review.files[0]!.targetPath;
        expect(readFileSync(target, "utf8")).toBe("synthetic root move bytes");
        const subtitle = review.files.find((file) => file.targetPath.endsWith(".en.srt"))!;
        expect(readFileSync(subtitle.targetPath, "utf8")).toContain("Proof");
        expect((await statIdentity(target)).inode).toBe(f.identity.inode);
        const file = await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", f.id)
          .executeTakeFirstOrThrow();
        expect(file).toMatchObject({ path: target, inode: f.identity.inode });
        expect(await representationRoot(db, f.representationId)).toBe(f.rootB);
        const event = await db
          .selectFrom("events")
          .select("payload")
          .where("type", "=", "library.renamed")
          .executeTakeFirstOrThrow();
        expect(JSON.parse(event.payload).rootMove).toEqual({
          targetRootFolderId: f.rootB,
          representationsMoved: [f.representationId],
          representationsDeferred: [],
        });
        expect((await f.service.list(f.resourceRef)).operations[0]).toMatchObject({
          status: "completed",
          rootMove: { targetRootFolderId: f.rootB, targetRootPath: f.archive },
        });
        // Representation root now equals the profile slot root: the plain rename is at rest.
        expect((await f.preview.preview(f.resourceRef))?.rows[0]?.status).toBe("unchanged");
        expect(
          await f.service.prepare(
            f.resourceRef,
            f.id,
            review.token,
            null,
            false,
            undefined,
            f.rootB
          )
        ).toBe(planId);
        await expect(f.service.prepare(f.resourceRef, f.id, review.token, null)).rejects.toThrow(
          "root-move target"
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("admits cross-device plans only with Linux descriptor support and never another strategy", () => {
      const file = { crossDevice: true, strategy: "move" } as PlannedFile;
      if (process.platform === "linux")
        expect(() => assertRootMoveExecutionSupported({ files: [file] })).not.toThrow();
      else
        expect(() => assertRootMoveExecutionSupported({ files: [file] })).toThrow(
          "Linux descriptor-bound"
        );
      expect(() =>
        assertRootMoveExecutionSupported({
          files: [{ ...file, crossDevice: false, strategy: "copy" }],
        })
      ).toThrow("move strategy");
      expect(() =>
        assertRootMoveExecutionSupported({ files: [{ ...file, crossDevice: false }] })
      ).not.toThrow();
    });

    it("refuses a target the profile slot does not name, and a nested target", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const other = path.join(f.archive, "other");
        mkdirSync(other);
        const roots = new RootFolderRepository(db);
        const rootC = await roots.create({ domain: "movie", path: other, label: "Other" });
        const notSlot = await f.preview.rootMovePreview(f.resourceRef, rootC);
        expect(notSlot?.rows[0]?.status).toBe("needs_review");
        expect(notSlot?.rows[0]?.warnings).toContain(ROOT_MOVE_WARNINGS.otherSlotRoot);
        await expect(
          f.service.evidence.reviewRootMove(f.resourceRef, f.id, rootC)
        ).rejects.toThrow();
        await expect(
          queueRootMoveBatch(db, f.runtime, {
            resourceRef: f.resourceRef,
            targetRootFolderId: rootC,
            files: [{ fileAssetId: f.id, token: "a".repeat(64) }],
            actorUserId: "admin",
          })
        ).rejects.toThrow("No file of this item");

        const nested = path.join(f.movies, "nested");
        mkdirSync(nested);
        const rootN = await roots.create({ domain: "movie", path: nested, label: "Nested" });
        await db
          .updateTable("representation_profiles")
          .set({ slots: JSON.stringify([slot(rootN)]) })
          .where("id", "=", f.profileId)
          .execute();
        const preview = await f.preview.rootMovePreview(f.resourceRef, rootN);
        expect(preview?.rows[0]?.warnings).toContain(ROOT_MOVE_WARNINGS.nested);
        expect(preview?.rows[0]?.status).toBe("needs_review");
        await expect(
          f.service.evidence.reviewRootMove(f.resourceRef, f.id, rootN)
        ).rejects.toThrow();
        expect((await tableCounts(db)).renames).toBe(0);
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses an occupied target and leaves both files untouched", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const occupied = path.join(f.archive, "Moved (2026)", "Moved (2026) - Bluray-1080p.mkv");
        mkdirSync(path.dirname(occupied), { recursive: true });
        writeFileSync(occupied, "someone else's bytes");
        const preview = await f.preview.rootMovePreview(f.resourceRef, f.rootB);
        expect(preview?.rows[0]?.status).toBe("needs_review");
        expect(preview?.rows[0]?.warnings.join(" ")).toContain("already exists on disk");
        await expect(
          f.service.evidence.reviewRootMove(f.resourceRef, f.id, f.rootB)
        ).rejects.toThrow();
        expect(readFileSync(occupied, "utf8")).toBe("someone else's bytes");
        expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
        expect((await tableCounts(db)).renames).toBe(0);
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses a file owned by an active torrent", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const torrentId = randomUUID();
        await db
          .insertInto("owned_torrents")
          .values({
            id: torrentId,
            client_id: "synthetic-client",
            hash: randomUUID(),
            name: "Synthetic seeding torrent",
            save_path: f.movies,
            category: null,
            tags: null,
            state: "seeding",
            progress: 1,
            tracker: null,
            ratio: null,
            seed_time_seconds: null,
            seed_contract: null,
            mediarr_ref: null,
            missing: 0,
            last_seen_at: nowIso(),
          })
          .execute();
        await db
          .insertInto("torrent_content")
          .values({
            id: randomUUID(),
            torrent_id: torrentId,
            rel_path: path.basename(f.source),
            abs_path: f.source,
            size_bytes: f.identity.sizeBytes,
            physical_file_id: null,
            missing: 0,
          })
          .execute();
        await expect(
          f.service.evidence.reviewRootMove(f.resourceRef, f.id, f.rootB)
        ).rejects.toThrow("active torrent");
        expect(existsSync(f.source)).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses a file shared with another item and an unbound legacy file", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const series = new SeriesRepository(db);
        const seriesId = await series.create({ title: "Sharing Series", year: 2026 });
        await series.addSeason(seriesId, 1);
        const episode = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1 });
        await series.mapFileToEpisodes(f.id, [episode]);
        await expect(
          f.service.evidence.reviewRootMove(f.resourceRef, f.id, f.rootB)
        ).rejects.toThrow();
        await db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", f.id).execute();
        await db
          .deleteFrom("movie_representation_files")
          .where("file_asset_id", "=", f.id)
          .execute();
        const preview = await f.preview.rootMovePreview(f.resourceRef, f.rootB);
        expect(preview?.rows[0]?.status).toBe("needs_review");
        expect(preview?.rows[0]?.warnings).toContain(ROOT_MOVE_WARNINGS.unbound);
        expect((await tableCounts(db)).renames).toBe(0);
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses an adult, foreign-domain, read-only or unregistered target root", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const roots = new RootFolderRepository(db);
        const adultRoot = await roots.create({ domain: "movie", path: f.adult, label: "Adult" });
        const seriesRoot = await roots.create({ domain: "series", path: f.series, label: "TV" });
        const outside = path.join(f.root, "outside");
        mkdirSync(outside);
        const unregistered = await roots.create({ domain: "movie", path: outside, label: "Out" });
        await expect(f.preview.rootMovePreview(f.resourceRef, adultRoot)).rejects.toThrow("adult");
        await expect(f.preview.rootMovePreview(f.resourceRef, seriesRoot)).rejects.toThrow(
          "another media domain"
        );
        await expect(f.preview.rootMovePreview(f.resourceRef, unregistered)).rejects.toThrow(
          "registered library root"
        );
        await expect(f.preview.rootMovePreview(f.resourceRef, "missing-root")).rejects.toThrow(
          "not found"
        );
        const readOnly = {
          ...f.runtime,
          workbench: {
            roots: () =>
              f.runtime.workbench
                .roots()
                .map((root) =>
                  root.id === "movies-archive" ? { ...root, writable: false } : root
                ),
          },
        } as typeof f.runtime;
        await expect(
          new RenamePreviewService(db, readOnly as Runtime).rootMovePreview(f.resourceRef, f.rootB)
        ).rejects.toThrow("registered library root");
        await expect(
          f.service.evidence.reviewRootMove(f.resourceRef, f.id, adultRoot)
        ).rejects.toThrow("adult");
        expect((await tableCounts(db)).renames).toBe(0);
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses drift between review and apply, and between admission and execution", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const review = await f.service.evidence.reviewRootMove(f.resourceRef, f.id, f.rootB);
        await db
          .updateTable("app_settings")
          .set({ value: "{MovieTitle} - drifted", updated_at: nowIso() })
          .where("key", "=", "naming.movieFile")
          .execute();
        await expect(
          f.service.prepare(f.resourceRef, f.id, review.token, null, false, undefined, f.rootB)
        ).rejects.toThrow("changed");
        expect(await tableCounts(db)).toEqual({ renames: 0, plans: 0, operations: 0, jobs: 0 });
        await db
          .updateTable("app_settings")
          .set({ value: "{MovieTitle} ({Year}) - {Quality}", updated_at: nowIso() })
          .where("key", "=", "naming.movieFile")
          .execute();
        const { review: current, planId } = await prepareMove(f);
        expect(current.token).toBe(review.token);
        const other = path.join(f.archive, "elsewhere");
        mkdirSync(other);
        await db
          .updateTable("root_folders")
          .set({ path: other })
          .where("id", "=", f.rootB)
          .execute();
        expect((await f.service.execute(planId)).status).toBe("needs_review");
        expect(readFileSync(f.source, "utf8")).toBe("synthetic root move bytes");
        expect(existsSync(current.files[0]!.targetPath)).toBe(false);
        expect(await representationRoot(db, f.representationId)).toBe(f.rootA);
      } finally {
        await ctx.cleanup();
      }
    });

    it("denies Observe before any review or journal", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const review = await f.service.evidence.reviewRootMove(f.resourceRef, f.id, f.rootB);
        f.deny();
        await expect(
          f.service.prepare(f.resourceRef, f.id, review.token, null, false, undefined, f.rootB)
        ).rejects.toMatchObject({ code: "EFFECT_DENIED" });
        await expect(
          queueRootMoveBatch(db, f.runtime, {
            resourceRef: f.resourceRef,
            targetRootFolderId: f.rootB,
            files: [{ fileAssetId: f.id, token: review.token }],
            actorUserId: "admin",
          })
        ).rejects.toMatchObject({ code: "EFFECT_DENIED" });
        expect(await tableCounts(db)).toEqual({ renames: 0, plans: 0, operations: 0, jobs: 0 });
        expect(existsSync(f.source)).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it("resumes an interrupted move and recovers a completed one without moving again", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const companion = f.source.replace(/\.mkv$/, ".en.srt");
        writeFileSync(companion, "Synthetic subtitle");
        const { review, planId } = await prepareMove(f);
        const crashed = new RenameOperationsService(db, f.runtime, {
          failpoint: { stepIndex: 1, when: "after-execute" },
        });
        expect((await crashed.execute(planId)).status).toBe("needs_review");
        expect(await representationRoot(db, f.representationId)).toBe(f.rootA);
        expect(existsSync(companion)).toBe(true);
        expect(await f.service.execute(planId, true)).toEqual({ planId, status: "completed" });
        expect(existsSync(companion)).toBe(false);
        expect(readFileSync(review.files[1]!.targetPath, "utf8")).toBe("Synthetic subtitle");
        expect(await representationRoot(db, f.representationId)).toBe(f.rootB);
        const restarted = new RenameOperationsService(db, f.runtime, {
          beforeMoveRename: async () => {
            throw new Error("Recovery must never move bytes");
          },
        });
        expect(await restarted.recover(planId)).toEqual({ planId, status: "completed" });
      } finally {
        await ctx.cleanup();
      }
    });

    it("admits an item all-or-nothing in one transaction and refuses partial or concurrent moves", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        const s = await seriesFixture(db, f);
        const [first, second] = s.files;
        // Only one of two ready files submitted: nothing is admitted.
        await expect(
          queueRootMoveBatch(db, f.runtime, {
            resourceRef: s.ref,
            targetRootFolderId: s.archiveRoot,
            files: await batchReviews(f, s.ref, s.archiveRoot, [first!.id]),
            actorUserId: "admin",
          })
        ).rejects.toThrow("every ready file");
        expect(await tableCounts(db)).toEqual({ renames: 0, plans: 0, operations: 0, jobs: 0 });
        // A stale token for the second file fails inside the transaction: the first rolls back too.
        const files = await batchReviews(f, s.ref, s.archiveRoot, [first!.id, second!.id]);
        await expect(
          queueRootMoveBatch(db, f.runtime, {
            resourceRef: s.ref,
            targetRootFolderId: s.archiveRoot,
            files: files.map((file) =>
              file.fileAssetId === second!.id ? { ...file, token: "f".repeat(64) } : file
            ),
            actorUserId: "admin",
          })
        ).rejects.toThrow();
        expect(await tableCounts(db)).toEqual({ renames: 0, plans: 0, operations: 0, jobs: 0 });
        // An occupied target for one file blocks the whole item.
        const preview = await f.preview.rootMovePreview(s.ref, s.archiveRoot);
        const blocker = preview!.rows.find((row) => row.fileAssetId === second!.id)!.proposedPath!;
        mkdirSync(path.dirname(blocker), { recursive: true });
        writeFileSync(blocker, "occupant");
        await expect(
          queueRootMoveBatch(db, f.runtime, {
            resourceRef: s.ref,
            targetRootFolderId: s.archiveRoot,
            files,
            actorUserId: "admin",
          })
        ).rejects.toThrow("need review");
        rmSync(blocker);
        expect(await tableCounts(db)).toEqual({ renames: 0, plans: 0, operations: 0, jobs: 0 });

        const result = await queueRootMoveBatch(db, f.runtime, {
          resourceRef: s.ref,
          targetRootFolderId: s.archiveRoot,
          files,
          actorUserId: "admin",
        });
        expect(result.queued).toHaveLength(2);
        expect(await tableCounts(db)).toMatchObject({ renames: 2, jobs: 2 });
        // While the move is outstanding, neither another move nor a plain rename is admitted.
        await expect(
          queueRootMoveBatch(db, f.runtime, {
            resourceRef: s.ref,
            targetRootFolderId: s.archiveRoot,
            files,
            actorUserId: "admin",
          })
        ).rejects.toThrow("outstanding");
        await expect(f.service.prepare(s.ref, first!.id, "a".repeat(64), null)).rejects.toThrow(
          "outstanding"
        );
        for (const queued of result.queued)
          expect((await f.service.execute(queued.planId)).status).toBe("completed");
        for (const file of s.files) {
          const asset = await db
            .selectFrom("file_assets")
            .select(["path", "inode"])
            .where("id", "=", file.id)
            .executeTakeFirstOrThrow();
          expect(isWithin(s.tvArchive, path.resolve(asset.path))).toBe(true);
          expect(asset.inode).toBe(file.inode);
          expect(
            (
              await db
                .selectFrom("episode_representations")
                .select("root_folder_id")
                .where("id", "=", file.repId)
                .executeTakeFirstOrThrow()
            ).root_folder_id
          ).toBe(s.archiveRoot);
        }
        expect((await f.preview.preview(s.ref))?.rows.map((row) => row.status)).toEqual([
          "unchanged",
          "unchanged",
        ]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("keeps a moved file reviewable when its representation is deferred", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db);
        // The representation also holds a missing file still recorded in the old root.
        const ghost = path.join(f.movies, "ghost.mkv");
        writeFileSync(ghost, "ghost");
        const missing = await insertFile(db, ghost, true);
        await new MovieRepresentationRepository(db).attachFile(f.representationId, missing.id);
        const { planId } = await prepareMove(f);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "completed" });
        expect(await representationRoot(db, f.representationId)).toBe(f.rootA);
        const event = await db
          .selectFrom("events")
          .select("payload")
          .where("type", "=", "library.renamed")
          .executeTakeFirstOrThrow();
        expect(JSON.parse(event.payload).rootMove.representationsDeferred).toEqual([
          f.representationId,
        ]);
        // Containment accepts the completed move's target root: no stranded needs_review.
        const rename = await f.preview.preview(f.resourceRef);
        expect(rename?.rows[0]).toMatchObject({ fileAssetId: f.id, status: "unchanged" });
        const again = await f.preview.rootMovePreview(f.resourceRef, f.rootB);
        expect(again?.rows[0]?.status).toBe("unchanged");
      } finally {
        await ctx.cleanup();
      }
    });
  });

import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  MovieRepresentationRepository,
  MovieRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  SeriesRepository,
  beginVideoRootOverride,
  settleVideoRootOverride,
} from "@mediarr/domain";
import {
  activateMovieRepresentation,
  activateSeriesRepresentation,
} from "./services/compatRepresentation.js";
import {
  ensureDefaultRepresentations,
  SERVARR_HD_UHD_PROFILE,
} from "./services/representations.js";
import { ensureDefaultPolicies } from "./services/policy.js";

const fixtureRoots = { movie: "/fixture/movies", series: "/fixture/series" };
const uhd = { slotKey: "2160p", label: "UHD" } as const;

for (const dialect of await testDialects()) {
  describe(`compat representation binding [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let tempDir: string;

    beforeEach(async () => {
      ctx = await dialect.create();
      tempDir = mkdtempSync(path.join(tmpdir(), "mediarr-compat-rep-binding-"));
    });

    afterEach(async () => {
      await ctx.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    });

    async function seedBuiltInProfiles() {
      await ensureDefaultRepresentations(ctx.handle.db, fixtureRoots);
      const profiles = new RepresentationProfileRepository(ctx.handle.db);
      const movie = (await profiles.list("movie")).find(
        (profile) => profile.name === SERVARR_HD_UHD_PROFILE
      );
      const series = (await profiles.list("series")).find(
        (profile) => profile.name === SERVARR_HD_UHD_PROFILE
      );
      expect(movie).toBeDefined();
      expect(series).toBeDefined();
      return { movie: movie!, series: series! };
    }

    it("inherits a Series item override for newly discovered episodes and refuses activation while it is moving", async () => {
      const profiles = await seedBuiltInProfiles(),
        db = ctx.handle.db;
      const seriesId = await new SeriesRepository(db).create({
        title: "Override series",
        year: 2026,
      });
      await db
        .updateTable("series")
        .set({ representation_profile_id: profiles.series.id })
        .where("identity_id", "=", seriesId)
        .execute();
      const root = await new RootFolderRepository(db).create({
        domain: "series",
        path: "/fixture/custom-series",
        label: "Item root",
      });
      await beginVideoRootOverride(
        db,
        { domain: "series", id: seriesId },
        {
          slotKey: "2160p",
          rootFolderId: root,
          expectedRevision: 0,
          pendingMoveToken: "c".repeat(64),
        }
      );
      await expect(activateSeriesRepresentation(db, seriesId, uhd)).rejects.toThrow("PENDING");
      await settleVideoRootOverride(
        db,
        { domain: "series", id: seriesId },
        "2160p",
        "c".repeat(64)
      );
      const episode = await addEpisode(seriesId, 1);
      await activateSeriesRepresentation(db, seriesId, uhd);
      expect(
        await db
          .selectFrom("episode_representations")
          .select(["root_folder_id", "slot_key"])
          .where("episode_identity_id", "=", episode)
          .executeTakeFirst()
      ).toMatchObject({ slot_key: "2160p", root_folder_id: root });
      const later = await new SeriesRepository(db).addEpisode(seriesId, {
        seasonNumber: 1,
        episodeNumber: 2,
        title: "Later episode",
      });
      await activateSeriesRepresentation(db, seriesId, uhd);
      expect(
        await db
          .selectFrom("episode_representations")
          .select("root_folder_id")
          .where("episode_identity_id", "=", later)
          .executeTakeFirst()
      ).toMatchObject({ root_folder_id: root });
      expect(
        (await new RepresentationProfileRepository(db).get(profiles.series.id))!.slots.find(
          (slot) => slot.key === "2160p"
        )!.rootFolderId
      ).not.toBe(root);
    });

    async function addEpisode(seriesId: string, episodeNumber: number) {
      const series = new SeriesRepository(ctx.handle.db);
      await series.addSeason(seriesId, 1);
      return series.addEpisode(seriesId, {
        seasonNumber: 1,
        episodeNumber,
        title: `Episode ${episodeNumber}`,
      });
    }

    async function addMediaAsset(pathName: string, bytes: Buffer) {
      writeFileSync(pathName, bytes);
      const id = randomUUID();
      const now = nowIso();
      await ctx.handle.db
        .insertInto("file_assets")
        .values({
          id,
          path: pathName,
          size_bytes: bytes.byteLength,
          mtime: now,
          media_info: null,
          discovered_at: now,
          verified_at: now,
          missing_since: null,
          created_at: now,
          updated_at: now,
          device_id: "compat-fixture-device",
          inode: id,
          link_count: 1,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      return id;
    }

    it("binds newly activated Movie and Series rows to their assigned built-in slots", async () => {
      const profiles = await seedBuiltInProfiles();
      const movieId = await new MovieRepository(ctx.handle.db).create({ title: "New movie" });
      const seriesId = await new SeriesRepository(ctx.handle.db).create({ title: "New series" });
      const episodeId = await addEpisode(seriesId, 1);

      await activateMovieRepresentation(ctx.handle.db, movieId, uhd);
      await activateSeriesRepresentation(ctx.handle.db, seriesId, uhd);

      const assignedMovie = await ctx.handle.db
        .selectFrom("movies")
        .select("representation_profile_id")
        .where("identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      const movieSlot = profiles.movie.slots.find((slot) => slot.key === uhd.slotKey)!;
      expect(assignedMovie.representation_profile_id).toBe(profiles.movie.id);
      expect(movieSlot.rootFolderId).toBeTruthy();
      const edition = await ctx.handle.db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      const movieRep = await ctx.handle.db
        .selectFrom("movie_representations")
        .selectAll()
        .where("edition_id", "=", edition.id)
        .where("slot_key", "=", uhd.slotKey)
        .executeTakeFirstOrThrow();
      expect(movieRep).toMatchObject({
        root_folder_id: movieSlot.rootFolderId,
        quality_profile_id: movieSlot.qualityProfileId,
        monitored: 1,
      });

      const assignedSeries = await ctx.handle.db
        .selectFrom("series")
        .select("representation_profile_id")
        .where("identity_id", "=", seriesId)
        .executeTakeFirstOrThrow();
      const seriesSlot = profiles.series.slots.find((slot) => slot.key === uhd.slotKey)!;
      expect(assignedSeries.representation_profile_id).toBe(profiles.series.id);
      expect(seriesSlot.rootFolderId).toBeTruthy();
      const episodeRep = await ctx.handle.db
        .selectFrom("episode_representations")
        .selectAll()
        .where("episode_identity_id", "=", episodeId)
        .where("slot_key", "=", uhd.slotKey)
        .executeTakeFirstOrThrow();
      expect(episodeRep).toMatchObject({
        root_folder_id: seriesSlot.rootFolderId,
        quality_profile_id: seriesSlot.qualityProfileId,
        monitored: 1,
      });
    });

    it("uses a compatible explicitly assigned custom profile and its quality and root bindings", async () => {
      await seedBuiltInProfiles();
      await ensureDefaultPolicies(ctx.handle.db);
      const db = ctx.handle.db;
      const qualityProfileId = (
        await db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow()
      ).id;
      const roots = new RootFolderRepository(db);
      const movieRootId = await roots.create({
        domain: "movie",
        path: "/custom/movies",
        label: "Custom movies",
      });
      const seriesRootId = await roots.create({
        domain: "series",
        path: "/custom/series",
        label: "Custom series",
      });
      const profiles = new RepresentationProfileRepository(db);
      const movieProfileId = await profiles.create({
        name: "Movie explicit UHD",
        domain: "movie",
        slots: [
          {
            key: uhd.slotKey,
            label: "Explicit movie UHD",
            qualityProfileId,
            rootFolderId: movieRootId,
            clientTag: "custom-movie-uhd",
            required: true,
          },
        ],
      });
      const seriesProfileId = await profiles.create({
        name: "Series explicit UHD",
        domain: "series",
        slots: [
          {
            key: uhd.slotKey,
            label: "Explicit series UHD",
            qualityProfileId,
            rootFolderId: seriesRootId,
            clientTag: "custom-series-uhd",
            required: true,
          },
        ],
      });
      const movieId = await new MovieRepository(db).create({
        title: "Custom profile movie",
        representationProfileId: movieProfileId,
      });
      const seriesId = await new SeriesRepository(db).create({
        title: "Custom profile series",
        representationProfileId: seriesProfileId,
      });
      const episodeId = await addEpisode(seriesId, 1);

      await activateMovieRepresentation(db, movieId, uhd);
      await activateSeriesRepresentation(db, seriesId, uhd);

      const movieEdition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      const movieRep = await db
        .selectFrom("movie_representations")
        .selectAll()
        .where("edition_id", "=", movieEdition.id)
        .where("slot_key", "=", uhd.slotKey)
        .executeTakeFirstOrThrow();
      const seriesRep = await db
        .selectFrom("episode_representations")
        .selectAll()
        .where("episode_identity_id", "=", episodeId)
        .where("slot_key", "=", uhd.slotKey)
        .executeTakeFirstOrThrow();

      expect(movieRep).toMatchObject({
        root_folder_id: movieRootId,
        quality_profile_id: qualityProfileId,
      });
      expect(seriesRep).toMatchObject({
        root_folder_id: seriesRootId,
        quality_profile_id: qualityProfileId,
      });
      expect(
        (
          await db
            .selectFrom("movies")
            .select("representation_profile_id")
            .where("identity_id", "=", movieId)
            .executeTakeFirstOrThrow()
        ).representation_profile_id
      ).toBe(movieProfileId);
      expect(
        (
          await db
            .selectFrom("series")
            .select("representation_profile_id")
            .where("identity_id", "=", seriesId)
            .executeTakeFirstOrThrow()
        ).representation_profile_id
      ).toBe(seriesProfileId);
    });

    it("rejects a missing custom slot without changing assignment or creating a row", async () => {
      await seedBuiltInProfiles();
      const db = ctx.handle.db;
      const roots = new RootFolderRepository(db);
      const rootFolderId = await roots.create({
        domain: "movie",
        path: "/custom/hd-only",
        label: "Custom HD only",
      });
      const profileId = await new RepresentationProfileRepository(db).create({
        name: "HD only",
        domain: "movie",
        slots: [
          {
            key: "1080p",
            label: "HD",
            qualityProfileId: null,
            rootFolderId,
            clientTag: null,
            required: true,
          },
        ],
      });
      const movieId = await new MovieRepository(db).create({
        title: "Missing custom slot",
        representationProfileId: profileId,
      });

      await expect(activateMovieRepresentation(db, movieId, uhd)).rejects.toMatchObject({
        statusCode: 409,
      });

      const movie = await db
        .selectFrom("movies")
        .select("representation_profile_id")
        .where("identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      const edition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      expect(movie.representation_profile_id).toBe(profileId);
      expect(
        await db
          .selectFrom("movie_representations")
          .select("id")
          .where("edition_id", "=", edition.id)
          .execute()
      ).toEqual([]);
    });

    it("rolls back a whole Series activation when a later episode has mismatched bindings", async () => {
      const profiles = await seedBuiltInProfiles();
      const db = ctx.handle.db;
      const seriesId = await new SeriesRepository(db).create({ title: "Late mismatch" });
      const firstEpisodeId = await addEpisode(seriesId, 1);
      const secondEpisodeId = await new SeriesRepository(db).addEpisode(seriesId, {
        seasonNumber: 1,
        episodeNumber: 2,
        title: "Episode 2",
      });
      const slot = profiles.series.slots.find((candidate) => candidate.key === uhd.slotKey)!;
      const wrongRootId = await new RootFolderRepository(db).create({
        domain: "series",
        path: "/fixture/other-series-root",
        label: "Other series root",
      });
      const reps = new EpisodeRepresentationRepository(db);
      const existingId = await reps.ensureSlot({
        episodeIdentityId: secondEpisodeId,
        slotKey: uhd.slotKey,
        qualityProfileId: slot.qualityProfileId,
        rootFolderId: wrongRootId,
        monitored: false,
      });
      const bytes = Buffer.from("keep this existing episode file intact");
      const mediaPath = path.join(tempDir, "existing-episode.mkv");
      const fileAssetId = await addMediaAsset(mediaPath, bytes);
      await db
        .insertInto("episode_file_mappings")
        .values({ episode_identity_id: secondEpisodeId, file_asset_id: fileAssetId })
        .execute();
      await reps.attachFile(existingId, fileAssetId, "filled");
      const before = await db
        .selectFrom("episode_representations")
        .selectAll()
        .where("id", "=", existingId)
        .executeTakeFirstOrThrow();
      const filesBefore = await db
        .selectFrom("episode_representation_files")
        .selectAll()
        .where("representation_id", "=", existingId)
        .execute();

      await expect(activateSeriesRepresentation(db, seriesId, uhd)).rejects.toMatchObject({
        statusCode: 409,
      });

      const assigned = await db
        .selectFrom("series")
        .select("representation_profile_id")
        .where("identity_id", "=", seriesId)
        .executeTakeFirstOrThrow();
      expect(assigned.representation_profile_id).toBeNull();
      expect(
        await db
          .selectFrom("episode_representations")
          .select("id")
          .where("episode_identity_id", "=", firstEpisodeId)
          .where("slot_key", "=", uhd.slotKey)
          .execute()
      ).toEqual([]);
      expect(
        await db
          .selectFrom("episode_representations")
          .selectAll()
          .where("id", "=", existingId)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
      expect(
        await db
          .selectFrom("episode_representation_files")
          .selectAll()
          .where("representation_id", "=", existingId)
          .execute()
      ).toEqual(filesBefore);
      expect(readFileSync(mediaPath)).toEqual(bytes);
    });

    it("remonitors an already compatible Movie row without replacing its ID or file mapping", async () => {
      const profiles = await seedBuiltInProfiles();
      const db = ctx.handle.db;
      const movieProfile = profiles.movie;
      const slot = movieProfile.slots.find((candidate) => candidate.key === uhd.slotKey)!;
      const movieId = await new MovieRepository(db).create({
        title: "Preserve filled row",
        representationProfileId: movieProfile.id,
      });
      const edition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      const reps = new MovieRepresentationRepository(db);
      const repId = await reps.ensureSlot({
        editionId: edition.id,
        slotKey: uhd.slotKey,
        qualityProfileId: slot.qualityProfileId,
        rootFolderId: slot.rootFolderId,
        monitored: false,
      });
      const bytes = Buffer.from("existing movie file bytes must survive");
      const mediaPath = path.join(tempDir, "existing-movie.mkv");
      const fileAssetId = await addMediaAsset(mediaPath, bytes);
      await reps.attachFile(repId, fileAssetId, "filled");
      const filesBefore = await db
        .selectFrom("movie_representation_files")
        .selectAll()
        .where("representation_id", "=", repId)
        .execute();

      await activateMovieRepresentation(db, movieId, uhd);

      const after = await db
        .selectFrom("movie_representations")
        .selectAll()
        .where("edition_id", "=", edition.id)
        .where("slot_key", "=", uhd.slotKey)
        .executeTakeFirstOrThrow();
      expect(after).toMatchObject({
        id: repId,
        root_folder_id: slot.rootFolderId,
        quality_profile_id: slot.qualityProfileId,
        monitored: 1,
        status: "filled",
      });
      expect(
        await db
          .selectFrom("movie_representation_files")
          .selectAll()
          .where("representation_id", "=", repId)
          .execute()
      ).toEqual(filesBefore);
      expect(readFileSync(mediaPath)).toEqual(bytes);
    });

    it("returns typed failures for missing targets and missing built-in setup without partial rows", async () => {
      const db = ctx.handle.db;
      await expect(activateMovieRepresentation(db, randomUUID(), uhd)).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(activateSeriesRepresentation(db, randomUUID(), uhd)).rejects.toMatchObject({
        statusCode: 404,
      });

      const movies = new MovieRepository(db);
      const movieId = await movies.create({ title: "No built-in profile" });
      const seriesId = await new SeriesRepository(db).create({ title: "No built-in profile" });
      const episodeId = await addEpisode(seriesId, 1);
      await expect(activateMovieRepresentation(db, movieId, uhd)).rejects.toMatchObject({
        statusCode: 409,
      });
      await expect(activateSeriesRepresentation(db, seriesId, uhd)).rejects.toMatchObject({
        statusCode: 409,
      });

      const edition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      expect(
        await db
          .selectFrom("movie_representations")
          .select("id")
          .where("edition_id", "=", edition.id)
          .execute()
      ).toEqual([]);
      expect(
        await db
          .selectFrom("episode_representations")
          .select("id")
          .where("episode_identity_id", "=", episodeId)
          .execute()
      ).toEqual([]);

      const editionToDelete = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      await db.deleteFrom("movie_editions").where("id", "=", editionToDelete.id).execute();
      await seedBuiltInProfiles();
      await expect(activateMovieRepresentation(db, movieId, uhd)).rejects.toMatchObject({
        statusCode: 404,
      });
    });
  });
}

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MetadataRepository, MovieRepository, SeriesRepository, IdentityRepository, bindTmdbEpisodeOrderIdentity } from "@mediarr/domain";
import { randomUUID } from "node:crypto";
import { nowIso } from "@mediarr/database";
import { ClientRouter, AdapterRegistry } from "@mediarr/download-clients";
import { SearchPlanner } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { loadDurationFacts } from "./duration-facts.js";
import { AcquisitionOrchestrator } from "./orchestrator.js";

for (const dialect of await testDialects())
  describe(`duration/policy persistence [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    const policy: DecisionPolicy = {
      profileId: "duration-test",
      allowedQualities: ["WEBDL-1080p"],
      cutoff: "WEBDL-1080p",
      upgradesAllowed: true,
      minFormatScore: 0,
      cutoffFormatScore: null,
      formatScores: {},
      formats: [],
      minimumSeeders: 0,
      sizeLimits: { "WEBDL-1080p": { unit: "MiB/min", min: 10, max: 100 } },
      delay: {
        preferredProtocol: "either",
        torrentDelayMinutes: 0,
        usenetDelayMinutes: 0,
        bypassAboveFormatScore: null,
      },
    };
    function orchestrator() {
      const db = ctx.handle.db;
      return new AcquisitionOrchestrator({
        db,
        acquisitionCapability: async () => null,
        filesystemWriteCapability: async () => null,
        planner: new SearchPlanner(db, () => {
          throw new Error("No network in duration fixture");
        }),
        clientRouter: new ClientRouter(db, new AdapterRegistry()),
        events: new EventLog(db),
        resolveDownloadOutputPath: async () => null,
        libraryRoots: { movie: "/fixture/movies", series: "/fixture/series" },
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
      });
    }
    describe("duration metadata acquisition bridge", () => {
      it("FS106 maps runtime by provider numbering without borrowing aired coverage or identity", async () => {
        const db = ctx.handle.db, repo = new SeriesRepository(db);
        const id = await repo.create({ title: "DVD runtime" }); await repo.addSeason(id, 1);
        await new IdentityRepository(db).setExternalAlias(id, { provider: "tmdb", namespace: "series", value: "123" });
        const first = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 1, absoluteNumber: 10, airDate: "2026-01-01" });
        const second = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 2 });
        for (const [index, episodeId] of [first,second].entries()) {
          await bindTmdbEpisodeOrderIdentity(db, { seriesId: id, episodeId, tmdbSeriesId: "123", providerEpisodeId: String(101+index), season: 1, episode: index+1 }, async () => undefined);
          await repo.refreshEpisodeMetadata(episodeId, { title: null, airDate: null, runtime: index === 0 ? 41 : 52 }, `123/1:${index+1}`);
        }
        expect(await repo.recordSeasonCoverage(id, 1, [1,2], 2, "123/1")).toBe(true);
        await db.insertInto("series_episode_order_selections").values({ series_identity_id: id, kind: "dvd", provider: "tmdb", provider_order_id: "dvd", provider_series_id: "123", revision: randomUUID(), catalog_revision: "fixture", provider_revision: "fixture", selected_by: null, updated_at: nowIso() }).execute();
        await db.insertInto("series_episode_order_members").values([first,second].map((episodeId,index) => ({ series_identity_id: id, episode_identity_id: episodeId, provider_episode_id: String(101+index), canonical_season: 1, canonical_episode: index+1, ordered_season: 1, ordered_episode: 2-index, absolute_number: null }))).execute();
        const facts = await loadDurationFacts(db, { seriesId: id });
        expect(facts.episodes?.find(episode => episode.episode === 2)).toEqual({ season: 1, episode: 2, runtime: expect.objectContaining({ identityId: first, minutes: 41 }) });
        expect(facts.seasons).toEqual([]);
        await db.updateTable("series_episode_order_members").set({ ordered_season: null, absolute_number: 2 }).where("episode_identity_id", "=", first).execute();
        await expect(loadDurationFacts(db, { seriesId: id })).rejects.toThrow(/renewed review/);
      });
      it("preserves manual runtime and provenance through provider refresh, including missing values", async () => {
        const repo = new SeriesRepository(ctx.handle.db);
        const metadata = new MetadataRepository(ctx.handle.db);
        const id = await repo.create({ title: "Runtime Show" });
        const ep = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 1 });
        await repo.refreshEpisodeMetadata(
          ep,
          { title: "Pilot", airDate: null, runtime: 43 },
          "123/1:1"
        );
        expect(
          (await loadDurationFacts(ctx.handle.db, { seriesId: id })).episodes?.[0]?.runtime
        ).toMatchObject({
          minutes: 43,
          sourceProvider: "tmdb",
          sourceId: "123/1:1",
          identityId: ep,
        });
        await metadata.setField(ep, "runtime", 49, { provider: "manual" });
        await repo.refreshEpisodeMetadata(
          ep,
          { title: "Pilot", airDate: null, runtime: 44 },
          "123/1:1"
        );
        await repo.refreshEpisodeMetadata(
          ep,
          { title: null, airDate: null, runtime: null },
          "123/1:1"
        );
        expect(await metadata.getField(ep, "runtime")).toMatchObject({
          value: 49,
          locked: true,
          sourceProvider: "manual",
        });
        expect(await metadata.getCandidates(ep, "runtime")).toContainEqual(
          expect.objectContaining({ value: 44, sourceProvider: "tmdb" })
        );
      });
      it("stores the episode summary and keeps it when a refresh has none (FS093)", async () => {
        const repo = new SeriesRepository(ctx.handle.db);
        const metadata = new MetadataRepository(ctx.handle.db);
        const id = await repo.create({ title: "Summary Show" });
        const ep = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 1 });
        await repo.refreshEpisodeMetadata(ep, { title: "Pilot", airDate: null, overview: "  Two strangers meet.  " }, "9/1:1");
        await repo.refreshEpisodeMetadata(ep, { title: null, airDate: null, overview: null }, "9/1:1");
        expect(await metadata.getField(ep, "overview")).toMatchObject({ value: "Two strangers meet.", sourceProvider: "tmdb" });
      });
      it("resolves episode and season facts including unmonitored episodes, only for per-minute policy", async () => {
        const repo = new SeriesRepository(ctx.handle.db);
        const id = await repo.create({ title: "Runtime Show" });
        await repo.addSeason(id, 1);
        const first = await repo.addEpisode(id, {
          seasonNumber: 1,
          episodeNumber: 1,
          absoluteNumber: 1,
          airDate: "2026-01-01",
        });
        const second = await repo.addEpisode(id, {
          seasonNumber: 1,
          episodeNumber: 2,
          monitored: false,
        });
        await repo.refreshEpisodeMetadata(
          first,
          { title: null, airDate: null, runtime: 41 },
          "123/1:1"
        );
        await repo.refreshEpisodeMetadata(
          second,
          { title: null, airDate: null, runtime: 55 },
          "123/1:2"
        );
        expect(await repo.recordSeasonCoverage(id, 1, [2, 1], 2, "123/1")).toBe(true);
        const resolved = await orchestrator().resolveTarget(`episode:${first}`, null, policy);
        expect(resolved?.target.durationFacts?.episodes).toHaveLength(2);
        expect(resolved?.target.durationFacts?.episodes?.[1]?.runtime?.minutes).toBe(55);
        expect(resolved?.target.durationFacts?.seasons).toEqual([
          expect.objectContaining({
            season: 1,
            episodes: [1, 2],
            sourceProvider: "tmdb",
            sourceId: "123/1",
          }),
        ]);
        expect(
          (await orchestrator().resolveTarget(`season:${id}:1`, null, policy))?.target.durationFacts
        ).toEqual(resolved?.target.durationFacts);
        expect(
          (
            await orchestrator().resolveTarget(`episode:${first}`, null, {
              ...policy,
              sizeLimits: {},
            })
          )?.target.durationFacts
        ).toBeUndefined();
        await repo.invalidateSeasonCoverage(id, 1);
        expect((await loadDurationFacts(ctx.handle.db, { seriesId: id })).seasons).toEqual([]);
        expect(await repo.recordSeasonCoverage(id, 1, [1], 2, "123/1")).toBe(false);
        expect(await repo.recordSeasonCoverage(id, 1, [1, 1], 2, "123/1")).toBe(false);
        expect(await repo.recordSeasonCoverage(id, 1, [], 0, "123/1")).toBe(false);
        const metadata = new MetadataRepository(ctx.handle.db);
        await metadata.setField(id, "seasonCoverage:1", [1, 2], { provider: "manual" });
        await repo.invalidateSeasonCoverage(id, 1);
        expect(
          (await loadDurationFacts(ctx.handle.db, { seriesId: id })).seasons?.[0]?.sourceProvider
        ).toBe("manual");
        await metadata.markStale(id);
        await repo.recordSeasonCoverage(id, 1, [1, 2], 2, "123/1");
        expect((await loadDurationFacts(ctx.handle.db, { seriesId: id })).seasons).toEqual([]);
        expect(await metadata.getField(id, "seasonCoverage:1")).toMatchObject({
          locked: true,
          stale: true,
          sourceProvider: "manual",
        });
      });
      it("rejects malformed, stale and nonpositive facts and incomplete local coverage", async () => {
        const metadata = new MetadataRepository(ctx.handle.db);
        const movie = await new MovieRepository(ctx.handle.db).create({
          title: "Runtime Movie",
          year: 2026,
        });
        await metadata.setField(movie, "runtime", 97, { provider: "tmdb", sourceId: "123" });
        expect(
          (await orchestrator().resolveTarget(`movie:${movie}`, null, policy))?.target.durationFacts
            ?.movie
        ).toMatchObject({ minutes: 97, sourceId: "123" });
        for (const value of ["broken-json", "0", "-1", '"97"', "1e400"]) {
          await ctx.handle.db
            .updateTable("metadata_fields")
            .set({ value })
            .where("identity_id", "=", movie)
            .execute();
          expect(await loadDurationFacts(ctx.handle.db, { movieId: movie })).toEqual({});
        }
        await metadata.setField(movie, "runtime", 97, { provider: "tmdb" });
        await metadata.markStale(movie);
        expect(await loadDurationFacts(ctx.handle.db, { movieId: movie })).toEqual({});
        const repo = new SeriesRepository(ctx.handle.db);
        const series = await repo.create({ title: "Incomplete" });
        await repo.addEpisode(series, { seasonNumber: 1, episodeNumber: 1 });
        await repo.recordSeasonCoverage(series, 1, [1, 2], 2, "123/1");
        expect((await loadDurationFacts(ctx.handle.db, { seriesId: series })).seasons).toEqual([]);
      });
    });
  });

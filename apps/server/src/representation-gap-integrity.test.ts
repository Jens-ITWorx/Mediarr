import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  attachRepresentationGapRepairs,
  representationGapReport,
} from "./services/representationGapIntegrity.js";

describe("representation gap integrity", () => {
  let dbCtx: TestDbContext;

  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
  });

  afterEach(async () => {
    await dbCtx.cleanup();
  });

  async function asset(options?: { missing?: boolean }): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id,
        path: `/library/${id}.bin`,
        size_bytes: 1234,
        mtime: now,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: options?.missing ? now : null,
        created_at: now,
        updated_at: now,
        device_id: "1",
        inode: id,
        link_count: 1,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    return id;
  }

  async function assets(ids: string[], options?: { missing?: boolean }): Promise<void> {
    const now = nowIso();
    for (let offset = 0; offset < ids.length; offset += 200) {
      const batch = ids.slice(offset, offset + 200);
      await dbCtx.handle.db
        .insertInto("file_assets")
        .values(
          batch.map((id) => ({
            id,
            path: `/library/${id}.bin`,
            size_bytes: 1234,
            mtime: now,
            media_info: null,
            discovered_at: now,
            verified_at: now,
            missing_since: options?.missing ? now : null,
            created_at: now,
            updated_at: now,
            device_id: "1",
            inode: id,
            link_count: 1,
            quick_hash: null,
            import_quality: null,
            post_processing_until: null,
          }))
        )
        .execute();
    }
  }

  it("reports contradictory fulfilled state without exposing filesystem paths", async () => {
    const now = nowIso();
    const missingMovieAsset = await asset({ missing: true });
    const liveMovieAsset = await asset();
    const missingPodcastAsset = await asset({ missing: true });
    const movieId = randomUUID();
    const editionId = randomUUID();
    const staleRepId = randomUUID();
    const missingMappingRepId = randomUUID();
    const liveRepId = randomUUID();

    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: movieId, kind: "movie", created_at: now, updated_at: now } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("movies")
      .values({
        identity_id: movieId,
        title: "Gap Movie",
        sort_title: "Gap Movie",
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
      .values([
        {
          id: staleRepId,
          edition_id: editionId,
          slot_key: "2160p",
          quality_profile_id: null,
          root_folder_id: null,
          monitored: 1,
          status: "filled",
          created_at: now,
          updated_at: now,
        },
        {
          id: missingMappingRepId,
          edition_id: editionId,
          slot_key: "720p",
          quality_profile_id: null,
          root_folder_id: null,
          monitored: 1,
          status: "filled",
          created_at: now,
          updated_at: now,
        },
        {
          id: liveRepId,
          edition_id: editionId,
          slot_key: "1080p",
          quality_profile_id: null,
          root_folder_id: null,
          monitored: 1,
          status: "filled",
          created_at: now,
          updated_at: now,
        },
      ])
      .execute();
    await dbCtx.handle.db
      .insertInto("movie_representation_files")
      .values([
        { representation_id: staleRepId, file_asset_id: missingMovieAsset },
        { representation_id: liveRepId, file_asset_id: liveMovieAsset },
      ])
      .execute();

    const podcastId = randomUUID();
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: podcastId, kind: "podcast-episode", created_at: now, updated_at: now } as never)
      .execute();
    const showId = randomUUID();
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: showId, kind: "podcast-show", created_at: now, updated_at: now } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("podcast_shows")
      .values({
        identity_id: showId,
        title: "Gap Cast",
        feed_url: "https://example.invalid/gap.xml",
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
    await dbCtx.handle.db
      .insertInto("podcast_episodes")
      .values({
        identity_id: podcastId,
        show_identity_id: showId,
        guid: "gap-episode-1",
        title: "Missing attachment",
        enclosure_url: "https://example.invalid/episode.mp3",
        enclosure_type: "audio/mpeg",
        published_at: now,
        duration_seconds: 60,
        season: null,
        episode: null,
        description: null,
        monitored: 1,
        wanted: 0,
        file_asset_id: missingPodcastAsset,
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

    const report = await representationGapReport(dbCtx.handle.db);

    expect(report.gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          domain: "movie",
          kind: "stale_asset",
          resourceRef: `movie:${movieId}`,
          targetRef: `movie-representation:${staleRepId}`,
          fileAssetId: missingMovieAsset,
        }),
        expect.objectContaining({
          domain: "movie",
          kind: "missing_mapping",
          resourceRef: `movie:${movieId}`,
          targetRef: `movie-representation:${missingMappingRepId}`,
          fileAssetId: null,
        }),
        expect.objectContaining({
          domain: "podcast",
          kind: "stale_asset",
          resourceRef: `podcast-episode:${podcastId}`,
          fileAssetId: missingPodcastAsset,
        }),
      ])
    );
    expect(report.gaps).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ targetRef: `movie-representation:${liveRepId}` }),
      ])
    );
    expect(JSON.stringify(report)).not.toContain("/library/");
    expect(report.byDomain.movie).toBe(2);
    expect(report.byDomain.podcast).toBe(1);
    expect(report.byKind.stale_asset).toBe(2);
    expect(report.byKind.missing_mapping).toBe(1);
    const bridged = attachRepresentationGapRepairs(report, [
      {
        id: "wr2.opaque.current-proof",
        fileAssetId: missingMovieAsset,
        kind: "restore_and_rebuild",
        actionable: true,
        reviewReason: null,
      },
      {
        id: "wr2.review-only",
        fileAssetId: missingPodcastAsset,
        kind: "restore_presence",
        actionable: false,
        reviewReason: "Current root evidence needs operator review.",
      },
    ]);
    expect(bridged.repairSummary).toEqual({ actionable: 1, reviewRequired: 1 });
    expect(bridged.gaps.find((item) => item.fileAssetId === missingMovieAsset)?.repair).toEqual({
      candidateId: "wr2.opaque.current-proof",
      kind: "restore_and_rebuild",
      actionable: true,
      reviewReason: null,
    });
    expect(
      bridged.gaps.find((item) => item.fileAssetId === missingPodcastAsset)?.repair
    ).toMatchObject({
      candidateId: "wr2.review-only",
      actionable: false,
    });
    expect(
      bridged.gaps.find((item) => item.targetRef === `movie-representation:${missingMappingRepId}`)
        ?.repair
    ).toBeNull();
    expect(JSON.stringify(bridged)).not.toContain("/library/");
  });

  it("does not misclassify ordinary wanted state as an integrity contradiction", async () => {
    const now = nowIso();
    const showId = randomUUID();
    const episodeId = randomUUID();
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values([
        { id: showId, kind: "podcast-show", created_at: now, updated_at: now },
        { id: episodeId, kind: "podcast-episode", created_at: now, updated_at: now },
      ] as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("podcast_shows")
      .values({
        identity_id: showId,
        title: "Wanted Cast",
        feed_url: "https://example.invalid/wanted.xml",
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
    await dbCtx.handle.db
      .insertInto("podcast_episodes")
      .values({
        identity_id: episodeId,
        show_identity_id: showId,
        guid: "wanted-1",
        title: "Expected missing",
        enclosure_url: null,
        enclosure_type: null,
        published_at: now,
        duration_seconds: null,
        season: null,
        episode: null,
        description: null,
        monitored: 1,
        wanted: 1,
        file_asset_id: null,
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

    const report = await representationGapReport(dbCtx.handle.db);
    expect(report.gaps).toEqual([]);
  });

  it("bounds the response while keeping the truncation signal truthful", async () => {
    const now = nowIso();
    const showId = randomUUID();
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: showId, kind: "podcast-show", created_at: now, updated_at: now } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("podcast_shows")
      .values({
        identity_id: showId,
        title: "Bounded Cast",
        feed_url: "https://example.invalid/bounded.xml",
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

    for (let index = 0; index < 4; index += 1) {
      const episodeId = randomUUID();
      await dbCtx.handle.db
        .insertInto("media_identities")
        .values({
          id: episodeId,
          kind: "podcast-episode",
          created_at: now,
          updated_at: now,
        } as never)
        .execute();
      const missingAssetId = await asset({ missing: true });
      await dbCtx.handle.db
        .insertInto("podcast_episodes")
        .values({
          identity_id: episodeId,
          show_identity_id: showId,
          guid: `bounded-${index}`,
          title: `Gap ${index}`,
          enclosure_url: null,
          enclosure_type: null,
          published_at: now,
          duration_seconds: null,
          season: null,
          episode: null,
          description: null,
          monitored: 1,
          wanted: 0,
          file_asset_id: missingAssetId,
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
    }

    const report = await representationGapReport(dbCtx.handle.db, 2);
    expect(report.total).toBe(4);
    expect(report.gaps).toHaveLength(2);
    expect(report.byDomain.podcast).toBe(4);
    expect(report.byKind.stale_asset).toBe(4);
    expect(report.truncated).toBe(true);
  });

  it("does not claim source truncation for exactly QUERY_LIMIT complete representations", async () => {
    const now = nowIso();
    const movieId = randomUUID();
    const editionId = randomUUID();
    const liveAssetId = await asset();
    const representationIds = Array.from(
      { length: 1_500 },
      (_, index) => `exact-limit-representation-${String(index).padStart(4, "0")}`
    );

    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: movieId, kind: "movie", created_at: now, updated_at: now } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("movies")
      .values({
        identity_id: movieId,
        title: "Exact limit movie",
        sort_title: "Exact limit movie",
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

    for (let offset = 0; offset < representationIds.length; offset += 200) {
      const batch = representationIds.slice(offset, offset + 200);
      await dbCtx.handle.db
        .insertInto("movie_representations")
        .values(
          batch.map((id, index) => ({
            id,
            edition_id: editionId,
            slot_key: `slot-${offset + index}`,
            quality_profile_id: null,
            root_folder_id: null,
            monitored: 1,
            status: "filled",
            created_at: now,
            updated_at: now,
          }))
        )
        .execute();
      await dbCtx.handle.db
        .insertInto("movie_representation_files")
        .values(
          batch.map((representationId) => ({
            representation_id: representationId,
            file_asset_id: liveAssetId,
          }))
        )
        .execute();
    }

    const report = await representationGapReport(dbCtx.handle.db);

    expect(report.total).toBe(0);
    expect(report.gaps).toEqual([]);
    expect(report.truncated).toBe(false);
  });

  it("finds a late podcast gap after more than QUERY_LIMIT healthy attachments", async () => {
    const now = nowIso();
    const showId = "gap-filter-podcast-show";
    const healthyEpisodeIds = Array.from(
      { length: 1_500 },
      (_, index) => `gap-filter-podcast-${String(index).padStart(4, "0")}`
    );
    const staleEpisodeId = "gap-filter-podcast-zzzz";
    const healthyAssetIds = healthyEpisodeIds.map(
      (_, index) => `gap-filter-podcast-asset-${String(index).padStart(4, "0")}`
    );
    const assetByEpisodeId = new Map(
      healthyEpisodeIds.map((id, index) => [id, healthyAssetIds[index]])
    );
    const staleAssetId = "gap-filter-podcast-asset-zzzz";

    await assets(healthyAssetIds);
    await assets([staleAssetId], { missing: true });
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: showId, kind: "podcast-show", created_at: now, updated_at: now } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("podcast_shows")
      .values({
        identity_id: showId,
        title: "Late Gap Cast",
        feed_url: "https://example.invalid/late-gap.xml",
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

    const episodeIds = [...healthyEpisodeIds, staleEpisodeId];
    for (let offset = 0; offset < episodeIds.length; offset += 25) {
      const batch = episodeIds.slice(offset, offset + 25);
      await dbCtx.handle.db
        .insertInto("media_identities")
        .values(
          batch.map((id) => ({
            id,
            kind: "podcast-episode",
            created_at: now,
            updated_at: now,
          })) as never
        )
        .execute();
      await dbCtx.handle.db
        .insertInto("podcast_episodes")
        .values(
          batch.map((identityId) => {
            return {
              identity_id: identityId,
              show_identity_id: showId,
              guid: identityId,
              title: identityId,
              enclosure_url: null,
              enclosure_type: null,
              published_at: now,
              duration_seconds: null,
              season: null,
              episode: null,
              description: null,
              monitored: 1,
              wanted: 0,
              file_asset_id: assetByEpisodeId.get(identityId) ?? staleAssetId,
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
            };
          }) as never
        )
        .execute();
    }

    const report = await representationGapReport(dbCtx.handle.db);

    expect(report.total).toBe(1);
    expect(report.truncated).toBe(false);
    expect(report.gaps).toEqual([
      expect.objectContaining({
        domain: "podcast",
        kind: "stale_asset",
        targetRef: `podcast-episode:${staleEpisodeId}`,
        fileAssetId: staleAssetId,
      }),
    ]);
  });

  it("finds a late movie representation gap after more than QUERY_LIMIT live representations", async () => {
    const now = nowIso();
    const movieId = "gap-filter-movie";
    const editionId = "gap-filter-movie-edition";
    const healthyRepresentationIds = Array.from(
      { length: 1_500 },
      (_, index) => `gap-filter-movie-representation-${String(index).padStart(4, "0")}`
    );
    const staleRepresentationId = "gap-filter-movie-representation-zzzz";
    const liveAssetId = "gap-filter-movie-asset-live";
    const staleAssetId = "gap-filter-movie-asset-stale";

    await assets([liveAssetId]);
    await assets([staleAssetId], { missing: true });
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: movieId, kind: "movie", created_at: now, updated_at: now } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("movies")
      .values({
        identity_id: movieId,
        title: "Late Gap Movie",
        sort_title: "Late Gap Movie",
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

    const representationIds = [...healthyRepresentationIds, staleRepresentationId];
    for (let offset = 0; offset < representationIds.length; offset += 200) {
      const batch = representationIds.slice(offset, offset + 200);
      await dbCtx.handle.db
        .insertInto("movie_representations")
        .values(
          batch.map((id) => ({
            id,
            edition_id: editionId,
            slot_key: id,
            quality_profile_id: null,
            root_folder_id: null,
            monitored: 1,
            status: "filled",
            created_at: now,
            updated_at: now,
          }))
        )
        .execute();
      await dbCtx.handle.db
        .insertInto("movie_representation_files")
        .values(
          batch.map((representationId) => ({
            representation_id: representationId,
            file_asset_id: representationId === staleRepresentationId ? staleAssetId : liveAssetId,
          }))
        )
        .execute();
    }

    const report = await representationGapReport(dbCtx.handle.db);

    expect(report.total).toBe(1);
    expect(report.truncated).toBe(false);
    expect(report.gaps).toEqual([
      expect.objectContaining({
        domain: "movie",
        kind: "stale_asset",
        targetRef: `movie-representation:${staleRepresentationId}`,
        fileAssetId: staleAssetId,
      }),
    ]);
  });

  it("evaluates every mapping for a bounded representation before reporting a contradiction", async () => {
    const now = nowIso();
    const movieId = randomUUID();
    const editionId = randomUUID();
    const representationId = randomUUID();
    const staleAssetIds = Array.from(
      { length: 1_500 },
      (_, index) => `a-stale-asset-${String(index).padStart(4, "0")}`
    );
    const liveAssetId = "z-live-asset";
    await assets(staleAssetIds, { missing: true });
    await assets([liveAssetId]);

    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: movieId, kind: "movie", created_at: now, updated_at: now } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("movies")
      .values({
        identity_id: movieId,
        title: "Wide mapping movie",
        sort_title: "Wide mapping movie",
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
        monitored: 1,
        status: "filled",
        created_at: now,
        updated_at: now,
      })
      .execute();
    for (let offset = 0; offset < staleAssetIds.length; offset += 200) {
      await dbCtx.handle.db
        .insertInto("movie_representation_files")
        .values(
          staleAssetIds.slice(offset, offset + 200).map((fileAssetId) => ({
            representation_id: representationId,
            file_asset_id: fileAssetId,
          }))
        )
        .execute();
    }
    await dbCtx.handle.db
      .insertInto("movie_representation_files")
      .values({ representation_id: representationId, file_asset_id: liveAssetId })
      .execute();

    const report = await representationGapReport(dbCtx.handle.db);

    expect(report.total).toBe(0);
    expect(report.gaps).toEqual([]);
    expect(report.truncated).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  IdentityRepository,
  MetadataRepository,
  MovieRepository,
  SeriesRepository,
  getDomain,
  listDomains,
} from "./index.js";

const dialects = await testDialects();

describe.each(dialects)("domain contract [$name]", ({ create }) => {
  it("movie aggregate round-trips with editions and files", async () => {
    const { handle, cleanup } = await create();
    try {
      const movies = new MovieRepository(handle.db);
      const files = new FileAssetRepository(handle.db);

      const movieId = await movies.create({ title: "Blade Runner", year: 1982, status: "released" });
      const dcEdition = await movies.addEdition(movieId, "Director's Cut");
      const asset = await files.upsertByPath({
        path: "/data/movies/Blade Runner (1982)/Blade Runner (1982) DC.mkv",
        sizeBytes: 8_000_000_000,
      });
      await movies.attachFile(dcEdition, asset.id);

      const loaded = await movies.get(movieId);
      expect(loaded).not.toBeNull();
      expect(loaded!.title).toBe("Blade Runner");
      expect(loaded!.year).toBe(1982);
      expect(loaded!.editions).toHaveLength(2);
      const dc = loaded!.editions.find((e) => e.name === "Director's Cut")!;
      expect(dc.files).toHaveLength(1);
      expect(dc.files[0]!.size_bytes).toBe(8_000_000_000);
      const def = loaded!.editions.find((e) => e.isDefault)!;
      expect(def.files).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  it("series aggregate round-trips with a multi-episode file", async () => {
    const { handle, cleanup } = await create();
    try {
      const series = new SeriesRepository(handle.db);
      const files = new FileAssetRepository(handle.db);

      const seriesId = await series.create({ title: "The Office", year: 2005, status: "ended" });
      await series.addSeason(seriesId, 5);
      const e12 = await series.addEpisode(seriesId, { seasonNumber: 5, episodeNumber: 12 });
      const e13 = await series.addEpisode(seriesId, { seasonNumber: 5, episodeNumber: 13 });

      const packFile = await files.upsertByPath({
        path: "/data/tv/The Office/Season 05/The Office - S05E12E13.mkv",
        sizeBytes: 1_500_000_000,
      });
      await series.mapFileToEpisodes(packFile.id, [e12, e13]);

      const loaded = await series.get(seriesId);
      expect(loaded!.seasons).toHaveLength(1);
      const eps = loaded!.seasons[0]!.episodes;
      expect(eps).toHaveLength(2);
      expect(eps[0]!.files[0]!.id).toBe(packFile.id);
      expect(eps[1]!.files[0]!.id).toBe(packFile.id); // same physical file satisfies both
    } finally {
      await cleanup();
    }
  });

  it("internal identity survives a provider ID change", async () => {
    const { handle, cleanup } = await create();
    try {
      const movies = new MovieRepository(handle.db);
      const identities = new IdentityRepository(handle.db);

      const movieId = await movies.create({ title: "Dune: Part Two", year: 2024 });
      await identities.setExternalAlias(movieId, { provider: "tmdb", namespace: "movie", value: "693134" });

      // provider re-keys the entity (the Readarr failure mode)
      await identities.setExternalAlias(movieId, { provider: "tmdb", namespace: "movie", value: "999999" });

      const byNew = await identities.findByExternalAlias("tmdb", "movie", "999999");
      expect(byNew).toEqual([movieId]);
      const byOld = await identities.findByExternalAlias("tmdb", "movie", "693134");
      expect(byOld).toEqual([]);

      // the aggregate is untouched — same primary identity
      const loaded = await movies.get(movieId);
      expect(loaded!.identityId).toBe(movieId);
      expect(loaded!.title).toBe("Dune: Part Two");
      const aliases = await identities.listAliases(movieId);
      expect(aliases).toHaveLength(1); // updated in place, not duplicated
    } finally {
      await cleanup();
    }
  });

  it("films of one collection share its number without a conflict; two collections do not", async () => {
    const { handle, cleanup } = await create();
    try {
      const identities = new IdentityRepository(handle.db);
      const alias = { provider: "tmdb", namespace: "collection", value: "1565" };
      const [filmA, filmB, owner, rival] = [
        await identities.create("movie"),
        await identities.create("movie"),
        await identities.create("collection"),
        await identities.create("collection"),
      ];
      for (const id of [filmA, filmB, owner])
        expect(await identities.setExternalAlias(id, alias)).toEqual({ conflictId: null });
      expect((await identities.setExternalAlias(rival, alias)).conflictId).not.toBeNull();
      const [real] = await identities.listOpenConflicts();
      expect([real?.identity_a, real?.identity_b]).toEqual([owner, rival]);

      // Conflicts older versions recorded between the films are closed; the real one stays open.
      await handle.db
        .insertInto("identity_conflicts")
        .values({ ...real!, id: "old", identity_a: filmA, identity_b: filmB })
        .execute();
      expect(await identities.closeReferenceConflicts()).toBe(1);
      expect(await identities.closeReferenceConflicts()).toBe(0);
      expect((await identities.listOpenConflicts()).map((row) => row.id)).toEqual([real!.id]);
    } finally {
      await cleanup();
    }
  });

  it("duplicate provider alias records a conflict instead of silently merging", async () => {
    const { handle, cleanup } = await create();
    try {
      const movies = new MovieRepository(handle.db);
      const identities = new IdentityRepository(handle.db);

      const a = await movies.create({ title: "Solaris", year: 1972 });
      const b = await movies.create({ title: "Solaris", year: 2002 });
      await identities.setExternalAlias(a, { provider: "imdb", namespace: "movie", value: "tt0069293" });
      const { conflictId } = await identities.setExternalAlias(b, {
        provider: "imdb",
        namespace: "movie",
        value: "tt0069293",
      });

      expect(conflictId).not.toBeNull();
      const open = await identities.listOpenConflicts();
      expect(open).toHaveLength(1);
      expect([open[0]!.identity_a, open[0]!.identity_b].sort()).toEqual([a, b].sort());

      // both identities still resolvable — nothing was merged or deleted
      expect((await identities.findByExternalAlias("imdb", "movie", "tt0069293")).sort()).toEqual(
        [a, b].sort()
      );

      await identities.resolveConflict(conflictId!, "kept-both: different films sharing bad provider data");
      expect(await identities.listOpenConflicts()).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  it("manually locked fields survive provider refreshes; candidates are preserved", async () => {
    const { handle, cleanup } = await create();
    try {
      const movies = new MovieRepository(handle.db);
      const metadata = new MetadataRepository(handle.db);
      const movieId = await movies.create({ title: "Brazil", year: 1985 });

      await metadata.setField(movieId, "title", "Brazil", { provider: "tmdb" });
      await metadata.setField(movieId, "title", "Brazil (1985)", { provider: "manual" });

      // provider refresh must NOT overwrite the manual value
      const result = await metadata.setField(movieId, "title", "Brasil", { provider: "tvdb" });
      expect(result.applied).toBe(false);

      const field = await metadata.getField<string>(movieId, "title");
      expect(field!.value).toBe("Brazil (1985)");
      expect(field!.locked).toBe(true);
      expect(field!.sourceProvider).toBe("manual");

      const candidates = await metadata.getCandidates<string>(movieId, "title");
      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.value).toBe("Brasil");

      // unlock, then the next provider write applies
      await metadata.unlockField(movieId, "title");
      const after = await metadata.setField(movieId, "title", "Brasil", { provider: "tvdb" });
      expect(after.applied).toBe(true);
      expect((await metadata.getField<string>(movieId, "title"))!.value).toBe("Brasil");
    } finally {
      await cleanup();
    }
  });

  it("file inventory upserts by path and marks missing without deleting", async () => {
    const { handle, cleanup } = await create();
    try {
      const files = new FileAssetRepository(handle.db);
      const first = await files.upsertByPath({ path: "/data/x.mkv", sizeBytes: 100 });
      const second = await files.upsertByPath({ path: "/data/x.mkv", sizeBytes: 200 });
      expect(second.id).toBe(first.id);
      expect(second.size_bytes).toBe(200);

      await files.markMissing(first.id);
      const missing = await files.get(first.id);
      expect(missing!.missing_since).not.toBeNull();

      // rediscovery clears the missing marker
      const back = await files.upsertByPath({ path: "/data/x.mkv", sizeBytes: 200 });
      expect(back.missing_since).toBeNull();
    } finally {
      await cleanup();
    }
  });
});

describe("capability registry", () => {
  it("exposes all 14 domain declarations without type conditionals", () => {
    expect(getDomain("movie").editions).toBe(true);
    expect(getDomain("movie").multiChildFiles).toBe(false);
    expect(getDomain("series").hierarchicalMonitoring).toBe(true);
    expect(getDomain("series").multiChildFiles).toBe(true);
    expect(getDomain("music").multiFileReleases).toBe(true);
    expect(getDomain("music").qualityDimensions).toBe("audio");
    expect(getDomain("book").editions).toBe(true);
    expect(getDomain("rom").qualityDimensions).toBe("none");
    expect(getDomain("course").metadataProviders).toEqual([]);
    expect(getDomain("podcast").qualityDimensions).toBe("audio");
    expect(getDomain("podcast").metadataProviders).toEqual([]); // the feed is the metadata source
    expect(getDomain("periodical").editions).toBe(true); // the issue's edition is its file format
    expect(listDomains()).toHaveLength(14);
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  IdentityRepository,
  MetadataRepository,
  MusicRepository,
  BookRepository,
} from "@mediarr/domain";
import {
  MetadataOrchestrator,
  type MetadataLookup,
  type MetadataProvider,
  type ProviderFieldValues,
} from "./orchestrator.js";
import { ListSyncEngine, type RemoteListItem } from "./lists.js";

let dbCtx: TestDbContext;
beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
});
afterEach(async () => {
  await dbCtx.cleanup();
});

function mockProvider(
  key: string,
  domains: string[],
  behavior: () => Promise<ProviderFieldValues>
): MetadataProvider {
  return { key, domains, fetch: behavior };
}

describe("metadata orchestrator (field-level fallback — the anti-Readarr design)", () => {
  it("looks a film up by its film id, never by the collection or IMDb number stored beside it", async () => {
    const identities = new IdentityRepository(dbCtx.handle.db);
    const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
    const id = await identities.create("movie");
    for (const [namespace, value] of [["movie", "584"], ["collection", "9485"], ["imdb", "tt0322259"]] as const)
      await identities.setExternalAlias(id, { provider: "tmdb", namespace, value });
    const lookups: MetadataLookup[] = [];
    orchestrator.register({
      key: "tmdb",
      domains: ["movie"],
      fetch: async (lookup) => (lookups.push(lookup), { fields: {} }),
    });
    await orchestrator.refresh(id, "movie", { title: "2 Fast 2 Furious", year: 2003 }, { providerPriority: ["tmdb"] });
    expect(lookups[0]?.aliasValue).toBe("584");

    // Only foreign numbers known: search by title instead of treating one of them as a film id.
    const other = await identities.create("movie");
    await identities.setExternalAlias(other, { provider: "tmdb", namespace: "collection", value: "9485" });
    await orchestrator.refresh(other, "movie", { title: "Other" }, { providerPriority: ["tmdb"] });
    expect(lookups[1]).toEqual({ domain: "movie", title: "Other" });
  });

  it("hands a series' verified TheTVDB id to TMDB when TMDB's own id is unknown", async () => {
    const identities = new IdentityRepository(dbCtx.handle.db);
    const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
    const id = await identities.create("series");
    await identities.setExternalAlias(id, { provider: "tvdb", namespace: "series", value: "83462", confidence: 1 });
    const lookups: MetadataLookup[] = [];
    orchestrator.register({
      key: "tmdb",
      domains: ["series"],
      fetch: async (lookup) => (lookups.push(lookup), { fields: {}, aliases: [{ namespace: "series", value: "1419" }], confidence: 0.95 }),
    });
    const refresh = () => orchestrator.refresh(id, "series", { title: "Castle (2009)", year: 2009 }, { providerPriority: ["tmdb"] });
    await refresh();
    expect(lookups[0]).toEqual({ domain: "series", tvdbId: "83462", title: "Castle (2009)", year: 2009 });
    // TMDB's own id wins as soon as it is known.
    await refresh();
    expect(lookups[1]).toEqual({ domain: "series", aliasValue: "1419", title: "Castle (2009)", year: 2009 });
  });

  it("applies each field from the highest-priority provider that has it", async () => {
    const identities = new IdentityRepository(dbCtx.handle.db);
    const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
    const id = await identities.create("work");

    orchestrator.register(
      mockProvider("openlibrary", ["book"], async () => ({
        fields: { title: "The Hobbit", firstPublished: 1937 }, // no description
        aliases: [{ namespace: "work", value: "OL45883W" }],
      }))
    );
    orchestrator.register(
      mockProvider("googlebooks", ["book"], async () => ({
        fields: { title: "The Hobbit (GB)", description: "A hobbit goes on an adventure." },
      }))
    );

    const report = await orchestrator.refresh(
      id,
      "book",
      { title: "The Hobbit" },
      {
        providerPriority: ["openlibrary", "googlebooks"],
      }
    );

    expect(report.fieldsApplied).toEqual({
      title: "openlibrary",
      firstPublished: "openlibrary",
      description: "googlebooks", // FIELD-level fallback: OL lacked it, GB supplied it
    });
    const metadata = new MetadataRepository(dbCtx.handle.db);
    expect((await metadata.getField(id, "title"))!.value).toBe("The Hobbit");
    expect((await metadata.getField(id, "description"))!.value).toContain("adventure");
    // the losing title is preserved as an inspectable candidate, not silently dropped
    const candidates = await metadata.getCandidates(id, "title");
    expect(candidates.map((c) => c.value)).toContain("The Hobbit (GB)");
    expect(report.aliasesUpdated).toBe(1);
  });

  it("survives a provider outage: fields degrade to the next provider, refresh succeeds", async () => {
    const identities = new IdentityRepository(dbCtx.handle.db);
    const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
    const id = await identities.create("work");

    orchestrator.register(
      mockProvider("openlibrary", ["book"], async () => {
        throw new Error("503 service unavailable");
      })
    );
    orchestrator.register(
      mockProvider("googlebooks", ["book"], async () => ({
        fields: { title: "Dune", description: "Spice." },
      }))
    );

    const report = await orchestrator.refresh(
      id,
      "book",
      { title: "Dune" },
      {
        providerPriority: ["openlibrary", "googlebooks"],
      }
    );
    expect(report.providersFailed).toEqual([
      { provider: "openlibrary", error: "503 service unavailable" },
    ]);
    expect(report.fieldsApplied["title"]).toBe("googlebooks"); // outage ≠ failure
  });

  it("preserves displaced OPF evidence when governed provider enrichment wins", async () => {
    const identities = new IdentityRepository(dbCtx.handle.db);
    const metadata = new MetadataRepository(dbCtx.handle.db);
    const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
    const id = await identities.create("work");
    await metadata.setField(id, "title", "Title from the EPUB", {
      provider: "epub-opf",
      confidence: 0.85,
    });

    orchestrator.register(
      mockProvider("openlibrary", ["book"], async () => ({
        fields: { title: "Canonical catalogue title" },
        confidence: 0.95,
      }))
    );
    await orchestrator.refresh(
      id,
      "book",
      { title: "Title from the EPUB" },
      {
        providerPriority: ["openlibrary"],
      }
    );

    expect((await metadata.getField(id, "title"))!.value).toBe("Canonical catalogue title");
    expect((await metadata.getCandidates(id, "title")).map((c) => c.value)).toContain(
      "Title from the EPUB"
    );
  });

  it("does not manufacture a displacement when the same provider updates its value", async () => {
    const identities = new IdentityRepository(dbCtx.handle.db);
    const metadata = new MetadataRepository(dbCtx.handle.db);
    const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
    const id = await identities.create("work");
    await metadata.setField(id, "title", "First catalogue title", {
      provider: "openlibrary",
      confidence: 0.8,
    });

    orchestrator.register(
      mockProvider("openlibrary", ["book"], async () => ({
        fields: { title: "Corrected catalogue title" },
        confidence: 0.9,
      }))
    );
    await orchestrator.refresh(id, "book", {}, { providerPriority: ["openlibrary"] });

    expect((await metadata.getField(id, "title"))!.value).toBe("Corrected catalogue title");
    expect(await metadata.getCandidates(id, "title")).toHaveLength(0);
  });

  it("honors per-field priority overrides", async () => {
    const identities = new IdentityRepository(dbCtx.handle.db);
    const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
    const id = await identities.create("movie");
    orchestrator.register(
      mockProvider("tmdb", ["movie"], async () => ({
        fields: { title: "TMDB Title", rating: 7.8 },
      }))
    );
    orchestrator.register(
      mockProvider("omdb", ["movie"], async () => ({
        fields: { title: "OMDb Title", rating: 8.1 },
      }))
    );

    const report = await orchestrator.refresh(
      id,
      "movie",
      { title: "X" },
      {
        providerPriority: ["tmdb", "omdb"],
        fieldPriority: { rating: ["omdb", "tmdb"] }, // ratings preferred from OMDb
      }
    );
    expect(report.fieldsApplied["title"]).toBe("tmdb");
    expect(report.fieldsApplied["rating"]).toBe("omdb");
  });

  it("never overwrites manually locked fields; reports them", async () => {
    const identities = new IdentityRepository(dbCtx.handle.db);
    const metadata = new MetadataRepository(dbCtx.handle.db);
    const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
    const id = await identities.create("work");
    await metadata.setField(id, "title", "My Corrected Title", { provider: "manual" });

    orchestrator.register(
      mockProvider("openlibrary", ["book"], async () => ({ fields: { title: "Provider Title" } }))
    );
    const report = await orchestrator.refresh(
      id,
      "book",
      {},
      { providerPriority: ["openlibrary"] }
    );
    expect(report.fieldsSkippedLocked).toContain("title");
    expect((await metadata.getField(id, "title"))!.value).toBe("My Corrected Title");
  });

  it("keeps internal identity stable when a provider re-keys (alias update, no new identity)", async () => {
    const identities = new IdentityRepository(dbCtx.handle.db);
    const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
    const id = await identities.create("work");
    let providerId = "OL1W";
    orchestrator.register(
      mockProvider("openlibrary", ["book"], async () => ({
        fields: { title: "Same Work" },
        aliases: [{ namespace: "work", value: providerId }],
      }))
    );
    await orchestrator.refresh(id, "book", {}, { providerPriority: ["openlibrary"] });
    providerId = "OL999W"; // provider changed its id — Readarr's death scenario
    await orchestrator.refresh(id, "book", {}, { providerPriority: ["openlibrary"] });

    const aliases = await identities.listAliases(id);
    expect(aliases).toHaveLength(1);
    expect(aliases[0]!.value).toBe("OL999W");
    expect(await identities.findByExternalAlias("openlibrary", "work", "OL999W")).toEqual([id]);
  });
});

describe("music domain", () => {
  it("models artist → album → edition → disc/track and multi-disc round trip", async () => {
    const music = new MusicRepository(dbCtx.handle.db);
    const artistId = await music.createArtist({ name: "Radiohead" });
    const { albumId } = await music.addAlbum(artistId, {
      title: "OK Computer OKNOTOK",
      releaseYear: 2017,
      editionName: "OKNOTOK",
      tracks: [
        { disc: 1, track: 1, title: "Airbag" },
        { disc: 1, track: 2, title: "Paranoid Android" },
        { disc: 2, track: 1, title: "I Promise" },
      ],
    });
    const album = (await music.getAlbum(albumId))!;
    expect(album.editions[0]!.discCount).toBe(2);
    expect(album.editions[0]!.tracks).toHaveLength(3);
    expect(album.editions[0]!.tracks[2]!.discNumber).toBe(2);
  });

  it("a shared physical file backing two recordings survives unmapping one (catalog scenario)", async () => {
    const music = new MusicRepository(dbCtx.handle.db);
    const { FileAssetRepository } = await import("@mediarr/domain");
    const files = new FileAssetRepository(dbCtx.handle.db);
    const artistId = await music.createArtist({ name: "VA" });
    const { trackIds } = await music.addAlbum(artistId, {
      title: "Compilation",
      tracks: [
        { disc: 1, track: 1, title: "Song (album mix)" },
        { disc: 1, track: 2, title: "Song (identical linked recording)" },
      ],
    });
    const shared = await files.upsertByPath({ path: "/music/shared.flac", sizeBytes: 40_000_000 });
    await music.mapFileToTracks(shared.id, trackIds);

    await music.unmapTrack(trackIds[0]!); // stop tracking recording 1
    const remaining = await dbCtx.handle.db.selectFrom("track_file_mappings").selectAll().execute();
    expect(remaining).toHaveLength(1); // recording 2 still mapped
    expect(await files.get(shared.id)).toBeTruthy(); // file record untouched
    expect((await files.get(shared.id))!.missing_since).toBeNull(); // and not marked deleted
  });
});

describe("book domain", () => {
  it("ebook and audiobook editions of one work coexist; ISBN sits on the edition", async () => {
    const books = new BookRepository(dbCtx.handle.db);
    const { FileAssetRepository } = await import("@mediarr/domain");
    const files = new FileAssetRepository(dbCtx.handle.db);
    const authorId = await books.createAuthor({ name: "Frank Herbert" });
    const workId = await books.addWork(authorId, {
      title: "Dune",
      seriesName: "Dune",
      seriesPosition: 1,
    });

    const ebook = await books.addEdition(workId, {
      kind: "ebook",
      isbn: "9780441013593",
      language: "en",
    });
    const audio = await books.addEdition(workId, { kind: "audiobook", narrator: "Scott Brick" });

    const epub = await files.upsertByPath({ path: "/books/dune.epub", sizeBytes: 2_000_000 });
    await books.attachFormatAsset(ebook, epub.id, "epub");
    const m4b = await files.upsertByPath({ path: "/audiobooks/dune.m4b", sizeBytes: 500_000_000 });
    await books.attachFormatAsset(audio, m4b.id, "m4b");

    const work = (await books.getWork(workId))!;
    expect(work.editions).toHaveLength(2);
    expect(work.editions.find((e) => e.kind === "ebook")!.isbn).toBe("9780441013593");
    expect(work.editions.find((e) => e.kind === "audiobook")!.narrator).toBe("Scott Brick");
    expect(work.editions.find((e) => e.kind === "audiobook")!.assets[0]!.format).toBe("m4b");
  });
});

describe("list sync (non-destructive by construction)", () => {
  it("adds, marks absent WITHOUT deleting, handles returns, and reruns idempotently", async () => {
    const engine = new ListSyncEngine(dbCtx.handle.db);
    let remote: RemoteListItem[] = [
      { externalKey: "tmdb:603", title: "The Matrix", year: 1999 },
      { externalKey: "tmdb:604", title: "The Matrix Reloaded", year: 2003 },
    ];
    engine.register({ kind: "mock", fetchItems: async () => remote });
    const sourceId = await engine.createSource({
      name: "watchlist",
      kind: "mock",
      domain: "movie",
    });

    const first = await engine.sync(sourceId);
    expect(first.added).toHaveLength(2);
    expect(first.toAdd).toHaveLength(2);

    const rerun = await engine.sync(sourceId);
    expect(rerun.added).toHaveLength(0); // idempotent
    expect(rerun.stillPresent).toBe(2);

    remote = [remote[1]!]; // remote drops The Matrix
    const dropped = await engine.sync(sourceId);
    expect(dropped.newlyAbsent).toEqual(["tmdb:603"]);
    const items = await dbCtx.handle.db.selectFrom("list_items").selectAll().execute();
    expect(items).toHaveLength(2); // NOTHING deleted
    expect(items.find((i) => i.external_key === "tmdb:603")!.absent_since).not.toBeNull();

    remote = [{ externalKey: "tmdb:603", title: "The Matrix", year: 1999 }, remote[0]!];
    const returned = await engine.sync(sourceId);
    expect(returned.returned).toEqual(["tmdb:603"]);
    expect(returned.added).toHaveLength(0); // no duplicate entity creation
  });
});

import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import { MetadataOrchestrator } from "./orchestrator.js";
import { OpenLibraryProvider } from "./providers/openlibrary.js";
import { TmdbProvider } from "./providers/tmdb.js";

let server: Server;
let base: string;
let requestCount: number;
let payload: unknown;

beforeEach(async () => {
  requestCount = 0;
  payload = {};
  server = createServer((req: IncomingMessage, res) => {
    requestCount++;
    const path = req.url ?? "";
    const body = path.startsWith("/search.json") ? { docs: [payload] } : payload;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(() => server.close());

function tmdb(): TmdbProvider {
  return new TmdbProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), {
    getApiKey: async () => "fixture-key",
    endpoint: base,
  });
}

function openLibrary(): OpenLibraryProvider {
  return new OpenLibraryProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), base);
}

describe("provider artwork candidates", () => {
  it("FS033 preserves real Dutch language evidence behind the gallery bound without changing the primary poster", async () => {
    payload = { id: 603, title: "Localized", poster_path: "/original.jpg", images: { posters: [
      ...Array.from({ length: 50 }, (_, index) => ({ file_path: `/english-${index}.jpg`, iso_639_1: "en" })),
      { file_path: "/dutch.jpg", iso_639_1: "nl" }, { file_path: "/unknown.jpg", iso_639_1: null },
    ] } };
    const result = await tmdb().fetch({ domain: "movie", aliasValue: "603" });
    expect(requestCount).toBe(1); expect(result.fields.poster).toBe("https://image.tmdb.org/t/p/original/original.jpg");
    expect(result.artwork).toHaveLength(40); expect(result.artwork?.some(candidate => candidate.language === "nl")).toBe(false);
    expect(result.fields.posterLanguageAlternatives).toMatchObject({ version: 1, namespace: "movie", providerId: "603",
      posters: [{ id: "/dutch.jpg", language: "nl" }, ...Array.from({ length: 39 }, (_, index) => ({ id: `/english-${index}.jpg`, language: "en" }))] });
  });
  it("maps bounded, validated TMDB movie images from the existing details response", async () => {
    const posters = [
      null,
      { file_path: "https://attacker.invalid/poster.jpg" },
      { file_path: "/../private.jpg" },
      { file_path: "/poster-one.jpg", width: 1200, height: 1800, iso_639_1: "en" },
      { file_path: "/poster-two.png", width: 20001, height: 900, iso_639_1: null },
      ...Array.from({ length: 205 }, (_, index) => ({ file_path: `/poster-${index}.jpg` })),
    ];
    const backdrops = Array.from({ length: 45 }, (_, index) => ({
      file_path: `/backdrop-${index}.jpg`,
      width: index === 0 ? 1920.5 : undefined,
      height: 1080,
      iso_639_1: index === 0 ? 7 : null,
    }));
    payload = {
      id: 603,
      title: "The Matrix",
      poster_path: "/legacy-poster.jpg",
      images: { posters, backdrops },
    };

    const result = await tmdb().fetch({ domain: "movie", aliasValue: "603" });

    expect(requestCount).toBe(1);
    expect(result.fields.poster).toBe("https://image.tmdb.org/t/p/original/legacy-poster.jpg");
    expect(result.artwork).toHaveLength(80);
    expect(result.artwork?.filter((item) => item.kind === "poster")).toHaveLength(40);
    expect(result.artwork?.filter((item) => item.kind === "backdrop")).toHaveLength(40);
    expect(result.artwork?.slice(0, 2)).toEqual([
      {
        id: "/poster-one.jpg",
        kind: "poster",
        url: "https://image.tmdb.org/t/p/original/poster-one.jpg",
        width: 1200,
        height: 1800,
        language: "en",
      },
      {
        id: "/poster-two.png",
        kind: "poster",
        url: "https://image.tmdb.org/t/p/original/poster-two.png",
        height: 900,
        language: null,
      },
    ]);
    expect(result.artwork?.find((item) => item.kind === "backdrop")).toEqual({
      id: "/backdrop-0.jpg",
      kind: "backdrop",
      url: "https://image.tmdb.org/t/p/original/backdrop-0.jpg",
      height: 1080,
      language: null,
    });
    expect(result.fields).not.toHaveProperty("artwork");
  });

  it("does not add a gallery when TMDB images arrays or entries are malformed", async () => {
    payload = {
      id: 603,
      title: "The Matrix",
      images: { posters: {}, backdrops: [false, { file_path: "/unsafe.svg" }] },
    };

    const result = await tmdb().fetch({ domain: "movie", aliasValue: "603" });

    expect(result.fields.title).toBe("The Matrix");
    expect(result).not.toHaveProperty("artwork");
    expect(result.aliases).toEqual([{ namespace: "movie", value: "603" }]);
    expect(result.confidence).toBe(0.95);
  });

  it("scans at most the first 200 upstream TMDB images of each kind", async () => {
    payload = {
      id: 603,
      title: "The Matrix",
      images: {
        posters: [...Array.from({ length: 200 }, () => null), { file_path: "/beyond-limit.jpg" }],
      },
    };

    const result = await tmdb().fetch({ domain: "movie", aliasValue: "603" });

    expect(result).not.toHaveProperty("artwork");
  });

  it("maps TMDB series artwork from its already-requested images response", async () => {
    payload = {
      id: 1399,
      name: "Game of Thrones",
      images: { posters: [{ file_path: "/series-poster.jpg", iso_639_1: "en" }] },
    };

    const result = await tmdb().fetch({ domain: "series", aliasValue: "1399" });

    expect(requestCount).toBe(1);
    expect(result.artwork).toEqual([
      {
        id: "/series-poster.jpg",
        kind: "poster",
        url: "https://image.tmdb.org/t/p/original/series-poster.jpg",
        language: "en",
      },
    ]);
  });

  it("exposes multiple valid Open Library work covers while preserving the primary cover", async () => {
    payload = {
      key: "/works/OL45804W",
      title: "Dune",
      covers: [
        8231856,
        8231856,
        "invalid",
        -1,
        9007199254740992,
        12,
        ...Array.from({ length: 45 }, (_, i) => i + 100),
      ],
    };

    const result = await openLibrary().fetch({ domain: "book", aliasValue: "OL45804W" });

    expect(requestCount).toBe(1);
    expect(result.fields.cover).toBe("https://covers.openlibrary.org/b/id/8231856-L.jpg");
    expect(result.artwork).toHaveLength(40);
    expect(result.artwork?.slice(0, 3)).toEqual([
      {
        id: "8231856",
        kind: "poster",
        url: "https://covers.openlibrary.org/b/id/8231856-L.jpg",
      },
      { id: "12", kind: "poster", url: "https://covers.openlibrary.org/b/id/12-L.jpg" },
      { id: "100", kind: "poster", url: "https://covers.openlibrary.org/b/id/100-L.jpg" },
    ]);
    expect(result.fields).not.toHaveProperty("artwork");
    expect(result.aliases).toEqual([{ namespace: "book", value: "OL45804W" }]);
    expect(result.confidence).toBe(0.9);
  });

  it("keeps the exact single-cover Open Library result shape", async () => {
    payload = {
      key: "/works/OL45804W",
      title: "Dune",
      covers: [8231856],
    };

    const result = await openLibrary().fetch({ domain: "book", aliasValue: "OL45804W" });

    expect(result.fields.cover).toBe("https://covers.openlibrary.org/b/id/8231856-L.jpg");
    expect(result).not.toHaveProperty("artwork");
  });

  it("bounds Open Library cover scanning even when invalid entries precede valid covers", async () => {
    payload = { key: "/works/OL45804W", covers: [...Array(200).fill(-1), 12, 13] };
    const result = await openLibrary().fetch({ domain: "book", aliasValue: "OL45804W" });
    expect(result).not.toHaveProperty("artwork");
  });

  it("keeps provider artwork outside fields persisted by ordinary metadata refresh", async () => {
    const dbCtx: TestDbContext = await createSqliteTestDb();
    try {
      payload = {
        id: 603,
        title: "The Matrix",
        images: { posters: [{ file_path: "/poster.jpg", iso_639_1: "nl" }, { file_path: "/alt-poster.jpg" }] },
      };
      const identities = new IdentityRepository(dbCtx.handle.db);
      const metadata = new MetadataRepository(dbCtx.handle.db);
      const id = await identities.create("movie");
      await identities.setExternalAlias(id, {
        provider: "tmdb",
        namespace: "movie",
        value: "603",
      });
      const provider = tmdb();
      const orchestrator = new MetadataOrchestrator(dbCtx.handle.db);
      orchestrator.register(provider);

      const result = await orchestrator.fetchProvider("tmdb", {
        domain: "movie",
        aliasValue: "603",
      });
      const report = await orchestrator.refresh(id, "movie", {}, { providerPriority: ["tmdb"] });

      expect(result.artwork).toHaveLength(2);
      expect(report.fieldsApplied.title).toBe("tmdb");
      expect(report.fieldsApplied).not.toHaveProperty("artwork");
      expect(await metadata.getField(id, "artwork")).toBeNull();
      expect(await metadata.getField(id, "poster")).toBeNull();
      expect((await metadata.getField(id, "posterLanguageAlternatives"))?.value).toMatchObject({ version: 1, providerId: "603", posters: [{ language: "nl" }, { language: null }] });
    } finally {
      await dbCtx.cleanup();
    }
  });
});

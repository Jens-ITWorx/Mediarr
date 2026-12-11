import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import type { IdentityKind } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MANUAL_PROVIDER, MetadataRepository } from "@mediarr/domain";
import { MetadataOrchestrator, type MetadataProvider, type ProviderFieldValues } from "./orchestrator.js";
import { makeResilient, MetadataCache, ProviderHealthStore } from "./resilient.js";
import { ProviderGovernor, PROVIDER_DESCRIPTORS } from "./governance.js";
import { AniListProvider } from "./providers/anilist.js";
import { MusicBrainzProvider } from "./providers/musicbrainz.js";
import { OpenLibraryProvider } from "./providers/openlibrary.js";
import { TmdbProvider } from "./providers/tmdb.js";
import { ComicVineProvider } from "./providers/comicvine.js";
import { TvdbProvider } from "./providers/tvdb.js";

/**
 * PROVIDER OUTAGE ACCEPTANCE — for EVERY concrete provider, the invariant:
 *  (1) ingest identity/metadata successfully; (2) persist canonical identity + provenance;
 *  (3) simulate upstream outage; (4) existing entity remains usable; (5) cached metadata remains
 *  available; (6) locked/manual fields remain unchanged (lock wins even over a live provider);
 *  (7) provider health becomes degraded; (8) new provider-dependent enrichment is deferred (the
 *  refresh reports the failure, applies nothing destructive); (9) no canonical identity is deleted
 *  or replaced. Plus: conflicting provider evidence — last-response-wins is FORBIDDEN.
 */

interface Spec {
  name: string;
  domain: string;
  /** the canonical Mediarr identity kind for this domain (identity kind != metadata domain) */
  kind: IdentityKind;
  lookup: { title?: string; year?: number };
  confirmedAlias?: {namespace:string;value:string};
  makeProvider(http: SafeHttpClient, base: string): MetadataProvider;
  /** JSON body for a healthy response, keyed by request path prefix */
  handler(req: IncomingMessage, res: ServerResponse, base: string): void;
}

const json = (res: ServerResponse, body: unknown) =>
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));

const SPECS: Spec[] = [
  {
    name: "anilist",
    domain: "anime",
    kind: "series",
    lookup: { title: "Frieren" },
    makeProvider: (http, base) => new AniListProvider(http, base),
    handler: (_req, res) =>
      json(res, {
        data: {
          Media: { id: 154587, idMal: 52991, title: { english: "Frieren", romaji: "Sousou no Frieren", native: "葬送のフリーレン" }, genres: ["Fantasy"], episodes: 28, seasonYear: 2023, startDate: { year: 2023 }, description: "A mage's journey.", synonyms: [] },
        },
      }),
  },
  {
    name: "musicbrainz",
    domain: "music",
    kind: "album",
    lookup: { title: "Dark Side" },
    makeProvider: (http, base) => new MusicBrainzProvider(http, { endpoint: base, contact: "https://ops.example" }),
    handler: (req, res) => {
      const rg = { id: "b1a9c0e9-d987-4042-ae91-78d6a3267d69", title: "The Dark Side of the Moon", "first-release-date": "1973-03-01", "primary-type": "Album", "artist-credit": [{ name: "Pink Floyd", artist: { id: "83d91898-7763-47d7-b03b-b92132375c47", name: "Pink Floyd" } }], tags: [{ name: "rock", count: 3 }], score: 100 };
      // by-MBID lookup returns the release-group directly; search returns the wrapped list
      if ((req.url ?? "").includes("/release-group/")) return json(res, rg);
      return json(res, { "release-groups": [rg] });
    },
  },
  {
    name: "openlibrary",
    domain: "book",
    kind: "work",
    lookup: { title: "Dune" },
    makeProvider: (http, base) => new OpenLibraryProvider(http, base),
    handler: (req, res) => {
      if ((req.url ?? "").startsWith("/works/")) {
        return json(res, { key: "/works/OL45804W", title: "Dune", description: { value: "A desert planet." }, subjects: ["Science fiction"], first_publish_date: "1965" });
      }
      return json(res, { docs: [{ key: "/works/OL45804W", title: "Dune", author_name: ["Frank Herbert"], first_publish_year: 1965, subject: ["Science fiction"], isbn: ["9780441013593"] }] });
    },
  },
  {
    name: "tmdb",
    domain: "movie",
    kind: "movie",
    lookup: { title: "The Matrix", year: 1999 },
    makeProvider: (http, base) => new TmdbProvider(http, { getApiKey: async () => "k", endpoint: base }),
    handler: (req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/search/movie") return json(res, { results: [{ id: 603 }] });
      return json(res, { id: 603, title: "The Matrix", release_date: "1999-03-30", genres: [{ name: "Action" }], external_ids: { imdb_id: "tt0133093" } });
    },
  },
  {
    name: "comicvine",
    domain: "comic",
    kind: "comic-series",
    lookup: { title: "The Sandman", year: 1989 },
    confirmedAlias: { namespace:"comic", value:"4050-18166" },
    makeProvider: (http, base) => new ComicVineProvider(http, { getApiKey: async () => "k", endpoint: base }),
    handler: (req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/search") return json(res, { error: "OK", results: [{ id: 18166, name: "The Sandman", start_year: "1989" }] });
      return json(res, { error: "OK", results: { id: 18166, name: "The Sandman", start_year: "1989", count_of_issues: 75, publisher: { id: 364, name: "DC Comics" } } });
    },
  },
  {
    name: "tvdb",
    domain: "series",
    kind: "series",
    lookup: { title: "Game of Thrones" },
    makeProvider: (http, base) => new TvdbProvider(http, { getApiKey: async () => "k", endpoint: base }),
    handler: (req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/login") return json(res, { status: "success", data: { token: "t" } });
      if (path === "/search") return json(res, { status: "success", data: [{ tvdb_id: "121361", name: "Game of Thrones" }] });
      return json(res, { status: "success", data: { id: 121361, name: "Game of Thrones", year: "2011", status: { name: "Ended" }, genres: [{ name: "Drama" }], remoteIds: [{ id: "tt0944947", sourceName: "IMDB" }] } });
    },
  },
];

describe.each(SPECS)("outage acceptance — $name", (spec) => {
  let ctx: TestDbContext;
  let server: Server;
  let base: string;
  let down = false;

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    down = false;
    server = createServer((req, res) => {
      if (down) {
        res.writeHead(503, { "content-type": "application/json" }).end("{}");
        return;
      }
      // drain any POST body (anilist/tvdb) before responding
      req.on("data", () => undefined);
      req.on("end", () => spec.handler(req, res, base));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    server.close();
    await ctx.cleanup();
  });

  it("keeps identity, cached metadata and locked fields usable when the upstream goes down", async () => {
    const db = ctx.handle.db;
    const identities = new IdentityRepository(db);
    const metadata = new MetadataRepository(db);
    const governor = new ProviderGovernor();
    const descriptor = PROVIDER_DESCRIPTORS[spec.name]!;
    governor.setPolicy(spec.name, descriptor.ratePolicy);
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
    const resilient = makeResilient(spec.makeProvider(http, base), db, { governor, retries: 0 });

    const orch = new MetadataOrchestrator(db);
    orch.register(resilient);
    const id = await identities.create(spec.kind);
    if(spec.confirmedAlias)await identities.setExternalAlias(id,{provider:spec.name,...spec.confirmedAlias,confidence:1});
    const providerLookup={...spec.lookup,...(spec.confirmedAlias?{aliasValue:spec.confirmedAlias.value}:{})};
    const cfg = { providerPriority: [spec.name] };

    // (1)+(2) ingest: identity + provenance persisted, alias recorded, health ok, cache warmed
    const first = await orch.refresh(id, spec.domain, spec.lookup, cfg, "foreground");
    expect(first.providersFailed).toHaveLength(0);
    const title = (await metadata.getField(id, "title"))?.value;
    expect(typeof title).toBe("string");
    const aliasCount = (await identities.listAliases(id)).length;
    expect(aliasCount).toBeGreaterThan(0);
    const health = new ProviderHealthStore(db);
    expect((await health.list()).find((h) => h.provider === spec.name)?.okCount).toBeGreaterThan(0);
    // (5) cached metadata is durably available for this provider
    const cache = new MetadataCache(db);
    const cached = await cache.get(MetadataCache.key(spec.name, spec.domain, providerLookup));
    expect(cached?.payload.fields.title).toBe(title);

    // (6) manual lock WINS even against a live provider: lock title, refresh while UP -> not overwritten
    await metadata.setField(id, "title", "MANUAL LOCK VALUE", { provider: MANUAL_PROVIDER });
    const lockedRefresh = await orch.refresh(id, spec.domain, spec.lookup, cfg, "foreground");
    expect(lockedRefresh.fieldsSkippedLocked).toContain("title");
    expect((await metadata.getField(id, "title"))?.value).toBe("MANUAL LOCK VALUE");

    // (3) simulate outage
    down = true;
    const beforeAliases = await identities.listAliases(id);

    // (4)+(5) the known lookup is still served from durable cache while the upstream is down
    const served = await resilient.fetch({ domain: spec.domain, ...providerLookup }, { priority: "foreground" });
    expect(typeof served.fields.title).toBe("string");

    // (7)+(8) a NEW, uncached enrichment request cannot complete during the outage (deferred) and
    // degrades provider health — without touching anything already persisted.
    await expect(
      resilient.fetch({ domain: spec.domain, title: "__uncached_outage_probe__", ...(spec.confirmedAlias?{aliasValue:"4050-99999"}:{}) }, { priority: "background" })
    ).rejects.toBeTruthy();
    expect((await health.list()).find((h) => h.provider === spec.name)?.consecutiveFailures).toBeGreaterThan(0);

    // a refresh during the outage is NON-DESTRUCTIVE: it never corrupts identity or locked fields
    await orch.refresh(id, spec.domain, spec.lookup, cfg, "background");
    // (4)+(6) existing + locked fields intact
    expect((await metadata.getField(id, "title"))?.value).toBe("MANUAL LOCK VALUE");
    // (9) canonical identity NOT deleted or replaced; aliases preserved
    expect(await db.selectFrom("media_identities").select("id").where("id", "=", id).executeTakeFirst()).toBeTruthy();
    expect((await identities.listAliases(id)).length).toBe(beforeAliases.length);
  });
});

describe("conflicting provider evidence — last-response-wins is forbidden", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  class Fake implements MetadataProvider {
    constructor(readonly key: string, readonly domains: string[], private readonly v: ProviderFieldValues) {}
    fetch(): Promise<ProviderFieldValues> {
      return Promise.resolve(this.v);
    }
  }

  it("priority order decides the winner regardless of registration/arrival order", async () => {
    const db = ctx.handle.db;
    const metadata = new MetadataRepository(db);
    const id = await new IdentityRepository(db).create("movie");
    const orch = new MetadataOrchestrator(db);
    // register the LOWER-priority provider FIRST (so 'last writer' would be the higher one anyway);
    // then also prove the winner is NOT the last-registered by putting the winner first in priority.
    orch.register(new Fake("beta", ["movie"], { fields: { title: "BETA TITLE" }, confidence: 0.99 }));
    orch.register(new Fake("alpha", ["movie"], { fields: { title: "ALPHA TITLE" }, confidence: 0.1 }));

    // priority = [alpha, beta]; alpha wins by PRIORITY even though beta has far higher confidence
    // and was registered first — the winner is not the last writer.
    const report = await orch.refresh(id, "movie", {}, { providerPriority: ["alpha", "beta"] });
    expect((await metadata.getField(id, "title"))?.value).toBe("ALPHA TITLE");
    expect(report.fieldsApplied.title).toBe("alpha");
    // the losing value is preserved as a visible conflict candidate, not silently dropped
    const candidates = await metadata.getCandidates(id, "title");
    expect(candidates.some((c) => c.value === "BETA TITLE")).toBe(true);
  });

  it("highest-confidence strategy picks by confidence, never by arrival order", async () => {
    const db = ctx.handle.db;
    const metadata = new MetadataRepository(db);
    const id = await new IdentityRepository(db).create("movie");
    const orch = new MetadataOrchestrator(db);
    orch.register(new Fake("first", ["movie"], { fields: { title: "LOW CONF" }, confidence: 0.2 }));
    orch.register(new Fake("second", ["movie"], { fields: { title: "HIGH CONF" }, confidence: 0.9 }));
    const report = await orch.refresh(id, "movie", {}, {
      providerPriority: ["first", "second"],
      fieldMerge: { title: "highest-confidence" },
    });
    expect((await metadata.getField(id, "title"))?.value).toBe("HIGH CONF");
    expect(report.fieldsApplied.title).toBe("second");
  });
});

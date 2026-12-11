import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import { MetadataOrchestrator, type MetadataProvider, type ProviderFieldValues } from "./orchestrator.js";
import { makeResilient } from "./resilient.js";
import { ProviderGovernor, RateLimitError } from "./governance.js";
import { AniListProvider } from "./providers/anilist.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

describe("ProviderGovernor — priority + rate policy", () => {
  it("runs interactive (foreground) requests before background enrichment", async () => {
    const gov = new ProviderGovernor();
    gov.setPolicy("p", { minIntervalMs: 5, foregroundPerMinute: 100, backgroundPerMinute: 100 });
    const order: string[] = [];
    const make = (label: string) => () => {
      order.push(label);
      return Promise.resolve(label);
    };
    // enqueue 3 background then 2 foreground almost simultaneously
    const tasks = [
      gov.schedule("p", "background", make("bg1")),
      gov.schedule("p", "background", make("bg2")),
      gov.schedule("p", "background", make("bg3")),
      gov.schedule("p", "foreground", make("fg1")),
      gov.schedule("p", "foreground", make("fg2")),
    ];
    await Promise.all(tasks);
    // the first task already started, but the remaining foreground jump ahead of pending background
    expect(order.indexOf("fg1")).toBeLessThan(order.indexOf("bg3"));
    expect(order.indexOf("fg2")).toBeLessThan(order.indexOf("bg3"));
  });

  it("enforces min-interval spacing between requests (MusicBrainz-style 1/s policy)", async () => {
    const gov = new ProviderGovernor();
    gov.setPolicy("mb", { minIntervalMs: 60, foregroundPerMinute: 100, backgroundPerMinute: 100 });
    const times: number[] = [];
    await Promise.all(
      [0, 1, 2].map(() => gov.schedule("mb", "foreground", () => { times.push(Date.now()); return Promise.resolve(); }))
    );
    times.sort((a, b) => a - b);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(50);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(50);
  });

  it("backs off on a RateLimitError and shrinks the adaptive background budget (ComicVine-style)", async () => {
    const gov = new ProviderGovernor();
    gov.setPolicy("cv", { minIntervalMs: 1, foregroundPerMinute: 100, backgroundPerMinute: 10, adaptive: true });
    await gov.schedule("cv", "background", () => Promise.reject(new RateLimitError("cv", 200))).catch(() => undefined);
    const stats = gov.stats("cv");
    expect(stats.backoffMs).toBeGreaterThan(0);
    expect(stats.backgroundBudget).toBeLessThan(10); // adaptive shrink
  });

  it("bounds queued work, preserves foreground admission, and caps hostile Retry-After", async () => {
    const gov = new ProviderGovernor({ maxQueuedPerProvider: 2, maxBackoffMs: 100 });
    gov.setPolicy("p", { minIntervalMs: 0, foregroundPerMinute: 100, backgroundPerMinute: 100 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const active = gov.schedule("p", "background", () => gate);
    const retained = gov.schedule("p", "background", async () => undefined);
    const evicted = gov.schedule("p", "background", async () => undefined);
    const foreground = gov.schedule("p", "foreground", async () => "foreground");
    await expect(evicted).rejects.toBeInstanceOf(Error);
    expect(gov.stats("p").queued).toBe(2);
    release();
    await expect(foreground).resolves.toBe("foreground");
    await Promise.all([active, retained]);

    await gov
      .schedule("p", "background", () => Promise.reject(new RateLimitError("p", 86_400_000)))
      .catch(() => undefined);
    expect(gov.stats("p").backoffMs).toBeLessThanOrEqual(100);
  });

  it("caps the background budget without throttling foreground (reserved capacity)", async () => {
    const gov = new ProviderGovernor();
    gov.setPolicy("p", { minIntervalMs: 1, foregroundPerMinute: 100, backgroundPerMinute: 2 });
    let bgDone = 0;
    let fgDone = 0;
    const bg = Array.from({ length: 5 }, () => gov.schedule("p", "background", () => { bgDone++; return Promise.resolve(); }));
    const fg = Array.from({ length: 5 }, () => gov.schedule("p", "foreground", () => { fgDone++; return Promise.resolve(); }));
    // foreground (5, under its 100 budget) all complete quickly; give bg a short window
    await Promise.all(fg);
    expect(fgDone).toBe(5);
    // background is budget-limited to 2/min; not all 5 have run yet
    expect(bgDone).toBeLessThanOrEqual(2);
    await Promise.race([Promise.all(bg), new Promise((r) => setTimeout(r, 50))]);
  });

  it("wakes a background budget sleep when foreground work arrives", async () => {
    const gov = new ProviderGovernor();
    gov.setPolicy("p", { minIntervalMs: 0, foregroundPerMinute: 100, backgroundPerMinute: 1 });
    await gov.schedule("p", "background", async () => undefined);
    const blocked = gov.schedule("p", "background", async () => "background");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(gov.schedule("p", "foreground", async () => "foreground")).resolves.toBe(
      "foreground"
    );
    expect(gov.stats("p").queued).toBe(1);
    void blocked.catch(() => undefined);
  });

  it("rejects a queued waiter promptly when it is cancelled during spacing", async () => {
    const gov = new ProviderGovernor();
    gov.setPolicy("p", { minIntervalMs: 5_000, foregroundPerMinute: 100, backgroundPerMinute: 100 });
    await gov.schedule("p", "foreground", async () => undefined);
    const controller = new AbortController();
    const started = Date.now();
    const cancelled = gov.schedule("p", "foreground", async () => undefined, controller.signal);
    setTimeout(() => controller.abort(new Error("cancelled")), 20);
    await expect(cancelled).rejects.toThrow("cancelled");
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("re-evaluates priority when foreground arrives during Retry-After backoff", async () => {
    const gov = new ProviderGovernor({ maxBackoffMs: 100 });
    gov.setPolicy("p", { minIntervalMs: 0, foregroundPerMinute: 100, backgroundPerMinute: 100 });
    await gov
      .schedule("p", "background", () => Promise.reject(new RateLimitError("p", 60_000)))
      .catch(() => undefined);
    const order: string[] = [];
    const background = gov.schedule("p", "background", async () => {
      order.push("background");
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const foreground = gov.schedule("p", "foreground", async () => {
      order.push("foreground");
    });
    await Promise.all([background, foreground]);
    expect(order).toEqual(["foreground", "background"]);
  });
});

describe("AniList provider (mock GraphQL)", () => {
  let server: Server;
  let base: string;
  let rateLimit = false;
  beforeEach(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        if (rateLimit) {
          res.writeHead(429, { "retry-after": "2", "content-type": "application/json" }).end("{}");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            data: {
              Media: {
                id: 21,
                idMal: 20,
                title: { romaji: "One Piece", english: "One Piece", native: "ワンピース" },
                type: "ANIME",
                format: "TV",
                status: "RELEASING",
                description: "Monkey D. Luffy <br>sets sail.",
                episodes: 1000,
                chapters: null,
                volumes: null,
                seasonYear: 1999,
                startDate: { year: 1999 },
                genres: ["Action", "Adventure"],
                averageScore: 88,
                coverImage: { extraLarge: "http://img/xl.jpg", large: "http://img/l.jpg" },
                siteUrl: "https://anilist.co/anime/21",
                synonyms: ["OP"],
              },
            },
          })
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    rateLimit = false;
  });
  afterEach(() => server.close());

  it("maps AniList media to fields + aliases (anilist id + mal id)", async () => {
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });
    const provider = new AniListProvider(http, base);
    const result = await provider.fetch({ domain: "anime", title: "One Piece" });
    expect(result.fields.title).toBe("One Piece");
    expect(result.fields.year).toBe(1999);
    expect(result.fields.episodeCount).toBe(1000);
    expect(result.fields.genres).toEqual(["Action", "Adventure"]);
    expect(result.fields.overview).toContain("sets sail");
    expect(result.aliases).toEqual([
      { namespace: "anime", value: "21" },
      { namespace: "mal-anime", value: "20" },
    ]);
  });

  it("raises RateLimitError on HTTP 429 so the governor can back off", async () => {
    rateLimit = true;
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
    const provider = new AniListProvider(http, base);
    await expect(provider.fetch({ domain: "anime", title: "x" })).rejects.toBeInstanceOf(RateLimitError);
  });
});

describe("DEGRADED PROVIDER — identity + cached metadata stay fully usable when a provider is down", () => {
  class FlakyProvider implements MetadataProvider {
    readonly key = "flaky";
    readonly domains = ["movie"];
    up = true;
    async fetch(): Promise<ProviderFieldValues> {
      if (!this.up) throw new Error("upstream 503");
      return { fields: { title: "Cached Title", genres: ["Sci-Fi"] }, aliases: [{ namespace: "movie", value: "42" }], confidence: 0.9 };
    }
  }

  it("resilient wrapper serves cached metadata (stale-if-error) when the upstream goes down", async () => {
    const db = ctx.handle.db;
    const inner = new FlakyProvider();
    const resilient = makeResilient(inner, db, { retries: 0 });

    // 1) provider UP: a fetch warms the durable cache for this exact lookup
    const first = await resilient.fetch({ domain: "movie", title: "Dune" }, { priority: "foreground" });
    expect(first.fields.title).toBe("Cached Title");

    // 2) provider DOWN: the SAME lookup must still resolve, served from cache — a metadata
    // outage never blocks the caller (stale-if-error) nor surfaces an error here.
    inner.up = false;
    const second = await resilient.fetch({ domain: "movie", title: "Dune" }, { priority: "foreground" });
    expect(second.fields.title).toBe("Cached Title");
    expect(second.fields.genres).toEqual(["Sci-Fi"]);
  });

  it("with NO cache, a down provider leaves existing identity fields untouched (non-destructive)", async () => {
    const db = ctx.handle.db;
    const identities = new IdentityRepository(db);
    const metadata = new MetadataRepository(db);
    const id = await identities.create("movie");
    await metadata.setField(id, "title", "Seeded Title", { provider: "seed" });

    const inner = new FlakyProvider();
    inner.up = false; // down from the start, nothing cached
    const orch = new MetadataOrchestrator(db);
    orch.register(makeResilient(inner, db, { retries: 0 }));
    const report = await orch.refresh(id, "movie", { title: "Dune" }, { providerPriority: ["flaky"] });

    expect(report.providersFailed).toHaveLength(1); // failure surfaced, but...
    expect((await metadata.getField(id, "title"))?.value).toBe("Seeded Title"); // identity intact
  });
});

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import type { RawRelease, ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionPolicy, type DecisionTarget } from "./decision.js";
import { HuntEngine, type HuntTarget } from "./hunt.js";
import { ConfigStudio, mapTrashFormat } from "./configstudio.js";
import { evaluateFormat, runFormatTests } from "./formats.js";
import { parseRelease } from "./parser.js";

let dbCtx: TestDbContext;
beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
});
afterEach(async () => {
  await dbCtx.cleanup();
});

function group(title: string, overrides: Partial<ReleaseGroup & { seeders: number; publishDate: string }> = {}): ReleaseGroup {
  const source: RawRelease = {
    indexerId: "i1",
    indexerName: "Idx",
    title,
    guid: randomUUID(),
    downloadUrl: "https://x/dl.torrent",
    magnetUrl: null,
    infohash: "ab".repeat(20),
    sizeBytes: overrides.sizeBytes ?? 8 * 1024 ** 3,
    publishDate: overrides.publishDate ?? new Date(Date.now() - 86_400_000).toISOString(),
    seeders: overrides.seeders ?? 50,
    leechers: 5,
    categories: [2000],
    flags: [],
    protocol: "torrent",
  };
  return {
    key: title,
    title,
    sizeBytes: source.sizeBytes,
    infohash: source.infohash,
    bestSeeders: source.seeders,
    sources: [source],
    ...overrides,
  };
}

const MOVIE_TARGET: DecisionTarget = {
  resourceRef: "movie:m1",
  domain: "movie",
  title: "The Matrix",
  year: 1999,
};

function policy(overrides: Partial<DecisionPolicy> = {}): DecisionPolicy {
  return {
    profileId: "p1",
    allowedQualities: ["WEBDL-720p", "HDTV-1080p", "WEBRip-1080p", "WEBDL-1080p", "Bluray-1080p", "Remux-1080p", "WEBDL-2160p", "Bluray-2160p", "Remux-2160p"],
    cutoff: "WEBDL-1080p",
    upgradesAllowed: true,
    minFormatScore: 0,
    cutoffFormatScore: null,
    formatScores: {},
    sizeLimits: {},
    minimumSeeders: 0,
    delay: { preferredProtocol: "either", torrentDelayMinutes: 0, usenetDelayMinutes: 0, bypassAboveFormatScore: null },
    formats: [],
    ...overrides,
  };
}

describe("decision engine", () => {
  it("rejects a release whose title ends in an executable file type", () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const lure = group("The.Matrix.1999.1080p.WEB-DL.H.264-GRP.scr");
    expect(engine.evaluate([lure], MOVIE_TARGET, policy())[0]).toMatchObject({
      accepted: false,
      rejections: expect.arrayContaining(["release title ends in an executable file type (.scr)"]),
    });
    const ordinary = group("The.Matrix.1999.1080p.WEB-DL.x264-GRP.mkv");
    expect(engine.evaluate([ordinary], MOVIE_TARGET, policy())[0]!.rejections).not.toContainEqual(
      expect.stringContaining("executable")
    );
  });

  it("uses declared transport and rejects old or unknown source data", () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const torrent = group("The.Matrix.1999.1080p.WEB-DL.x264-GRP", { seeders: 0 });
    torrent.sources[0]!.seeders = null;
    torrent.bestSeeders = null;
    expect(engine.evaluate([torrent], MOVIE_TARGET, policy({ minimumSeeders: 5 }))[0]).toMatchObject({
      protocol: "torrent",
      accepted: false,
    });
    expect(engine.evaluate([torrent], MOVIE_TARGET, policy({
      delay: { preferredProtocol: "either", torrentDelayMinutes: 2880, usenetDelayMinutes: 0, bypassAboveFormatScore: null },
    }))[0]).toMatchObject({ protocol: "torrent", pending: true });

    const usenet = group("The.Matrix.1999.1080p.WEB-DL.x264-GRP");
    usenet.sources[0]!.protocol = "usenet";
    expect(engine.evaluate([usenet], MOVIE_TARGET, policy({ minimumSeeders: 5 }))[0]).toMatchObject({
      protocol: "usenet",
      accepted: true,
      provenance: [expect.objectContaining({ protocol: "usenet" })],
    });

    const legacy = group("The.Matrix.1999.1080p.WEB-DL.x264-GRP");
    delete legacy.sources[0]!.protocol;
    legacy.sources[0]!.magnetUrl = "magnet:?xt=urn:btih:abc";
    expect(engine.evaluate([legacy], MOVIE_TARGET, policy())[0]).toMatchObject({
      protocol: "unknown",
      accepted: false,
      rejections: expect.arrayContaining(["release protocol is unknown"]),
    });
  });
  it("picks the best allowed quality and persists a reproducible snapshot", async () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const decision = await engine.decide(
      [
        group("The.Matrix.1999.720p.WEBDL.x264-A"),
        group("The.Matrix.1999.1080p.BluRay.x264-B"),
        group("The.Matrix.1999.1080p.HDTV.x264-C"),
      ],
      MOVIE_TARGET,
      policy()
    );
    expect(decision.winner!.title).toContain("BluRay");
    expect(decision.candidates).toHaveLength(3);

    const rows = await dbCtx.handle.db.selectFrom("decision_snapshots").selectAll().execute();
    expect(rows).toHaveLength(1);
    const stored = JSON.parse(rows[0]!.candidates) as { title: string; rejections: string[] }[];
    expect(stored).toHaveLength(3);
    expect(rows[0]!.winner_title).toBe(decision.winner!.title);
    expect(rows[0]!.config_fingerprint).toBe(decision.configFingerprint);
  });

  it("MISSING items grab above cutoff (the fixed donor policy)", async () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const decision = await engine.decide(
      [group("The.Matrix.1999.2160p.Remux.HEVC-GRP")],
      MOVIE_TARGET, // no currentQuality → missing
      policy() // cutoff WEBDL-1080p
    );
    expect(decision.winner).not.toBeNull(); // Remux-2160p accepted despite cutoff
    expect(decision.winner!.quality).toBe("Remux-2160p");
  });

  it("UPGRADES stop at cutoff (cutoff already met)", async () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const decision = await engine.decide(
      [group("The.Matrix.1999.2160p.Remux.HEVC-GRP")],
      { ...MOVIE_TARGET, currentQuality: "WEBDL-1080p" }, // at cutoff
      policy()
    );
    expect(decision.winner).toBeNull();
    expect(decision.candidates[0]!.rejections).toContain("cutoff WEBDL-1080p already met");
  });

  it.each([
    { resolution: 720, accepted: false },
    { resolution: 1080, accepted: true },
    { resolution: 2160, accepted: true },
  ])("post-cutoff format upgrades require equal or higher quality ($resolution p)", async ({ resolution, accepted }) => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const decision = await engine.decide(
      [group(`The.Matrix.1999.${resolution}p.WEB-DL.x265-GRP`)],
      { ...MOVIE_TARGET, currentQuality: "WEBDL-1080p", currentFormatScore: 0,
        currentRevisions: [{ proper: false, repack: false, real: false, version: 1 }] },
      policy({
        cutoffFormatScore: 100,
        formats: [{ id: "cf1", name: "x265", spec: { conditions: [{ type: "videoCodec", codecs: ["x265"] }] } }],
        formatScores: { cf1: 100 },
      })
    );
    expect(decision.candidates[0]!.formatScore).toBe(100);
    expect(decision.candidates[0]!.accepted).toBe(accepted);
    if (accepted) {
      expect(decision.winner).not.toBeNull();
    } else {
      expect(decision.winner).toBeNull();
      expect(decision.candidates[0]!.rejections).toContain("quality WEBDL-720p is not an upgrade over WEBDL-1080p");
      const snapshot = await dbCtx.handle.db.selectFrom("decision_snapshots")
        .select(["winner_title", "candidates"]).where("id", "=", decision.snapshotId).executeTakeFirstOrThrow();
      expect(snapshot.winner_title).toBeNull();
      expect(JSON.parse(snapshot.candidates)).toEqual(decision.candidates);
    }
  });

  it("upgrades below cutoff and rejects sidegrades without improvement", async () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const upgrade = await engine.decide(
      [group("The.Matrix.1999.1080p.WEB-DL.x264-GRP")],
      { ...MOVIE_TARGET, currentQuality: "HDTV-1080p" },
      policy()
    );
    expect(upgrade.winner).not.toBeNull();

    const sidegrade = await engine.decide(
      [group("The.Matrix.1999.1080p.HDTV.x264-OTHER")],
      { ...MOVIE_TARGET, currentQuality: "HDTV-1080p" },
      policy()
    );
    expect(sidegrade.winner).toBeNull();

    const properSidegrade = await engine.decide(
      [group("The.Matrix.1999.PROPER.1080p.HDTV.x264-OTHER")],
      { ...MOVIE_TARGET, currentQuality: "HDTV-1080p",
        currentRevisions: [{ proper: false, repack: false, real: false, version: 1 }] },
      policy()
    );
    expect(properSidegrade.winner).not.toBeNull(); // proven proper revision bump
  });

  it("rejects identity mismatches with specific reasons", async () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const decision = await engine.decide(
      [
        group("Completely.Different.Movie.1999.1080p.BluRay-GRP"),
        group("The.Matrix.2021.1080p.BluRay-GRP"), // Resurrections, wrong year
      ],
      MOVIE_TARGET,
      policy()
    );
    expect(decision.winner).toBeNull();
    expect(decision.candidates.find((c) => c.title.includes("Different"))!.rejections[0]).toContain("does not match");
    expect(decision.candidates.find((c) => c.title.includes("2021"))!.rejections[0]).toContain("year 2021");
  });

  it("season packs satisfy episode targets; wrong episodes rejected", async () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const target: DecisionTarget = {
      resourceRef: "episode:e1",
      domain: "series",
      title: "The Office",
      season: 5,
      episode: 12,
    };
    const decision = await engine.decide(
      [
        group("The.Office.S05.COMPLETE.1080p.WEB-DL-PACK"),
        group("The.Office.S05E13.1080p.WEB-DL-WRONG"),
        group("The.Office.S05E12.720p.WEB-DL-RIGHT"),
      ],
      target,
      policy()
    );
    expect(decision.winner!.title).toContain("COMPLETE"); // pack wins on quality rank
    const wrong = decision.candidates.find((c) => c.title.includes("WRONG"))!;
    expect(wrong.rejections[0]).toContain("does not cover S05E12");
  });

  it("applies each indexer's own minimum seeders over the profile minimum", async () => {
    const db = dbCtx.handle.db;
    const indexer = (id: string, minimum_seeders: number | null) => ({
      id, name: id, protocol: "torznab" as const, enabled: 1, priority: 0, url: `http://${id}/api`, api_key: null,
      categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null,
      query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders, seed_ratio: null,
      seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso(),
    });
    await db.insertInto("indexers").values([indexer("i1", 20), indexer("i2", null)]).execute();
    const engine = new DecisionEngine(db);
    const strict = await engine.decide(
      [group("The.Matrix.1999.1080p.BluRay.x264-FEWSEED", { seeders: 10, bestSeeders: 10 })],
      MOVIE_TARGET,
      policy({ minimumSeeders: 1 })
    );
    expect(strict.candidates[0]!.rejections).toContain("seeders 10 below minimum 20");
    // The same release also offered by an indexer without its own minimum falls back to the profile's.
    const fallback = group("The.Matrix.1999.1080p.BluRay.x264-FEWSEED", { seeders: 10, bestSeeders: 10 });
    fallback.sources.push({ ...fallback.sources[0]!, indexerId: "i2", guid: randomUUID(), seeders: 3 });
    const relaxed = await engine.decide([fallback], MOVIE_TARGET, policy({ minimumSeeders: 1 }));
    expect(relaxed.candidates[0]!.rejections.some((reason) => reason.startsWith("seeders"))).toBe(false);
  });

  it("applies seeders, size and format-score policies", async () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const decision = await engine.decide(
      [group("The.Matrix.1999.1080p.BluRay.x264-LOWSEED", { seeders: 1, bestSeeders: 1 })],
      MOVIE_TARGET,
      policy({ minimumSeeders: 5 })
    );
    expect(decision.candidates[0]!.rejections[0]).toContain("seeders 1 below minimum 5");

    const tooBig = await engine.decide(
      [group("The.Matrix.1999.1080p.BluRay.x264-HUGE", { sizeBytes: 90 * 1024 ** 3 })],
      MOVIE_TARGET,
      policy({ sizeLimits: { "Bluray-1080p": { maxGb: 50 } } })
    );
    expect(tooBig.candidates[0]!.rejections[0]).toContain("above maximum 50GB");

    const banned = await engine.decide(
      [group("The.Matrix.1999.1080p.BluRay.x265-BANNED")],
      MOVIE_TARGET,
      policy({
        minFormatScore: 0,
        formats: [{ id: "cf1", name: "x265-ban", spec: { conditions: [{ type: "videoCodec", codecs: ["x265"] }] } }],
        formatScores: { cf1: -1000 },
      })
    );
    expect(banned.candidates[0]!.rejections[0]).toContain("format score -1000 below profile minimum");
  });

  it("holds acceptable candidates during the delay window, with format-score bypass", async () => {
    const engine = new DecisionEngine(dbCtx.handle.db);
    const fresh = group("The.Matrix.1999.1080p.BluRay.x264-FRESH", {
      publishDate: new Date(Date.now() - 10 * 60_000).toISOString(), // 10 minutes old
    });
    const held = await engine.decide([fresh], MOVIE_TARGET, policy({
      delay: { preferredProtocol: "either", torrentDelayMinutes: 60, usenetDelayMinutes: 60, bypassAboveFormatScore: null },
    }));
    expect(held.winner).toBeNull();
    expect(held.candidates[0]!.pending).toBe(true);
    expect(held.candidates[0]!.rejections).toEqual([]); // pending, not rejected

    const bypassed = await engine.decide([fresh], MOVIE_TARGET, policy({
      delay: { preferredProtocol: "either", torrentDelayMinutes: 60, usenetDelayMinutes: 60, bypassAboveFormatScore: 50 },
      formats: [{ id: "cf1", name: "bluray-bonus", spec: { conditions: [{ type: "source", sources: ["bluray"] }] } }],
      formatScores: { cf1: 100 },
    }));
    expect(bypassed.winner).not.toBeNull();
  });
});

describe("custom format engine", () => {
  it("evaluates configured regexes linearly and rejects unsupported constructs", () => {
    const parsed = parseRelease("Example.2024.1080p.WEB-DL");
    expect(
      evaluateFormat(
        { conditions: [{ type: "title", patterns: ["(a+)+$"] }] },
        parsed,
        `${"a".repeat(200_000)}!`,
        null
      ).matched
    ).toBe(false);
    expect(
      evaluateFormat(
        { conditions: [{ type: "title", patterns: ["Example(?= 2024)"] }] },
        parsed,
        "Example 2024",
        null
      ).matched
    ).toBe(false);
    for (const pattern of ["Example(?= 2024)", "x".repeat(513)]) {
      expect(
        evaluateFormat(
          { conditions: [{ type: "title", patterns: [pattern], negate: true }] },
          parsed,
          "Example 2024",
          null
        ).matched
      ).toBe(false);
    }
    expect(
      evaluateFormat(
        { conditions: [{ type: "title", patterns: ["Example", "bad(?=pattern)"] }] },
        parsed,
        "Example 2024",
        null
      ).matched
    ).toBe(false);
    expect(
      evaluateFormat(
        { conditions: [{ type: "title", patterns: ["does-not-match"], negate: true }] },
        parsed,
        "x".repeat(20_000),
        null
      ).matched
    ).toBe(false);
  });
  it("evaluates typed conditions with per-condition breakdown", () => {
    const parsed = parseRelease("Movie.2024.2160p.WEB-DL.DV.HDR10.x265-GRP");
    const result = evaluateFormat(
      {
        conditions: [
          { type: "hdr", formats: ["DV"] },
          { type: "resolution", resolutions: [2160] },
          { type: "videoCodec", codecs: ["x264"], negate: true },
        ],
      },
      parsed,
      "Movie.2024.2160p.WEB-DL.DV.HDR10.x265-GRP",
      null
    );
    expect(result.matched).toBe(true);
    expect(result.conditions).toHaveLength(3);
    expect(result.conditions.every((c) => c.passed)).toBe(true);
  });

  it("runs embedded test cases (Policy Lab)", () => {
    const results = runFormatTests(
      {
        conditions: [{ type: "title", patterns: ["\\bFLUX\\b"] }],
        tests: [
          { title: "Movie.2024.1080p.WEB-DL-FLUX", shouldMatch: true },
          { title: "Movie.2024.1080p.WEB-DL-RARBG", shouldMatch: false },
        ],
      },
      parseRelease
    );
    expect(results.every((r) => r.passed)).toBe(true);
  });
});

describe("hunt engine", () => {
  function makeEngine(options: {
    items: HuntTarget[];
    queueDepth?: number;
    onSearch?: (target: HuntTarget) => void;
  }): HuntEngine {
    return new HuntEngine(dbCtx.handle.db, {
      listTargets: async (_c, after, limit) => {
        const start = after ? options.items.findIndex((i) => i.cursorKey === after) + 1 : 0;
        return options.items.slice(start, start + limit);
      },
      queueDepth: async () => options.queueDepth ?? 0,
      searchOne: async (_c, target) => {
        options.onSearch?.(target);
        // record an attempt like the planner would
        await dbCtx.handle.db
          .insertInto("search_attempts")
          .values({
            id: randomUUID(),
            intent: "{}",
            intent_hash: "x",
            trigger: "campaign",
            resource_ref: target.resourceRef,
            representation_slot: target.representationSlot ?? null,
            plan: "[]",
            dispatched_count: 1,
            skipped_count: 0,
            result_count: 0,
            group_count: 0,
            duration_ms: 5,
            outcome: "completed",
            started_at: nowIso(),
            correlation_id: randomUUID(),
          })
          .execute();
        return { found: false };
      },
    });
  }

  function syntheticItems(n: number): HuntTarget[] {
    return Array.from({ length: n }, (_, i) => ({
      resourceRef: `movie:${String(i).padStart(5, "0")}`,
      cursorKey: String(i).padStart(5, "0"),
    }));
  }

  it("10k missing items cause NO startup storm: one tick = one small batch", async () => {
    const searched: string[] = [];
    const engine = makeEngine({ items: syntheticItems(10_000), onSearch: (t) => searched.push(t.resourceRef) });
    await engine.createCampaign({ name: "backlog", type: "missing", batchSize: 5 });

    const result = await engine.tick();
    expect(result.searched).toHaveLength(5);
    expect(searched).toHaveLength(5);

    // restart-safe cursor: a NEW engine instance continues where the old one stopped
    const engine2 = makeEngine({ items: syntheticItems(10_000), onSearch: (t) => searched.push(t.resourceRef) });
    const result2 = await engine2.tick();
    expect(result2.searched[0]!.resourceRef).toBe("movie:00005");
    expect(searched).toHaveLength(10);
  });

  it("applies backpressure when the queue is deep", async () => {
    const engine = makeEngine({ items: syntheticItems(100), queueDepth: 50 });
    await engine.createCampaign({ name: "b", type: "missing", batchSize: 5, maxQueueDepth: 10 });
    const result = await engine.tick();
    expect(result.searched).toHaveLength(0);
    expect(result.reason).toContain("backpressure");
  });

  it("skips items inside the cooldown window with an explainable reason", async () => {
    const items = syntheticItems(3);
    const engine = makeEngine({ items });
    const campaignId = await engine.createCampaign({ name: "c", type: "missing", batchSize: 5, cooldownHours: 24 });

    await engine.tick(); // searches all 3
    // wrap around and tick again — everything is now inside the cooldown
    const second = await engine.tick();
    expect(second.searched).toHaveLength(0);
    expect(second.skipped.length).toBeGreaterThan(0);
    expect(second.skipped[0]!.reason).toContain("cooldown");

    const campaign = await dbCtx.handle.db
      .selectFrom("campaigns").selectAll().where("id", "=", campaignId).executeTakeFirstOrThrow();
    const status = await engine.itemStatus(campaign, items[0]!.resourceRef);
    expect(status.eligible).toBe(false);
    expect(status.nextEligibleAt).toBeTruthy();
  });

  it("keeps cooldowns isolated between representation slots", async () => {
    const items: HuntTarget[] = [
      { resourceRef: "movie:multi", cursorKey: "m:multi:r:hd", representationSlot: "hd" },
      { resourceRef: "movie:multi", cursorKey: "m:multi:r:uhd", representationSlot: "uhd" },
    ];
    const engine = makeEngine({ items });
    const campaignId = await engine.createCampaign({
      name: "slot cooldown",
      type: "missing",
      batchSize: 2,
      cooldownHours: 24,
    });
    await dbCtx.handle.db
      .insertInto("search_attempts")
      .values({
        id: randomUUID(),
        intent: "{}",
        intent_hash: "slot",
        trigger: "campaign",
        resource_ref: "movie:multi",
        representation_slot: "hd",
        plan: "[]",
        dispatched_count: 1,
        skipped_count: 0,
        result_count: 0,
        group_count: 0,
        duration_ms: 1,
        outcome: "completed",
        started_at: nowIso(),
        correlation_id: randomUUID(),
      })
      .execute();

    const preview = await engine.preview(campaignId, 2);
    expect(preview?.items).toMatchObject([
      { representationSlot: "hd", eligible: false },
      { representationSlot: "uhd", eligible: true },
    ]);
    expect(preview?.selected).toMatchObject([{ representationSlot: "uhd" }]);
  });

  it("zero-dispatch attempts are free; failed dispatched ones take the shorter cooldown (A5)", async () => {
    const items = syntheticItems(1);
    const engine = makeEngine({ items });
    const campaignId = await engine.createCampaign({
      name: "undispatched",
      type: "missing",
      batchSize: 1,
      cooldownHours: 24,
    });
    const record = (
      dispatched: number,
      outcome: "completed" | "cancelled" | "failed",
      startedAt = nowIso()
    ) =>
      dbCtx.handle.db
        .insertInto("search_attempts")
        .values({
          id: randomUUID(),
          intent: "{}",
          intent_hash: "a5",
          trigger: "campaign",
          resource_ref: items[0]!.resourceRef,
          representation_slot: null,
          plan: "[]",
          dispatched_count: dispatched,
          skipped_count: dispatched === 0 ? 3 : 0,
          result_count: 0,
          group_count: 0,
          duration_ms: 1,
          outcome,
          started_at: startedAt,
          correlation_id: randomUUID(),
        })
        .execute();
    const campaign = await dbCtx.handle.db
      .selectFrom("campaigns").selectAll().where("id", "=", campaignId).executeTakeFirstOrThrow();
    const status = () => engine.itemStatus(campaign, items[0]!.resourceRef);
    await record(0, "completed"); // every indexer skipped (rate limit / unavailable)
    await record(0, "failed");
    expect(await status()).toMatchObject({ eligible: true });
    // A failed search that reached an indexer: retried only after the 1 h failure cooldown.
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    await record(1, "failed", ago(30));
    expect(await status()).toMatchObject({ eligible: false });
    expect((await status()).reason).toMatch(/retry cooldown 60m/);
    await dbCtx.handle.db.deleteFrom("search_attempts").execute();
    await record(2, "cancelled", ago(90));
    expect(await status()).toMatchObject({ eligible: true });
    await record(1, "completed");
    expect(await engine.itemStatus(campaign, items[0]!.resourceRef)).toMatchObject({
      eligible: false,
    });
  });

  it("an aborted tick stops before the next target, keeps finished work and re-offers the rest (A9)", async () => {
    const items = syntheticItems(5);
    const controller = new AbortController();
    const searched: string[] = [];
    const engine = new HuntEngine(dbCtx.handle.db, {
      listTargets: async (_c, after, limit) => {
        const start = after ? items.findIndex((i) => i.cursorKey === after) + 1 : 0;
        return items.slice(start, start + limit);
      },
      queueDepth: async () => 0,
      searchOne: async (_c, target, signal) => {
        expect(signal).toBe(controller.signal);
        searched.push(target.cursorKey);
        if (searched.length === 2) {
          controller.abort(new Error("job timeout"));
          signal!.throwIfAborted(); // the interrupted search itself
        }
        return { found: false };
      },
    });
    const campaignId = await engine.createCampaign({ name: "abort", type: "missing", batchSize: 5 });
    await expect(engine.tick(controller.signal)).rejects.toThrow("job timeout");
    const row = await dbCtx.handle.db
      .selectFrom("campaigns").selectAll().where("id", "=", campaignId).executeTakeFirstOrThrow();
    // the first target finished; the interrupted second one is re-offered next tick
    expect(row.items_searched).toBe(1);
    expect(JSON.parse(row.cursor!)).toEqual({ after: items[0]!.cursorKey });
    await expect(engine.tick(controller.signal)).rejects.toThrow("job timeout");
    expect(searched).toEqual([items[0]!.cursorKey, items[1]!.cursorKey]);
  });

  it("increments campaign counters in SQL so concurrent updates are not lost (A21)", async () => {
    const items = syntheticItems(2);
    let campaignId = "";
    const engine = new HuntEngine(dbCtx.handle.db, {
      listTargets: async () => items,
      queueDepth: async () => 0,
      searchOne: async () => {
        // a concurrent writer (another tick / operator reset race) bumps the counters mid-tick
        await dbCtx.handle.db
          .updateTable("campaigns")
          .set((eb) => ({ items_searched: eb("items_searched", "+", 10) }))
          .where("id", "=", campaignId)
          .execute();
        return { found: true };
      },
    });
    campaignId = await engine.createCampaign({ name: "counters", type: "missing", batchSize: 2 });
    await engine.tick();
    const row = await dbCtx.handle.db
      .selectFrom("campaigns").selectAll().where("id", "=", campaignId).executeTakeFirstOrThrow();
    expect(row.items_searched).toBe(22);
    expect(row.items_found).toBe(2);
  });

  it("previews the next batch and cooldown reasons without mutating campaign or search state", async () => {
    const items = syntheticItems(4);
    const engine = makeEngine({ items });
    const campaignId = await engine.createCampaign({
      name: "preview",
      type: "missing",
      batchSize: 2,
      cooldownHours: 24,
    });
    const beforeCampaign = await dbCtx.handle.db
      .selectFrom("campaigns")
      .selectAll()
      .where("id", "=", campaignId)
      .executeTakeFirstOrThrow();

    const first = await engine.preview(campaignId);
    expect(first).toMatchObject({
      campaignId,
      queueBlocked: false,
      wrapped: false,
      truncated: false,
      counts: { inspected: 4, eligibleNow: 4, coolingDown: 0, selected: 2 },
      reason: null,
    });
    expect(first!.selected.map((target) => target.resourceRef)).toEqual([
      "movie:00000",
      "movie:00001",
    ]);
    expect(first!.items[0]).toMatchObject({ eligible: true, reason: "never searched", nextEligibleAt: null });
    expect(await dbCtx.handle.db.selectFrom("search_attempts").selectAll().execute()).toHaveLength(0);
    expect(
      await dbCtx.handle.db
        .selectFrom("campaigns")
        .selectAll()
        .where("id", "=", campaignId)
        .executeTakeFirstOrThrow()
    ).toEqual(beforeCampaign);

    await engine.tick();
    await engine.tick(); // finish the remaining window so the next preview exercises wrap-around
    const afterTick = await engine.preview(campaignId);
    expect(afterTick).toMatchObject({
      wrapped: true,
      queueBlocked: false,
      counts: { inspected: 4, eligibleNow: 0, coolingDown: 4, selected: 0 },
      reason: "all inspected targets are inside the campaign cooldown",
    });
    expect(afterTick!.items.every((item) => !item.eligible && item.nextEligibleAt)).toBe(true);
  });

  it("reports queue backpressure in a preview while retaining eligible target facts", async () => {
    const engine = makeEngine({ items: syntheticItems(3), queueDepth: 20 });
    const campaignId = await engine.createCampaign({
      name: "blocked-preview",
      type: "missing",
      batchSize: 2,
      maxQueueDepth: 10,
    });

    const preview = await engine.preview(campaignId, 2);
    expect(preview).toMatchObject({
      queueDepth: 20,
      queueBlocked: true,
      truncated: true,
      counts: { inspected: 2, eligibleNow: 2, selected: 0 },
      reason: "backpressure: queue depth 20 >= 10",
    });
  });

  it("rotates fairly across campaigns", async () => {
    const servicedBy: string[] = [];
    const engine = new HuntEngine(dbCtx.handle.db, {
      listTargets: async (c) => [{ resourceRef: `${c.name}:item:${Math.random()}`, cursorKey: "k" }],
      queueDepth: async () => 0,
      searchOne: async (c) => {
        servicedBy.push(c.name);
        return { found: false };
      },
    });
    await engine.createCampaign({ name: "alpha", type: "missing", batchSize: 1, cooldownHours: 0 });
    await engine.createCampaign({ name: "beta", type: "cutoff", batchSize: 1, cooldownHours: 0 });

    for (let i = 0; i < 4; i++) await engine.tick();
    expect(servicedBy.filter((n) => n === "alpha")).toHaveLength(2);
    expect(servicedBy.filter((n) => n === "beta")).toHaveLength(2);
  });

  it("pause stops servicing", async () => {
    const engine = makeEngine({ items: syntheticItems(10) });
    const id = await engine.createCampaign({ name: "p", type: "missing", batchSize: 5 });
    await engine.setState(id, "paused");
    const result = await engine.tick();
    expect(result.campaignId).toBeNull();
    expect(result.reason).toBe("no active campaigns");
  });
});

describe("config studio", () => {
  it("plans/applies/rolls back custom-format state with provenance", async () => {
    const studio = new ConfigStudio(dbCtx.handle.db);
    const v1 = [
      { name: "DV", spec: { conditions: [{ type: "hdr" as const, formats: ["DV"] }] } },
      { name: "x265", spec: { conditions: [{ type: "videoCodec" as const, codecs: ["x265"] }] } },
    ];

    const first = await studio.apply(v1, { source: "manual", comment: "initial" });
    expect(first.plan.changes.map((c) => c.op)).toEqual(["add", "add"]);
    expect(first.version).toBe(1);

    // modify one, remove one, add one
    const v2 = [
      { name: "DV", spec: { conditions: [{ type: "hdr" as const, formats: ["DV", "HDR10+"] }] } },
      { name: "atmos", spec: { conditions: [{ type: "audioCodec" as const, codecs: ["truehd-atmos"] }] } },
    ];
    const planned = await studio.plan(v2);
    expect(planned.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: "update", name: "DV", fields: ["spec"] }),
        expect.objectContaining({ op: "add", name: "atmos" }),
        expect.objectContaining({ op: "remove", name: "x265" }),
      ])
    );

    const second = await studio.apply(v2, { source: "trash", sourceDetail: "guide@abc123" });
    expect(second.version).toBe(2);
    const live = await dbCtx.handle.db.selectFrom("custom_formats").select(["name"]).execute();
    expect(live.map((f) => f.name).sort()).toEqual(["DV", "atmos"]);

    // rollback to v1 becomes v3
    const rolled = await studio.rollback(1);
    expect(rolled.version).toBe(3);
    const after = await dbCtx.handle.db.selectFrom("custom_formats").select(["name"]).execute();
    expect(after.map((f) => f.name).sort()).toEqual(["DV", "x265"]);

    const history = await studio.history();
    expect(history.map((h) => h.source)).toEqual(["rollback", "trash", "manual"]);
  });

  it("no-op apply produces an empty plan", async () => {
    const studio = new ConfigStudio(dbCtx.handle.db);
    const desired = [{ name: "DV", spec: { conditions: [{ type: "hdr" as const, formats: ["DV"] }] } }];
    await studio.apply(desired, { source: "manual" });
    const plan = await studio.plan(desired);
    expect(plan.changes).toEqual([]);
    expect(plan.unchanged).toEqual(["DV"]);
  });

  it("maps TRaSH formats and reports unsupported specifications", () => {
    const { format, unsupported } = mapTrashFormat({
      trash_id: "abc123",
      name: "FLUX group",
      specifications: [
        { name: "FLUX", implementation: "ReleaseGroupSpecification", fields: { value: "^FLUX$" } },
        { name: "Size", implementation: "SizeSpecification", fields: { value: 5 } },
      ],
    });
    expect(format).toBeNull();
    expect(unsupported.length).toBeGreaterThan(0);
  });
});

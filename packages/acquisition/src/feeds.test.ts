import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import type { RawRelease } from "@mediarr/indexers";
import { JobEngine } from "@mediarr/jobs";
import { FeedCatchup, candidateKey } from "./feeds.js";
import { ReleasePushService } from "./release-push.js";

const rel = (title: string, over: Partial<RawRelease> = {}): RawRelease => ({ indexerId: "idx", indexerName: "Idx", title, guid: `guid:${title}`, downloadUrl: `http://x/${title}.torrent`, magnetUrl: null, infohash: null, sizeBytes: 1000, publishDate: "2024-03-01T00:00:00Z", seeders: 10, leechers: 1, categories: [2000], flags: [], ...over });

for (const dialect of await testDialects()) {
  describe(`FeedCatchup [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let feeds: FeedCatchup;
    beforeEach(async () => {
      ctx = await dialect.create();
      feeds = new FeedCatchup(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("processes new items, is idempotent on replay, and persists the cursor", async () => {
      const page = [rel("Movie C 2024"), rel("Movie B 2024"), rel("Movie A 2024")];
      const first = await feeds.process("indexer:1", page);
      expect(first.processed).toHaveLength(3);
      // replay the SAME page → nothing new (durable dedupe)
      const second = await feeds.process("indexer:1", page);
      expect(second.processed).toHaveLength(0);
      const cursor = await feeds.cursor("indexer:1");
      expect(cursor!.last_seen_key).toBe(candidateKey(page[0]!));
    });

    it("catches up only the NEW items after downtime (overlap tolerated)", async () => {
      await feeds.process("indexer:1", [rel("Old 1"), rel("Old 2")]);
      // next poll: page overlaps (Old 1 still present) + two new ones
      const next = await feeds.process("indexer:1", [rel("New 2"), rel("New 1"), rel("Old 1"), rel("Old 2")]);
      expect(next.processed.map((r) => r.title)).toEqual(["New 2", "New 1"]);
      expect(next.gapDetected).toBe(false); // last-seen (Old 1) still on the page
    });

    it("flags an unrecoverable gap when the last-seen item rolled off the page", async () => {
      await feeds.process("indexer:1", [rel("Item 1")]); // cursor → Item 1
      const g = await feeds.process("indexer:1", [rel("Item 9"), rel("Item 8")]); // Item 1 gone
      expect(g.gapDetected).toBe(true);
    });

    it("bounds catch-up and reports remaining", async () => {
      const page = Array.from({ length: 5 }, (_, i) => rel(`R${i}`));
      const r = await feeds.process("indexer:1", page, { maxItems: 2 });
      expect(r.processed).toHaveLength(2);
      expect(r.remaining).toBe(3);
    });
  });

  describe(`ReleasePushService [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
      const now = nowIso();
      const id = randomUUID();
      await ctx.handle.db.insertInto("media_identities").values({ id, kind: "movie", created_at: now, updated_at: now }).execute();
      await ctx.handle.db.insertInto("movies").values({ identity_id: id, title: "Dune", sort_title: "dune", year: 2021, status: "released", monitored: 1, monitor_policy: null, representation_profile_id: null, added_at: now, updated_at: now }).execute();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    const svc = (opts: { min?: number | null } = {}) => {
      const enqueued: { type: string }[] = [];
      const service = new ReleasePushService({ db: ctx.handle.db, enqueue: async (type) => { enqueued.push({ type }); return "job-1"; }, defaultMinResolution: opts.min ?? null });
      return { service, enqueued };
    };

    it("rejects a release that matches no monitored item (explainable)", async () => {
      const { service } = svc();
      const r = await service.ingest({ source: "autobrr", title: "Unknown Movie 2020 1080p WEB-DL" });
      expect(r.accepted).toBe(false);
      expect(r.reason).toMatch(/no monitored item/);
    });

    it("rejects below the effective minimum resolution (explainable, not HTTP 200)", async () => {
      const { service, enqueued } = svc({ min: 2160 });
      const r = await service.ingest({ source: "autobrr", title: "Dune 2021 1080p BluRay x264-GROUP" });
      expect(r.accepted).toBe(false);
      expect(r.reason).toMatch(/quality below 2160p minimum/);
      expect(enqueued).toHaveLength(0);
    });

    it("accepts a matching release and enters the normal decision flow", async () => {
      const { service, enqueued } = svc({ min: 1080 });
      const r = await service.ingest({ source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-GROUP" });
      expect(r.accepted).toBe(true);
      expect(r.matched).toMatch(/^movie:/);
      expect(enqueued.map((e) => e.type)).toEqual(["acquire.search"]);
      expect(r.acquisition).toMatch(/queued acquire.search/);
    });

    it("dry-run performs NO acquisition", async () => {
      const { service, enqueued } = svc({ min: 1080 });
      const r = await service.ingest({ source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-GROUP" }, { dryRun: true });
      expect(r.wouldAcquire).toBe(true);
      expect(r.dryRun).toBe(true);
      expect(enqueued).toHaveLength(0);
    });

    it("idempotency: a repeated push with the same key replays the prior outcome (no double acquire)", async () => {
      const { service, enqueued } = svc({ min: 1080 });
      const first = await service.ingest({ source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-GROUP" }, { idempotencyKey: "abc" });
      const again = await service.ingest({ source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-GROUP" }, { idempotencyKey: "abc" });
      expect(again.replay).toBe(true);
      expect(again.eventId).toBe(first.eventId);
      expect(enqueued).toHaveLength(1); // acquired once, not twice
    });

    it("V4-R1: two CONCURRENT identical pushes (no replay key) enqueue exactly ONE logical search", async () => {
      // a REAL JobEngine so the DB `jobs_active_idempotency` unique index actually adjudicates the race
      // (the mock enqueue above cannot — the point of R1 is the DB-level atomic reservation).
      const engine = new JobEngine(ctx.handle.db);
      const service = new ReleasePushService({
        db: ctx.handle.db,
        enqueue: (type, payload, options) => engine.enqueue(type, payload, options),
        defaultMinResolution: 1080,
      });
      const push = { source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-GROUP" };
      // fire both ingests concurrently. Depending on interleaving, either BOTH pass the pre-write
      // duplicate SELECT (both accept; the JobEngine idempotency key coalesces to one job), OR one
      // commits its feed_seen first and the other observes it and returns a "duplicate" (accepted=false,
      // no enqueue). BOTH interleavings are correct — the invariant is EXACTLY ONE logical search.
      const [a, b] = await Promise.all([service.ingest(push), service.ingest(push)]);

      // THE invariant: exactly ONE acquire.search job for the target (the racing loser is either handed
      // the winner's job id or short-circuits as a duplicate). Never two searches.
      const jobs = await ctx.handle.db.selectFrom("jobs").select(["id"]).where("type", "=", "acquire.search").execute();
      expect(jobs).toHaveLength(1);
      // at least one push entered the flow, and every accepted push points at that single job
      const accepted = [a, b].filter((r) => r.accepted);
      expect(accepted.length).toBeGreaterThanOrEqual(1);
      for (const r of accepted) expect(r.acquisition).toContain(jobs[0]!.id);
      // the other push, if not accepted, is an explainable duplicate — never a second search
      for (const r of [a, b].filter((r) => !r.accepted)) expect(r.reason).toMatch(/already seen|duplicate/i);
    });

    it("V4-R1 (V5-F16): a re-push after a crash BETWEEN enqueue and the feed_seen write reuses the active job (exactly once)", async () => {
      const engine = new JobEngine(ctx.handle.db);
      const service = new ReleasePushService({
        db: ctx.handle.db,
        enqueue: (type, payload, options) => engine.enqueue(type, payload, options),
        defaultMinResolution: 1080,
      });
      const push = { source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-GROUP" };
      const first = await service.ingest(push); // enqueues acquire.search AND writes feed_seen
      expect(first.accepted).toBe(true);
      // simulate a crash that committed the enqueue but LOST the feed_seen write
      const key = candidateKey({ infohash: null, guid: null, title: push.title });
      await ctx.handle.db.deleteFrom("feed_seen").where("candidate_key", "=", key).execute();
      // the retry passes the (now-empty) duplicate SELECT and re-enqueues — but the idempotency key means
      // the STILL-ACTIVE job is reused, never a second logical search.
      const retry = await service.ingest(push);
      expect(retry.accepted).toBe(true);
      const jobs = await ctx.handle.db.selectFrom("jobs").select(["id"]).where("type", "=", "acquire.search").execute();
      expect(jobs).toHaveLength(1);
      expect(retry.acquisition).toContain(jobs[0]!.id);
    });
  });
}

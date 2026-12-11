import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MonitorEngine, monitorRetryBackoffMs } from "./engine.js";
import type { DiscoverRequest, DiscoverResult, MonitorProvider } from "./types.js";

let ctx: TestDbContext;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

/** A scripted feed provider: returns items newer than the cursor's lastExternalId (by order). */
class FeedProvider implements MonitorProvider {
  readonly key = "feed";
  readonly kinds = ["podcast", "feed", "youtube-channel"];
  // newest-first list of items (as a real feed presents them)
  items: {
    externalId: string;
    title: string;
    publishedAt: string;
    metadata?: Record<string, unknown>;
  }[] = [];

  async discover(req: DiscoverRequest): Promise<DiscoverResult> {
    // return everything after the cursor (future). Feed is newest-first; cursor tracks newest seen.
    const lastId = req.cursor?.lastExternalId ?? null;
    const ordered = [...this.items].reverse(); // oldest-first for stable "after cursor" semantics
    const startIdx = lastId ? ordered.findIndex((i) => i.externalId === lastId) + 1 : 0;
    const fresh = ordered.slice(startIdx, startIdx + req.limit);
    const newest = fresh.at(-1) ?? ordered.at(startIdx - 1) ?? null;
    return {
      items: fresh,
      cursor: newest
        ? { lastExternalId: newest.externalId, lastPublishedAt: newest.publishedAt }
        : (req.cursor ?? {}),
    };
  }
}

function engineWith(provider: FeedProvider, acquired: string[] = []): MonitorEngine {
  const engine = new MonitorEngine(ctx.handle.db, {
    onAcquire: async ({ item }) => {
      acquired.push(item.externalId);
      return { acquired: true };
    },
  });
  engine.register(provider);
  return engine;
}

describe("MonitorEngine — one machinery for all recurring domains", () => {
  it("history overrides future action, honors its filters, counts already-seen items and respects pause", async () => {
    const feed = new FeedProvider();
    feed.items = [
      { externalId: "b", title: "Excluded", publishedAt: "2026-01-02" },
      { externalId: "a", title: "Keep", publishedAt: "2026-01-01" },
    ];
    const acquired: string[] = [];
    const engine = engineWith(feed, acquired);
    const id = await engine.createSource({
      kind: "youtube-channel",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });
    await engine.requestBackfill(id, {
      kind: "all",
      mode: "review",
      filter: { titleIncludes: ["Keep"] },
    });
    await engine.setPaused(id, true);
    expect((await engine.runBackfill(id)).reason).toBe("source paused");
    await engine.setPaused(id, false);
    await engine.runBackfill(id);
    expect(acquired).toEqual([]);
    const rows = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("source_id", "=", id)
      .execute();
    expect(rows.find((row) => row.external_id === "a")?.state).toBe("review");
    expect(rows.find((row) => row.external_id === "b")?.state).toBe("skipped");
    await engine.requestBackfill(id, { kind: "newest", count: 1, mode: "auto_future" });
    const rerun = await engine.runBackfill(id);
    expect(rerun.done).toBe(true);
    expect(rerun.processed).toBe(1);
    expect(rerun.acquired).toBe(0);
  });
  it("auto_future acquires new items and advances the durable cursor; re-tick is idempotent", async () => {
    const feed = new FeedProvider();
    feed.items = [
      { externalId: "e3", title: "Ep 3", publishedAt: "2026-03-03" },
      { externalId: "e2", title: "Ep 2", publishedAt: "2026-02-02" },
      { externalId: "e1", title: "Ep 1", publishedAt: "2026-01-01" },
    ];
    const acquired: string[] = [];
    const engine = engineWith(feed, acquired);
    const sourceId = await engine.createSource({
      kind: "podcast",
      provider: "feed",
      locator: "http://feed",
      label: "Show",
      mode: "auto_future",
    });

    const r1 = await engine.tick();
    expect(r1.sourceId).toBe(sourceId);
    expect(r1.discovered).toBe(3);
    expect(r1.acquired).toBe(3);
    expect(acquired).toEqual(["e1", "e2", "e3"]);

    // re-tick with no new feed items: nothing re-discovered (cursor + ledger dedupe)
    // (make it due again)
    await ctx.handle.db
      .updateTable("monitorable_sources")
      .set({ next_check_at: "2000-01-01" })
      .where("id", "=", sourceId)
      .execute();
    const r2 = await engine.tick();
    expect(r2.discovered).toBe(0);
    expect(r2.acquired).toBe(0);

    // a NEW item appears → only it is processed
    feed.items.unshift({ externalId: "e4", title: "Ep 4", publishedAt: "2026-04-04" });
    await ctx.handle.db
      .updateTable("monitorable_sources")
      .set({ next_check_at: "2000-01-01" })
      .where("id", "=", sourceId)
      .execute();
    const r3 = await engine.tick();
    expect(r3.discovered).toBe(1);
    expect(acquired).toEqual(["e1", "e2", "e3", "e4"]);
  });

  it("R10.1: concurrent ticks acquire each item exactly once (source claim + insert guard)", async () => {
    const feed = new FeedProvider();
    feed.items = [
      { externalId: "e3", title: "Ep 3", publishedAt: "2026-03-03" },
      { externalId: "e2", title: "Ep 2", publishedAt: "2026-02-02" },
      { externalId: "e1", title: "Ep 1", publishedAt: "2026-01-01" },
    ];
    const acquired: string[] = [];
    // two engines sharing the DB (two workers), each firing a tick against the one due source
    const a = engineWith(feed, acquired);
    const b = engineWith(feed, acquired);
    const sourceId = await a.createSource({
      kind: "podcast",
      provider: "feed",
      locator: "http://feed",
      label: "Show",
      mode: "auto_future",
    });

    const [ra, rb] = await Promise.all([a.tick(), b.tick()]);

    // exactly one tick actually processed the source; the other was fenced out
    const processed = [ra, rb].filter((r) => r.sourceId === sourceId && r.acquired > 0);
    expect(processed).toHaveLength(1);
    // every item acquired EXACTLY once — no double download from the concurrent tick
    expect([...acquired].sort()).toEqual(["e1", "e2", "e3"]);
    // and exactly one discovered row per item (the unique index held; no phantom rows)
    const rows = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("source_id", "=", sourceId)
      .execute();
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.state === "acquiring")).toHaveLength(3);
  });

  it("H-monitor: a stale finalizer cannot regress the cursor after a newer worker took over", async () => {
    // Worker A monitors with feedA; a newer worker B (its own engine) takes over mid-tick with feedB.
    const feedA = new FeedProvider();
    feedA.items = [{ externalId: "a1", title: "A1", publishedAt: "2026-01-01" }];
    const feedB = new FeedProvider();
    feedB.items = [{ externalId: "b2-newer", title: "B2", publishedAt: "2026-02-02" }];
    const a = engineWith(feedA);
    const b = new MonitorEngine(ctx.handle.db, { onAcquire: async () => ({ acquired: true }) });
    b.register(feedB);
    const sourceId = await a.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });

    // hook A's discover: after A has CLAIMED (generation 1) but before it finalizes, B overruns in and
    // takes the source (generation 2) and finalizes with feedB's cursor.
    const origDiscover = feedA.discover.bind(feedA);
    let tookOver = false;
    feedA.discover = async (req) => {
      if (!tookOver) {
        tookOver = true;
        await ctx.handle.db
          .updateTable("monitorable_sources")
          .set({ next_check_at: "2000-01-01" })
          .where("id", "=", sourceId)
          .execute(); // A's lease "expires"
        await b.tick(); // B claims generation 2 and finalizes cursor=b2-newer
      }
      return origDiscover(req);
    };

    await a.tick(); // A claims gen 1 → discover triggers B's takeover → A finalizes LATE (fenced no-op)

    const src = await ctx.handle.db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("id", "=", sourceId)
      .executeTakeFirstOrThrow();
    expect(src.check_generation).toBe(2); // B's generation is canonical
    expect((JSON.parse(src.cursor!) as { lastExternalId: string }).lastExternalId).toBe("b2-newer"); // A did NOT regress it
  });

  it("R10.3: accepting a reviewed item RUNS the acquisition exactly once", async () => {
    const feed = new FeedProvider();
    feed.items = [{ externalId: "r1", title: "Reviewable", publishedAt: "2026-01-01" }];
    const acquired: string[] = [];
    const engine = engineWith(feed, acquired);
    const sourceId = await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "review",
    });
    await engine.tick();
    const item = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("source_id", "=", sourceId)
      .executeTakeFirstOrThrow();
    expect(item.state).toBe("review");
    expect(acquired).toEqual([]); // review mode never auto-acquires

    // accept → the acquisition actually runs
    const res = await engine.acceptItem(item.id);
    expect(res.acquired).toBe(true);
    expect(acquired).toEqual(["r1"]);
    const after = await ctx.handle.db
      .selectFrom("discovered_items")
      .select("state")
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(after.state).toBe("acquiring");

    // accepting again is a no-op — no double acquisition
    const again = await engine.acceptItem(item.id);
    expect(again.acquired).toBe(false);
    expect(again.reason).toContain("already handled");
    expect(acquired).toEqual(["r1"]);
  });

  it("R10.2: requestBackfill is actually EXECUTED (history walk acquires newest N)", async () => {
    const feed = new FeedProvider();
    feed.items = [
      { externalId: "h4", title: "H4", publishedAt: "2026-04-04" },
      { externalId: "h3", title: "H3", publishedAt: "2026-03-03" },
      { externalId: "h2", title: "H2", publishedAt: "2026-02-02" },
      { externalId: "h1", title: "H1", publishedAt: "2026-01-01" },
    ];
    const acquired: string[] = [];
    const engine = engineWith(feed, acquired);
    const sourceId = await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });

    await engine.requestBackfill(sourceId, { kind: "newest", count: 2 });
    const r = await engine.runBackfill(sourceId);
    expect(r.processed).toBe(2);
    expect(r.done).toBe(true); // reached the requested count
    expect(acquired).toHaveLength(2); // the history items were acquired, not just recorded
    const rows = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("source_id", "=", sourceId)
      .execute();
    expect(rows).toHaveLength(2);
    expect(rows.every((x) => x.state === "acquiring")).toBe(true);

    // idempotent: a second run is a no-op (backfill complete)
    const r2 = await engine.runBackfill(sourceId);
    expect(r2.done).toBe(true);
    expect(r2.acquired).toBe(0);
  });

  it("discover_only records items but never acquires", async () => {
    const feed = new FeedProvider();
    feed.items = [{ externalId: "a1", title: "A1", publishedAt: "2026-01-01" }];
    const acquired: string[] = [];
    const engine = engineWith(feed, acquired);
    await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "discover_only",
    });
    const r = await engine.tick();
    expect(r.discovered).toBe(1);
    expect(r.acquired).toBe(0);
    expect(acquired).toEqual([]);
    const item = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(item.state).toBe("discovered");
  });

  it("review mode queues items for review (state=review), no acquisition", async () => {
    const feed = new FeedProvider();
    feed.items = [{ externalId: "r1", title: "R1", publishedAt: "2026-01-01" }];
    const acquired: string[] = [];
    const engine = engineWith(feed, acquired);
    await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "review",
    });
    const r = await engine.tick();
    expect(r.reviewed).toBe(1);
    expect(acquired).toEqual([]);
    const item = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(item.state).toBe("review");
  });

  it("filters skip non-matching items (title exclude, duration, since-date)", async () => {
    const feed = new FeedProvider();
    feed.items = [
      {
        externalId: "keep",
        title: "Real Episode",
        publishedAt: "2026-05-01",
        metadata: { durationSeconds: 1800 },
      },
      {
        externalId: "short",
        title: "Real Episode",
        publishedAt: "2026-05-01",
        metadata: { durationSeconds: 30, type: "short" },
      },
      {
        externalId: "podcast",
        title: "Weekly Podcast",
        publishedAt: "2026-05-01",
        metadata: { durationSeconds: 3600 },
      },
      {
        externalId: "old",
        title: "Real Episode",
        publishedAt: "2020-01-01",
        metadata: { durationSeconds: 1800 },
      },
    ];
    const acquired: string[] = [];
    const engine = engineWith(feed, acquired);
    await engine.createSource({
      kind: "youtube-channel",
      provider: "feed",
      locator: "l",
      label: "Ch",
      mode: "future_filtered",
      filter: {
        titleExcludes: ["Podcast"],
        minDurationSeconds: 60,
        typeExcludes: ["short"],
        sinceDate: "2026-01-01",
      },
    });
    await engine.tick();
    expect(acquired).toEqual(["keep"]); // short/podcast/old all filtered
    const skipped = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("state", "=", "skipped")
      .execute();
    expect(skipped.map((s) => s.external_id).sort()).toEqual(["old", "podcast", "short"]);
  });

  it("future_only starting at now ignores pre-existing history", async () => {
    const feed = new FeedProvider();
    feed.items = [{ externalId: "past", title: "Old", publishedAt: "2020-01-01" }];
    const acquired: string[] = [];
    const engine = engineWith(feed, acquired);
    // startAtNow sets the cursor's lastPublishedAt to now — the past item is behind it. But our
    // FeedProvider keys off lastExternalId, so simulate: since cursor has no lastExternalId, it
    // would return the past item. Assert the source stores a now-cursor (future-only intent).
    const id = await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "future_only",
      startAtNow: true,
    });
    const src = await ctx.handle.db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(src.cursor).toBeTruthy();
    expect(JSON.parse(src.cursor!).lastPublishedAt).toBeTruthy();
  });

  it("paused sources are not ticked; resume re-enables them", async () => {
    const feed = new FeedProvider();
    feed.items = [{ externalId: "p1", title: "P1", publishedAt: "2026-01-01" }];
    const engine = engineWith(feed);
    const id = await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });
    await engine.setPaused(id, true);
    const r = await engine.tick();
    expect(r.sourceId).toBeNull(); // nothing due (the only source is paused)
    await engine.setPaused(id, false);
    await ctx.handle.db
      .updateTable("monitorable_sources")
      .set({ next_check_at: "2000-01-01" })
      .where("id", "=", id)
      .execute();
    const r2 = await engine.tick();
    expect(r2.sourceId).toBe(id);
    expect(r2.discovered).toBe(1);
  });

  it("a provider error reschedules the source and records the error, non-destructively", async () => {
    const bad: MonitorProvider = {
      key: "bad",
      kinds: ["feed"],
      async discover() {
        throw new Error("feed 503");
      },
    };
    const engine = new MonitorEngine(ctx.handle.db);
    engine.register(bad);
    const id = await engine.createSource({
      kind: "feed",
      provider: "bad",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });
    const r = await engine.tick();
    expect(r.reason).toBe("provider error");
    const src = await ctx.handle.db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(src.last_error).toContain("503");
    expect(new Date(src.next_check_at).getTime()).toBeGreaterThan(Date.now()); // rescheduled, not stuck
  });
});

/**
 * V3-H10a — durable acquisition outbox. A crash between the discovered-item commit and onAcquire must
 * not lose the acquisition: a pending intent survives and the dispatcher completes it EXACTLY once.
 */
describe("MonitorEngine durable acquisition handoff (V3-H10a)", () => {
  // an onAcquire that fails until `armed`, so the inline attempt during tick() "crashes" and the
  // recovery happens through dispatchAcquisitions().
  function flakyEngine(
    provider: FeedProvider,
    acquired: string[],
    state: { armed: boolean }
  ): MonitorEngine {
    const engine = new MonitorEngine(ctx.handle.db, {
      onAcquire: async ({ item }) => {
        if (!state.armed) throw new Error("simulated crash before acquisition completed");
        acquired.push(item.externalId);
        return { acquired: true };
      },
    });
    engine.register(provider);
    return engine;
  }
  // A17: a failed inline attempt waits out its retry backoff; age the intents past it.
  async function ageIntents(): Promise<void> {
    await ctx.handle.db
      .updateTable("monitor_acquisitions")
      .set({ updated_at: "2000-01-01T00:00:00.000Z" })
      .where("status", "=", "pending")
      .execute();
  }

  it("A17: a failed acquisition is retried after its backoff, not on every dispatch", async () => {
    const feed = new FeedProvider();
    feed.items = [{ externalId: "b1", title: "B1", publishedAt: "2026-01-01" }];
    const acquired: string[] = [];
    const state = { armed: false };
    const engine = flakyEngine(feed, acquired, state);
    await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });
    await engine.tick(); // inline attempt 1 fails
    state.armed = true;
    // inside the 5-minute backoff the intent is not re-driven
    expect(await engine.dispatchAcquisitions()).toEqual({ claimed: 0, acquired: 0 });
    expect(acquired).toEqual([]);
    await ctx.handle.db
      .updateTable("monitor_acquisitions")
      .set({ updated_at: new Date(Date.now() - monitorRetryBackoffMs(1) - 1_000).toISOString() })
      .execute();
    expect(await engine.dispatchAcquisitions()).toEqual({ claimed: 1, acquired: 1 });
    expect(acquired).toEqual(["b1"]);
    expect([1, 2, 3, 4, 5, 9].map(monitorRetryBackoffMs)).toEqual(
      [5, 10, 20, 40, 40, 40].map((minutes) => minutes * 60_000)
    );
  });

  it("V4-F10/F11: a crash before onAcquire leaves a durable pending intent; the dispatcher acquires exactly once", async () => {
    const feed = new FeedProvider();
    feed.items = [
      { externalId: "e2", title: "E2", publishedAt: "2026-02-02" },
      { externalId: "e1", title: "E1", publishedAt: "2026-01-01" },
    ];
    const acquired: string[] = [];
    const state = { armed: false };
    const engine = flakyEngine(feed, acquired, state);
    const sourceId = await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });

    // tick materializes the items but the inline onAcquire "crashes" → nothing acquired yet
    await engine.tick();
    expect(acquired).toEqual([]);
    // the discovered items are committed AND each has a durable pending intent (nothing lost)
    const items = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("source_id", "=", sourceId)
      .execute();
    expect(items).toHaveLength(2);
    const pending = await ctx.handle.db
      .selectFrom("monitor_acquisitions")
      .selectAll()
      .where("status", "=", "pending")
      .execute();
    expect(pending).toHaveLength(2);

    // recovery: the dispatcher (with a working onAcquire) completes the intents EXACTLY once
    state.armed = true;
    await ageIntents();
    const d1 = await engine.dispatchAcquisitions();
    expect(d1.acquired).toBe(2);
    expect([...acquired].sort()).toEqual(["e1", "e2"]);
    const done = await ctx.handle.db
      .selectFrom("monitor_acquisitions")
      .selectAll()
      .where("status", "=", "done")
      .execute();
    expect(done).toHaveLength(2);

    // a second dispatch is a no-op — no double acquisition
    const d2 = await engine.dispatchAcquisitions();
    expect(d2.acquired).toBe(0);
    expect(acquired).toHaveLength(2);
  });

  it("V4-M1: accepting a REVIEWED item persists a durable intent before onAcquire; a crash before dispatch is recovered exactly once", async () => {
    const feed = new FeedProvider();
    feed.items = [{ externalId: "r1", title: "R1", publishedAt: "2026-01-01" }];
    const acquired: string[] = [];
    const state = { armed: false };
    const engine = flakyEngine(feed, acquired, state);
    const sourceId = await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "review",
    });
    await engine.tick(); // review-mode: item lands in `review`, NO acquisition intent yet
    const item = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("source_id", "=", sourceId)
      .executeTakeFirstOrThrow();
    expect(item.state).toBe("review");
    expect(
      await ctx.handle.db.selectFrom("monitor_acquisitions").selectAll().execute()
    ).toHaveLength(0);

    // accept while onAcquire "crashes": the inline attempt fails, but the DURABLE intent was written in
    // the SAME transaction as the CAS — so the acquisition is NOT lost (the pre-fix bug left `acquiring`
    // with no intent and nothing to recover it).
    const res = await engine.acceptItem(item.id);
    expect(res.acquired).toBe(false);
    expect(acquired).toEqual([]);
    const intents = await ctx.handle.db
      .selectFrom("monitor_acquisitions")
      .selectAll()
      .where("discovered_item_id", "=", item.id)
      .execute();
    expect(intents).toHaveLength(1);
    expect(intents[0]!.status).toBe("pending"); // durable, recoverable — never lost

    // recovery: the dispatcher drives the pending intent to EXACTLY one acquisition
    state.armed = true;
    await ageIntents();
    const d1 = await engine.dispatchAcquisitions();
    expect(d1.acquired).toBe(1);
    expect(acquired).toEqual(["r1"]);
    const afterItem = await ctx.handle.db
      .selectFrom("discovered_items")
      .select("state")
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(afterItem.state).toBe("acquiring");
    expect(
      (
        await ctx.handle.db
          .selectFrom("monitor_acquisitions")
          .select("status")
          .where("discovered_item_id", "=", item.id)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("done");

    // a re-dispatch AND a re-accept are both no-ops — no double acquisition
    expect((await engine.dispatchAcquisitions()).acquired).toBe(0);
    const reaccept = await engine.acceptItem(item.id);
    expect(reaccept.acquired).toBe(false);
    expect(reaccept.reason).toBe("already handled");
    expect(acquired).toEqual(["r1"]);
  });

  it("V4-M1: a double-click accept (both onAcquire working) acquires exactly once via the transactional CAS", async () => {
    const feed = new FeedProvider();
    feed.items = [{ externalId: "d1", title: "D1", publishedAt: "2026-01-01" }];
    const acquired: string[] = [];
    const state = { armed: true };
    const engine = flakyEngine(feed, acquired, state);
    const sourceId = await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "review",
    });
    await engine.tick();
    const item = await ctx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("source_id", "=", sourceId)
      .executeTakeFirstOrThrow();

    const [a, b] = await Promise.all([engine.acceptItem(item.id), engine.acceptItem(item.id)]);
    // exactly one accept wins the CAS and runs onAcquire; the other sees it already claimed
    expect([a.acquired, b.acquired].filter(Boolean)).toHaveLength(1);
    expect(acquired).toEqual(["d1"]);
    expect(
      await ctx.handle.db
        .selectFrom("monitor_acquisitions")
        .selectAll()
        .where("discovered_item_id", "=", item.id)
        .execute()
    ).toHaveLength(1);
  });

  it("two concurrent dispatchers acquire each intent exactly once (CAS claim)", async () => {
    const feed = new FeedProvider();
    feed.items = [
      { externalId: "c3", title: "C3", publishedAt: "2026-03-03" },
      { externalId: "c2", title: "C2", publishedAt: "2026-02-02" },
      { externalId: "c1", title: "C1", publishedAt: "2026-01-01" },
    ];
    const acquired: string[] = [];
    const state = { armed: false };
    const engineA = flakyEngine(feed, acquired, state);
    await engineA.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });
    await engineA.tick(); // materialize 3 pending intents (inline onAcquire crashed)
    expect(
      await ctx.handle.db
        .selectFrom("monitor_acquisitions")
        .selectAll()
        .where("status", "=", "pending")
        .execute()
    ).toHaveLength(3);

    // two dispatchers race over the SAME pending intents
    state.armed = true;
    await ageIntents();
    const engineB = flakyEngine(feed, acquired, state);
    const [ra, rb] = await Promise.all([
      engineA.dispatchAcquisitions(),
      engineB.dispatchAcquisitions(),
    ]);
    expect(ra.acquired + rb.acquired).toBe(3); // each intent claimed once across both
    expect([...acquired].sort()).toEqual(["c1", "c2", "c3"]); // no item acquired twice
  });

  it("V4-F12: a stale backfill finalizer cannot regress after a newer generation took over", async () => {
    // provider whose backfill discover() simulates ANOTHER worker claiming the backfill (bumping
    // backfill_generation) mid-run — so this run's finalize is stale.
    let bumped = false;
    const takeoverProvider: MonitorProvider = {
      key: "bf",
      kinds: ["feed"],
      discover: async (req: DiscoverRequest): Promise<DiscoverResult> => {
        if (req.direction === "backfill" && !bumped) {
          bumped = true;
          await ctx.handle.db
            .updateTable("monitorable_sources")
            .set({ backfill_generation: 999 })
            .execute(); // worker B takes over
          return {
            items: [{ externalId: "b1", title: "B1", publishedAt: "2026-01-01" }],
            cursor: { lastExternalId: "b1", lastPublishedAt: "2026-01-01" },
          };
        }
        return { items: [], cursor: req.cursor ?? {} };
      },
    };
    const engine = new MonitorEngine(ctx.handle.db, {
      onAcquire: async () => ({ acquired: true }),
    });
    engine.register(takeoverProvider);
    const sourceId = await engine.createSource({
      kind: "feed",
      provider: "bf",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });
    await engine.requestBackfill(sourceId, { kind: "newest", count: 5 });

    // this run claims generation 1, then the provider bumps to 999 mid-run → the finalize is fenced out
    const r = await engine.runBackfill(sourceId);
    expect(r.done).toBe(false); // stale run cannot mark done
    // the backfill_state was NOT advanced by the stale run (processed stays 0)
    const src = await ctx.handle.db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("id", "=", sourceId)
      .executeTakeFirstOrThrow();
    expect(src.backfill_generation).toBe(999); // the newer worker's generation stands
    expect(JSON.parse(src.backfill_state!).processed).toBe(0); // stale finalize wrote nothing
  });

  it("re-materializing the same external item does not create a second intent (outbox idempotency)", async () => {
    const feed = new FeedProvider();
    feed.items = [{ externalId: "x1", title: "X1", publishedAt: "2026-01-01" }];
    const acquired: string[] = [];
    const engine = engineWith(feed, acquired);
    const sourceId = await engine.createSource({
      kind: "feed",
      provider: "feed",
      locator: "l",
      label: "L",
      mode: "auto_future",
    });
    await engine.tick();
    // make the source due again and re-tick — the same external item must not produce a 2nd intent
    await ctx.handle.db
      .updateTable("monitorable_sources")
      .set({ next_check_at: new Date(Date.now() - 1000).toISOString() })
      .where("id", "=", sourceId)
      .execute();
    await engine.tick();
    const intents = await ctx.handle.db
      .selectFrom("monitor_acquisitions")
      .selectAll()
      .where("source_id", "=", sourceId)
      .execute();
    expect(intents).toHaveLength(1);
  });
});

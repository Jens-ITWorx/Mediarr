import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type CampaignsTable, type Db } from "@mediarr/database";
import { HuntEngine, type HuntTarget } from "./hunt.js";

type HuntPage = { targets: HuntTarget[]; nextCursor: string | null; complete: boolean };
type TargetResult = HuntTarget[] | HuntPage;
type TargetLister = (
  campaign: CampaignsTable,
  after: string | null,
  limit: number
) => Promise<TargetResult>;

let ctx: TestDbContext;
let db: Db;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
});

afterEach(async () => ctx.cleanup());

function target(cursorKey: string, resourceRef = `audio:${cursorKey}`): HuntTarget {
  return { resourceRef, cursorKey };
}

function page(targets: HuntTarget[], nextCursor: string | null, complete: boolean): HuntPage {
  return { targets, nextCursor, complete };
}

async function makeEngine(
  listTargets: TargetLister,
  options: {
    batchSize?: number;
    queueDepth?: () => Promise<number>;
    searchOne?: (target: HuntTarget) => Promise<{ found: boolean; deferredUntil?: string; searched?: boolean }>;
  } = {}
) {
  const searches: string[] = [];
  const engine = new HuntEngine(db, {
    listTargets,
    queueDepth: options.queueDepth ?? (async () => 0),
    searchOne: async (_campaign, item) => {
      searches.push(item.cursorKey);
      if (options.searchOne) return options.searchOne(item);
      await db
        .insertInto("search_attempts")
        .values({
          id: randomUUID(),
          intent: "{}",
          intent_hash: "hunt-page",
          trigger: "campaign",
          resource_ref: item.resourceRef,
          representation_slot: item.representationSlot ?? null,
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
      return { found: false };
    },
  });
  const campaignId = await engine.createCampaign({
    name: "Audio page contract",
    type: "missing",
    batchSize: options.batchSize ?? 2,
    cooldownHours: 24,
  });
  return { engine, campaignId, searches };
}

async function campaign(id: string) {
  return db.selectFrom("campaigns").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

async function recordAttempt(item: HuntTarget) {
  await db
    .insertInto("search_attempts")
    .values({
      id: randomUUID(),
      intent: "{}",
      intent_hash: "cooldown",
      trigger: "campaign",
      resource_ref: item.resourceRef,
      representation_slot: null,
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
}

describe("Hunt paged target callbacks", () => {
  it("durably advances through an empty incomplete scan and resumes after restart", async () => {
    const first = await makeEngine(async (_campaign, after) => {
      expect(after).toBeNull();
      return page([], "a:0200", false);
    });
    const result = await first.engine.tick();
    expect(result.searched).toEqual([]);
    expect(first.searches).toEqual([]);
    expect(JSON.parse((await campaign(first.campaignId)).cursor!)).toEqual({ after: "a:0200" });

    const resumedAfter: (string | null)[] = [];
    const resumed = await makeEngine(async (_campaign, after) => {
      resumedAfter.push(after);
      return page([target("a:0201")], "a:0201", true);
    });
    await db
      .updateTable("campaigns")
      .set({ cursor: JSON.stringify({ after: "a:0200" }) })
      .where("id", "=", resumed.campaignId)
      .execute();
    await resumed.engine.tick();
    expect(resumedAfter).toEqual(["a:0200"]);
    expect(resumed.searches).toEqual(["a:0201"]);
  });

  it("previews an empty incomplete scan as truncated without wrapping or writing", async () => {
    const calls: (string | null)[] = [];
    const harness = await makeEngine(async (_campaign, after) => {
      calls.push(after);
      return after === "a:0100"
        ? page([], "a:0200", false)
        : page([target("a:0001")], "a:0001", true);
    });
    await db
      .updateTable("campaigns")
      .set({ cursor: JSON.stringify({ after: "a:0100" }) })
      .where("id", "=", harness.campaignId)
      .execute();
    const before = await campaign(harness.campaignId);

    const preview = await harness.engine.preview(harness.campaignId, 10);

    expect(preview).toMatchObject({ wrapped: false, truncated: true, counts: { inspected: 0 } });
    expect(preview?.reason).toContain("incomplete");
    expect(calls).toEqual(["a:0100"]);
    expect(harness.searches).toEqual([]);
    expect(await db.selectFrom("search_attempts").selectAll().execute()).toEqual([]);
    expect(await campaign(harness.campaignId)).toEqual(before);
  });

  it("keeps the next target unskipped when the batch ends mid-page", async () => {
    const items = [target("a:01"), target("a:02"), target("a:03")];
    const harness = await makeEngine(
      async (_campaign, after) =>
        page(
          items.filter((item) => after === null || item.cursorKey > after),
          "a:03",
          true
        ),
      { batchSize: 1 }
    );

    await harness.engine.tick();
    expect(harness.searches).toEqual(["a:01"]);
    expect(JSON.parse((await campaign(harness.campaignId)).cursor!)).toEqual({ after: "a:01" });
    await harness.engine.tick();
    expect(harness.searches).toEqual(["a:01", "a:02"]);
  });

  it("advances through cooldown skips to the provider cursor when the page is consumed", async () => {
    const cooling = target("a:01");
    const available = target("a:02");
    await recordAttempt(cooling);
    const harness = await makeEngine(async () => page([cooling, available], "a:03", false));

    const result = await harness.engine.tick();

    expect(result.skipped).toHaveLength(1);
    expect(harness.searches).toEqual(["a:02"]);
    expect(JSON.parse((await campaign(harness.campaignId)).cursor!)).toEqual({ after: "a:03" });
  });

  it("wraps only after a complete empty page at the end", async () => {
    const calls: (string | null)[] = [];
    const harness = await makeEngine(async (_campaign, after) => {
      calls.push(after);
      return after === "a:99" ? page([], "a:99", true) : page([target("a:01")], "a:01", true);
    });
    await db
      .updateTable("campaigns")
      .set({ cursor: JSON.stringify({ after: "a:99" }) })
      .where("id", "=", harness.campaignId)
      .execute();

    const result = await harness.engine.tick();

    expect(calls).toEqual(["a:99", null]);
    expect(result.searched.map((item) => item.cursorKey)).toEqual(["a:01"]);
    expect(JSON.parse((await campaign(harness.campaignId)).cursor!)).toEqual({ after: "a:01" });
  });

  it.each([
    [
      "empty incomplete page does not advance",
      "a:01",
      (_after: string | null) => page([], "a:01", false),
    ],
    [
      "target is before the requested cursor",
      "a:01",
      (_after: string | null) => page([target("a:01")], "a:02", true),
    ],
    [
      "targets are out of order",
      null,
      (_after: string | null) => page([target("a:03"), target("a:02")], "a:03", true),
    ],
    [
      "next cursor precedes its last target",
      null,
      (_after: string | null) => page([target("a:02")], "a:01", false),
    ],
    [
      "provider exceeds requested page size",
      null,
      (_after: string | null) =>
        page(
          Array.from({ length: 9 }, (_, index) => target(`a:${String(index).padStart(2, "0")}`)),
          "a:08",
          false
        ),
    ],
  ] as const)(
    "rejects malformed page: %s before writes or searches",
    async (_name, initialCursor, makePage) => {
      const harness = await makeEngine(async (_campaign, after) => makePage(after), {
        batchSize: 2,
      });
      if (initialCursor !== null)
        await db
          .updateTable("campaigns")
          .set({ cursor: JSON.stringify({ after: initialCursor }) })
          .where("id", "=", harness.campaignId)
          .execute();
      const before = await campaign(harness.campaignId);

      await expect(harness.engine.tick()).rejects.toThrow();

      expect(harness.searches).toEqual([]);
      expect(await db.selectFrom("search_attempts").selectAll().execute()).toEqual([]);
      expect(await campaign(harness.campaignId)).toEqual(before);
    }
  );

  it("caps tick and preview provider requests at 200 targets", async () => {
    const requested: number[] = [];
    const harness = await makeEngine(
      async (_campaign, _after, limit) => {
        requested.push(limit);
        return page([], null, true);
      },
      { batchSize: 100 }
    );
    await harness.engine.tick();
    await harness.engine.preview(harness.campaignId, 200);
    expect(requested).toEqual([200, 200]);
  });

  it("keeps legacy target arrays working", async () => {
    const item = target("legacy:01");
    const harness = await makeEngine(async () => [item]);

    const result = await harness.engine.tick();

    expect(result.searched).toEqual([item]);
    expect(harness.searches).toEqual(["legacy:01"]);
    expect(JSON.parse((await campaign(harness.campaignId)).cursor!)).toEqual({
      after: "legacy:01",
    });
  });

  it("accepts the reader's explicit null representation slot", async () => {
    const item = { ...target("a:01"), representationSlot: null };
    const harness = await makeEngine(async () => page([item], "a:01", true));

    const result = await harness.engine.tick();

    expect(result.searched).toEqual([item]);
    expect(harness.searches).toEqual(["a:01"]);
  });

  it("keeps campaign fairness moving when a page is blocked by backpressure", async () => {
    const listed = vi.fn(async () => page([], null, true));
    let depths = 0;
    const harness = await makeEngine(listed, {
      queueDepth: async () => (++depths === 1 ? 20 : 0),
    });
    const later = await harness.engine.createCampaign({ name: "Later", type: "missing" });
    const old = new Date("2020-01-01T00:00:00.000Z").toISOString();
    await db
      .updateTable("campaigns")
      .set({ last_serviced_at: old })
      .where("id", "=", harness.campaignId)
      .execute();
    await db
      .updateTable("campaigns")
      .set({ last_serviced_at: new Date("2021-01-01T00:00:00.000Z").toISOString() })
      .where("id", "=", later)
      .execute();

    const blocked = await harness.engine.tick();
    const next = await harness.engine.tick();

    expect(blocked.reason).toContain("backpressure");
    expect(blocked.campaignId).toBe(harness.campaignId);
    expect(next.campaignId).toBe(later);
    expect(listed).toHaveBeenCalledTimes(1);
  });
});


describe("budget postponed Hunt accounting", () => {
  it("keeps zero-dispatch targets deferred without incrementing searched", async () => {
    const item = target("budget-only");
    const { engine, campaignId } = await makeEngine(async () => page([item], item.cursorKey, true), {
      searchOne: async () => ({ found: false, searched: false, deferredUntil: "2099-01-01T00:00:00.000Z" }),
    });
    const result = await engine.tick();
    expect(result.searched).toHaveLength(0);
    expect(result.skipped).toEqual([expect.objectContaining({ resourceRef: item.resourceRef, reason: expect.stringContaining("deferred until") })]);
    expect((await campaign(campaignId)).items_searched).toBe(0);
  });
  it("retains a real partial search while explaining another source's budget deferral", async () => {
    const item = target("partly-searched");
    const { engine, campaignId } = await makeEngine(async () => page([item], item.cursorKey, true), {
      searchOne: async () => ({ found: false, searched: true, deferredUntil: "2099-01-01T00:00:00.000Z" }),
    });
    const result = await engine.tick();
    expect(result.searched).toHaveLength(1); expect(result.skipped).toHaveLength(1);
    expect((await campaign(campaignId)).items_searched).toBe(1);
  });
});

describe("Hunt search failures", () => {
  it("stores the cursor past a target whose search throws, then reports the error", async () => {
    const { engine, campaignId, searches } = await makeEngine(
      async (_campaign, after) =>
        after === null ? page([target("a"), target("b")], "b", false) : page([target("c")], null, true),
      {
        searchOne: async (item) => {
          if (item.cursorKey === "a") throw new Error("indexer exploded");
          return { found: false };
        },
      }
    );
    const before = (await campaign(campaignId)).last_serviced_at;
    await expect(engine.tick()).rejects.toThrow("indexer exploded");
    expect(searches).toEqual(["a"]);
    const after = await campaign(campaignId);
    expect(JSON.parse(after.cursor!)).toEqual({ after: "a" });
    expect(after.last_serviced_at).not.toBe(before);
  });
});

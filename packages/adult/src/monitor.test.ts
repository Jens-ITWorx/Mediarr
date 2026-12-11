import { describe, expect, it } from "vitest";
import { StashDbMonitorProvider } from "./monitor.js";
import { StashDbError, type StashScene } from "./stashdb.js";

const scene = (id: string, date: string): StashScene => ({ id, title: `Scene ${id}`, release_date: date });
const NOW = new Date("2026-10-28T00:00:00Z");

function provider(scenes: StashScene[], options: { enabled?: boolean; error?: StashDbError } = {}) {
  const calls: { filter: unknown; page: number }[] = [];
  const client = {
    async scenesOf(filter: { studioId: string } | { performerId: string }, page = 1, perPage = 40) {
      calls.push({ filter, page });
      if (options.error) throw options.error;
      return { count: scenes.length, scenes: scenes.slice((page - 1) * perPage, page * perPage) };
    },
  };
  return { calls, p: new StashDbMonitorProvider(client, async () => options.enabled ?? true, () => NOW) };
}

describe("StashDB monitor provider (TODO 258 slice 5)", () => {
  const newest = [scene("c", "2026-10-20"), scene("b", "2026-10-10"), scene("a", "2026-09-01")];

  it("lists new scenes of a followed studio until the last processed one", async () => {
    const { p, calls } = provider(newest);
    const first = await p.discover({ locator: "studio:st1", cursor: null, direction: "future", limit: 10 });
    expect(first.items.map((i) => i.externalId)).toEqual(["c", "b", "a"]);
    expect(first.cursor).toMatchObject({ lastExternalId: "c", lastPublishedAt: "2026-10-20" });
    expect(calls[0]!.filter).toEqual({ studioId: "st1" });
    const again = await provider([scene("d", "2026-10-27"), ...newest]).p.discover({
      locator: "studio:st1",
      cursor: first.cursor,
      direction: "future",
      limit: 10,
    });
    expect(again.items.map((i) => i.externalId)).toEqual(["d"]);
  });

  it("walks history for a performer with an offset cursor", async () => {
    const { p, calls } = provider(newest);
    const page = await p.discover({ locator: "performer:p1", cursor: { offset: 1 }, direction: "backfill", limit: 1 });
    expect(page.items.map((i) => i.externalId)).toEqual(["b"]);
    expect(page.cursor.offset).toBe(2);
    expect(calls[0]!.filter).toEqual({ performerId: "p1" });
  });

  it("pauses a day without a key, while disabled or for a malformed locator; honours rate limits", async () => {
    const day = new Date(NOW.getTime() + 86_400_000).toISOString();
    for (const run of [
      provider(newest, { enabled: false }),
      provider(newest, { error: new StashDbError("x", "not_configured") }),
    ]) {
      const result = await run.p.discover({ locator: "studio:st1", cursor: null, direction: "future", limit: 5 });
      expect(result).toEqual({ items: [], cursor: {}, nextPollAfter: day });
    }
    expect((await provider(newest).p.discover({ locator: "nonsense", cursor: null, direction: "future", limit: 5 })).items).toEqual([]);
    const limited = await provider(newest, { error: new StashDbError("x", "rate_limited", 60) }).p.discover({
      locator: "studio:st1",
      cursor: null,
      direction: "future",
      limit: 5,
    });
    expect(limited.nextPollAfter).toBe(new Date(NOW.getTime() + 60_000).toISOString());
    await expect(
      provider(newest, { error: new StashDbError("x", "unavailable") }).p.discover({
        locator: "studio:st1",
        cursor: null,
        direction: "future",
        limit: 5,
      })
    ).rejects.toThrow(StashDbError);
  });
});

describe("StashDB follow bursts", () => {
  it("pages past the first 40 and hands back the oldest new scenes first without skipping any", async () => {
    const many = Array.from({ length: 90 }, (_, i) => {
      const day = String(90 - i).padStart(2, "0");
      return { id: `s${90 - i}`, title: `S${90 - i}`, release_date: `2026-${i < 30 ? "10" : i < 60 ? "09" : "08"}-${day.slice(-2) > "28" ? "28" : day.slice(-2)}` };
    });
    const seen = { id: "old", title: "old", release_date: "2026-01-01" };
    const scenes = [...many, seen];
    const client = {
      async scenesOf(_f: unknown, page = 1, perPage = 40) {
        return { count: scenes.length, scenes: scenes.slice((page - 1) * perPage, page * perPage) };
      },
    };
    const provider = new StashDbMonitorProvider(client, async () => true, () => NOW);
    let cursor: { lastExternalId?: string | null; lastPublishedAt?: string | null } = { lastExternalId: "old", lastPublishedAt: "2026-01-01" };
    const got: string[] = [];
    for (let round = 0; round < 5; round++) {
      const result = await provider.discover({ locator: "studio:st1", cursor, direction: "future", limit: 25 });
      got.push(...result.items.map((item) => item.externalId));
      cursor = result.cursor;
      if (result.items.length === 0) break;
    }
    expect(new Set(got).size).toBe(90);
    expect(got).not.toContain("old");
  });
});

import { describe, expect, it } from "vitest";
import { indexerBudgetLevel, indexerBudgetMeter, readIndexerBudgetUsage } from "./indexer-budget-usage.js";

describe("rolling indexer budget presentation", () => {
  const usage = () => ({ limit: 200, used: 160, remaining: 40, state: "warning", nextExpiryAt: "2026-11-07T13:00:00Z", trackingSince: null, unknownReason: null, pacing: { active: false, nextEligibleAt: null } });
  const page = () => ({ window: { kind: "rolling_24h", startsAt: "2026-11-06T12:00:00Z", asOf: "2026-11-07T12:00:00Z" }, offset: 0, limit: 25, total: 1,
    indexers: [{ indexerId: "indexer", name: "Indexer", enabled: true, queries: usage(), grabs: usage() }] });
  it("binds a bounded coherent page rather than silently accepting foreign or malformed evidence", () => {
    expect(readIndexerBudgetUsage(page(), 0).indexers[0]?.queries.used).toBe(160);
    expect(() => readIndexerBudgetUsage(page(), 25)).toThrow();
    for (const patch of [{ limit: 24 }, { total: 2 }, { offset: 25 }, { window: { ...page().window, kind: "calendar_day" } }, { indexers: [page().indexers[0], page().indexers[0]], total: 2 }])
      expect(() => readIndexerBudgetUsage({ ...page(), ...patch }, 0)).toThrow();
    for (const patch of [{ remaining: 41 }, { state: "ok" }, { used: null }, { nextExpiryAt: "2026-11-07T11:00:00Z" }]) {
      const invalid = page(); invalid.indexers[0]!.queries = { ...usage(), ...patch } as ReturnType<typeof usage>;
      expect(() => readIndexerBudgetUsage(invalid, 0)).toThrow();
    }
  });
  it("retains explicit unknown tracking and no configured limit without inventing capacity", () => {
    const value = page();
    value.indexers[0]!.grabs = { ...usage(), state: "unknown", used: null, remaining: null, nextExpiryAt: null, unknownReason: "legacy_window" } as unknown as ReturnType<typeof usage>;
    expect(readIndexerBudgetUsage(value, 0).indexers[0]?.grabs.used).toBeNull();
    value.indexers[0]!.queries = { ...usage(), limit: null, remaining: null, state: "unlimited" } as unknown as ReturnType<typeof usage>;
    expect(readIndexerBudgetUsage(value, 0).indexers[0]?.queries.limit).toBeNull();
  });
  it("requires coherent explicit pacing evidence separate from event expiry", () => {
    const valid = page();
    valid.indexers[0]!.queries.pacing = { active: true, nextEligibleAt: "2026-11-07T12:30:00Z" } as unknown as ReturnType<typeof usage>["pacing"];
    expect(readIndexerBudgetUsage(valid, 0).indexers[0]?.queries.pacing.active).toBe(true);
    for (const pacing of [undefined, { active: true, nextEligibleAt: null }, { active: true, nextEligibleAt: "2026-11-07T11:30:00Z" }]) {
      const invalid = page();
      Object.assign(invalid.indexers[0]!.queries, { pacing });
      expect(() => readIndexerBudgetUsage(invalid, 0)).toThrow();
    }
  });

  it("warns at 80 percent and distinguishes exact and exceeded limits", () => {
    expect(indexerBudgetLevel(0, 200)).toBe("normal");
    expect(indexerBudgetLevel(159, 200)).toBe("normal");
    expect(indexerBudgetLevel(160, 200)).toBe("warning");
    expect(indexerBudgetLevel(200, 200)).toBe("exhausted");
    expect(indexerBudgetLevel(220, 200)).toBe("exhausted");
    expect(indexerBudgetMeter(220, 200)).toBe(200);
  });
  it("never portrays absent tracking or limits as unused capacity", () => {
    for (const [used, limit] of [[null, 200], [null, null], [0, null], [0, 0], [-1, 200], [1.2, 200], [0, Number.NaN]] as const)
      expect(indexerBudgetLevel(used, limit)).toBe("unknown");
  });
});

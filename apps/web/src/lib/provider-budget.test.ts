import { describe, expect, it } from "vitest";
import { providerBudgetView } from "./provider-budget.js";

const g = (patch: Partial<Parameters<typeof providerBudgetView>[0]>) => ({
  foregroundLastMinute: 0,
  backgroundLastMinute: 0,
  backgroundBudget: 40,
  backoffMs: 0,
  ...patch,
});

describe("ST069 provider budget bar", () => {
  it("levels the minute's background use against the budget", () => {
    expect(providerBudgetView(g({ backgroundLastMinute: 10 }))).toEqual({ kind: "metered", used: 10, limit: 40, level: "ok", backoffSeconds: 0 });
    expect(providerBudgetView(g({ backgroundLastMinute: 33 }))).toMatchObject({ level: "high" });
    expect(providerBudgetView(g({ backgroundLastMinute: 40 }))).toMatchObject({ level: "full" });
  });
  it("reports a backoff in whole seconds and an unmetered provider as such", () => {
    expect(providerBudgetView(g({ backoffMs: 1200 })).backoffSeconds).toBe(2);
    expect(providerBudgetView(g({ backgroundBudget: 0, backgroundLastMinute: 3 }))).toEqual({ kind: "unlimited", used: 3, backoffSeconds: 0 });
  });
});

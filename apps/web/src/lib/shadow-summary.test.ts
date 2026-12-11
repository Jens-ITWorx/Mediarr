import { describe, expect, it } from "vitest";
import {
  newestComparison,
  parseShadowSummary,
  shadowDomainState,
  shadowWeekTotals,
  showsShadowBlock,
  type ShadowDomainSummary,
} from "./shadow-summary.js";

const domain = (overrides: Partial<ShadowDomainSummary> = {}): ShadowDomainSummary => ({
  domain: "movie",
  app: "radarr",
  reports: 0,
  compared: 0,
  same: 0,
  different: 0,
  other: 0,
  unreadable: 0,
  lastComparedAt: null,
  ...overrides,
});

const body = (domains: unknown[]) => ({
  generatedAt: "2026-11-09T12:00:00.000Z",
  since: "2026-11-02T12:00:00.000Z",
  windowDays: 7,
  truncated: false,
  domains,
});

describe("parseShadowSummary (SN119)", () => {
  it("accepts the server shape", () => {
    const parsed = parseShadowSummary(
      body([domain({ reports: 1, compared: 3, same: 2, different: 1, lastComparedAt: "2026-11-08T10:00:00.000Z" }), domain({ domain: "series", app: "sonarr" })])
    );
    expect(parsed?.domains).toHaveLength(2);
  });

  it("fails closed on malformed answers instead of showing no differences", () => {
    expect(parseShadowSummary(null)).toBeNull();
    expect(parseShadowSummary({})).toBeNull();
    expect(parseShadowSummary(body([domain({ domain: "movie", app: "sonarr" })]))).toBeNull();
    expect(parseShadowSummary(body([domain({ compared: 3, same: 1 })]))).toBeNull();
    expect(parseShadowSummary(body([domain({ same: -1 })]))).toBeNull();
    expect(parseShadowSummary(body([domain({ lastComparedAt: "yesterday" })]))).toBeNull();
    expect(parseShadowSummary(body([domain(), domain()]))).toBeNull();
    expect(parseShadowSummary({ ...body([]), truncated: "no" })).toBeNull();
  });
});

describe("shadowDomainState (SN119/SN074)", () => {
  const at = "2026-11-08T10:00:00.000Z";
  it("never compared is not agreement", () => {
    expect(shadowDomainState(domain())).toBe("never");
  });
  it("an older comparison without one this week is stale", () => {
    expect(shadowDomainState(domain({ lastComparedAt: at }))).toBe("stale");
  });
  it("a different release makes the week differ", () => {
    expect(shadowDomainState(domain({ lastComparedAt: at, reports: 1, compared: 3, same: 2, different: 1 }))).toBe("differs");
  });
  it("only same releases agree; unreadable reports or no verdicts are inconclusive", () => {
    expect(shadowDomainState(domain({ lastComparedAt: at, reports: 1, compared: 2, same: 2 }))).toBe("agrees");
    expect(shadowDomainState(domain({ lastComparedAt: at, reports: 1, compared: 2, same: 2, unreadable: 1 }))).toBe("inconclusive");
    expect(shadowDomainState(domain({ lastComparedAt: at, reports: 1, compared: 2, other: 2 }))).toBe("inconclusive");
    expect(shadowDomainState(domain({ lastComparedAt: at, unreadable: 1 }))).toBe("inconclusive");
  });
});

describe("week totals and age", () => {
  it("sums domains and says when nothing was compared this week", () => {
    const summary = parseShadowSummary(
      body([
        domain({ reports: 1, compared: 3, same: 2, different: 1, lastComparedAt: "2026-11-05T10:00:00.000Z" }),
        domain({ domain: "series", app: "sonarr", lastComparedAt: "2026-11-08T10:00:00.000Z" }),
      ])
    )!;
    expect(shadowWeekTotals(summary)).toEqual({ same: 2, different: 1, compared: true });
    expect(newestComparison(summary)).toBe("2026-11-08T10:00:00.000Z");
    const none = parseShadowSummary(body([domain(), domain({ domain: "series", app: "sonarr" })]))!;
    expect(shadowWeekTotals(none).compared).toBe(false);
    expect(newestComparison(none)).toBeNull();
  });

  it("shows the Home block only during a known Observe or Shadow", () => {
    expect(showsShadowBlock(true, "observe")).toBe(true);
    expect(showsShadowBlock(true, "shadow")).toBe(true);
    expect(showsShadowBlock(true, "partial")).toBe(false);
    expect(showsShadowBlock(true, "full")).toBe(false);
    expect(showsShadowBlock(false, "observe")).toBe(false);
    expect(showsShadowBlock(true, undefined)).toBe(false);
  });
});

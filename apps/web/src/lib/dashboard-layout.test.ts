import { describe, expect, it } from "vitest";

describe("Start layout per account (SN004)", () => {
  it("uses the account's saved layout and normalizes it; no saved layout keeps the browser copy", () => {
    const saved = serverLayout({ layout: { order: ["activity", "unknown"], hidden: ["ledger"] }, updatedAt: "x" });
    expect(saved?.order[0]).toBe("activity");
    expect(saved?.order).not.toContain("unknown");
    expect(saved?.hidden).toEqual(["ledger"]);
    expect(serverLayout({ layout: null, updatedAt: null })).toBeNull();
    expect(serverLayout("<html>")).toBeNull();
  });
  it("tells a save refused by Observe apart from other failures", () => {
    expect(layoutSaveOutcome({ apiError: { code: "EFFECT_DENIED" }, status: 503 })).toBe("observe");
    expect(layoutSaveOutcome({ apiError: { code: "INTERNAL" }, status: 500 })).toBe("failed");
    expect(layoutSaveOutcome(new TypeError("offline"))).toBe("failed");
  });
});
import { hideBlock, layoutSaveOutcome, moveBlock, normalizeLayout, renderedDashboardBlocks, serverLayout } from "./dashboard-layout.js";

describe("dashboard blocks in place (SN010, SN012)", () => {
  it("hides a block from its own menu once", () => {
    const layout = normalizeLayout(null);
    const hidden = hideBlock(layout, "activity");
    expect(hidden.hidden).toEqual(["activity"]);
    expect(hideBlock(hidden, "activity")).toBe(hidden);
  });
  it("brings a hidden block back only while it holds something critical", () => {
    const layout = { ...normalizeLayout(null), hidden: ["ledger", "outcomes"] as ("ledger" | "outcomes")[] };
    expect(renderedDashboardBlocks(layout, {}).map((block) => block.id)).toEqual(["digest", "thisWeek", "suggestions", "recentMovies", "recentSeries", "activity", "shadowDiff"]);
    const shown = renderedDashboardBlocks(layout, { ledger: true, outcomes: false });
    expect(shown[0]).toEqual({ id: "ledger", resurfaced: true });
    expect(shown.some((block) => block.id === "outcomes")).toBe(false);
    expect(shown.filter((block) => block.resurfaced)).toHaveLength(1);
    // a visible block that holds something critical is simply shown, never marked as resurfaced
    expect(renderedDashboardBlocks(layout, { thisWeek: true }).find((block) => block.id === "thisWeek")).toEqual({ id: "thisWeek", resurfaced: false });
  });
});

describe("blocks that do not apply right now (SN119)", () => {
  it("leaves an unavailable block out, even when it is shown or critical", () => {
    const layout = normalizeLayout(null);
    expect(renderedDashboardBlocks(layout, {}).map((block) => block.id)).toContain("shadowDiff");
    expect(renderedDashboardBlocks(layout, {}, ["shadowDiff"]).map((block) => block.id)).not.toContain("shadowDiff");
    const hidden = hideBlock(layout, "shadowDiff");
    expect(renderedDashboardBlocks(hidden, { shadowDiff: true }, ["shadowDiff"])).toHaveLength(layout.order.length - 1);
  });
});

describe("dashboard layout", () => {
  it("keeps known blocks in their stored order and appends new ones", () => {
    const layout = normalizeLayout({
      order: ["activity", "bogus", "ledger"],
      hidden: ["outcomes", "x"],
    });
    expect(layout.order).toEqual([
      "activity",
      "ledger",
      "digest",
      "thisWeek",
      "suggestions",
      "recentMovies",
      "recentSeries",
      "outcomes",
      "shadowDiff",
    ]);
    expect(layout.hidden).toEqual(["outcomes"]);
    expect(normalizeLayout(null).order[0]).toBe("ledger");
  });

  it("drops a stored block that no longer exists (the removed continueWatching block)", () => {
    const layout = normalizeLayout({
      order: ["continueWatching", "suggestions", "ledger"],
      hidden: ["continueWatching", "activity"],
    });
    expect(layout.order).not.toContain("continueWatching");
    expect(layout.order.slice(0, 2)).toEqual(["suggestions", "ledger"]);
    expect(layout.order).toHaveLength(normalizeLayout(null).order.length);
    expect(layout.hidden).toEqual(["activity"]);
  });

  it("moves a block within bounds only", () => {
    const layout = normalizeLayout(null);
    expect(moveBlock(layout, "digest", -1).order.slice(0, 2)).toEqual([
      "digest",
      "ledger",
    ]);
    expect(moveBlock(layout, "ledger", -1)).toBe(layout);
  });
});

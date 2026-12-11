import { describe, expect, it } from "vitest";
import { readinessChecklist, type ReadinessCheckInput } from "./readiness-checklist.js";

const input = (patch: Partial<{ bind: number; review: number; bindTrunc: boolean; unreg: number; unregTrunc: boolean; gaps: number; gapsTrunc: boolean; roots: number }> = {}): ReadinessCheckInput => ({
  categories: {
    actionableExistingBinding: { count: patch.bind ?? 0, reviewRequired: patch.review ?? 0, evaluation: { truncated: patch.bindTrunc ?? false } },
    reviewOnlyUnregistered: { count: patch.unreg ?? 0, evaluation: { truncated: patch.unregTrunc ?? false } },
    representationGaps: { count: patch.gaps ?? 0, truncated: patch.gapsTrunc ?? false },
    unsupportedOrUnavailableRoots: { count: patch.roots ?? 0 },
  },
  handoffs: { repairs: "/r", representationGaps: "/g", unregisteredMedia: "/u", integrity: "/i" },
});

describe("readinessChecklist (OP117)", () => {
  it("is all clear without findings and offers no fix", () => {
    expect(readinessChecklist(input()).every((c) => c.state === "clear" && c.fixHref === null)).toBe(true);
  });
  it("points each finding at its fix", () => {
    const list = readinessChecklist(input({ review: 2, gaps: 1, roots: 1 }));
    expect(list).toEqual([
      { key: "bindings", state: "attention", fixHref: "/r" },
      { key: "unregistered", state: "clear", fixHref: null },
      { key: "gaps", state: "attention", fixHref: "/g" },
      { key: "roots", state: "attention", fixHref: "/i" },
    ]);
  });
  it("never calls a bounded evaluation clear", () => {
    const list = readinessChecklist(input({ unregTrunc: true, gapsTrunc: true }));
    expect(list.find((c) => c.key === "unregistered")).toEqual({ key: "unregistered", state: "bounded", fixHref: "/u" });
    expect(list.find((c) => c.key === "gaps")?.state).toBe("bounded");
  });
});

import { describe, expect, it } from "vitest";
import { t } from "../i18n/messages.js";
import { parseRemovedTitle, removedReasonKey, removedTitleRef } from "./removed-title.js";

describe("SN062 removed title", () => {
  it("parses a recorded removal and fails closed on anything else", () => {
    expect(parseRemovedTitle({ removed: null })).toEqual({ removed: null });
    expect(
      parseRemovedTitle({ removed: { title: "Dune", year: 2021, reason: "operator_deleted", at: "2026-11-03T09:00:00Z", by: "jens", blocksReacquire: true } })?.removed?.by
    ).toBe("jens");
    expect(parseRemovedTitle({ removed: { title: "Dune", reason: "x", at: "2026", by: "", blocksReacquire: false } })?.removed?.by).toBeNull();
    expect(parseRemovedTitle({ removed: { title: "Dune" } })).toBeNull();
    expect(parseRemovedTitle(null)).toBeNull();
  });

  it("names every known reason and maps an unknown one to other", () => {
    expect(removedReasonKey("retention_pruned")).toBe("removedTitle.reason.retention_pruned");
    expect(removedReasonKey("weird")).toBe("removedTitle.reason.other");
    for (const reason of ["never_acquired", "manually_deleted", "replaced", "policy_removed"])
      expect(t(removedReasonKey(reason))).not.toContain("removedTitle.");
  });

  it("only looks up uuid addresses", () => {
    expect(removedTitleRef("movie", "ABCDEF01-1111-4111-8111-111111111111")).toBe("movie:abcdef01-1111-4111-8111-111111111111");
    expect(removedTitleRef("movie", "../x")).toBeNull();
  });
});

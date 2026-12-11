import { describe, expect, it } from "vitest";
import type { ActivityItem } from "@mediarr/contracts";
import { hasActiveFilters, latestCompletions } from "./activity-recent.js";

const item = (id: string, phase: ActivityItem["phase"], completedAt: string | null, updatedAt = "2026-11-01T00:00:00.000Z") =>
  ({ id, phase, completedAt, updatedAt, entityTitle: id }) as ActivityItem;

describe("OP019 recent completions", () => {
  it("keeps only completed work, newest first, at most three", () => {
    const items = [
      item("old", "COMPLETED", "2026-11-01T10:00:00.000Z"),
      item("failed", "FAILED", "2026-11-09T10:00:00.000Z"),
      item("newest", "COMPLETED", "2026-11-09T09:00:00.000Z"),
      item("cancelled", "CANCELLED", "2026-11-09T11:00:00.000Z"),
      item("middle", "COMPLETED", "2026-11-05T10:00:00.000Z"),
      item("noCompletion", "COMPLETED", null, "2026-11-08T10:00:00.000Z"),
    ];
    expect(latestCompletions(items).map((entry) => entry.id)).toEqual(["newest", "noCompletion", "middle"]);
  });

  it("shows completions only when no filter narrows the list", () => {
    expect(hasActiveFilters({ text: "", domain: "" })).toBe(false);
    expect(hasActiveFilters({ text: "  ", domain: "" })).toBe(false);
    expect(hasActiveFilters({ text: "", domain: "book" })).toBe(true);
  });
});

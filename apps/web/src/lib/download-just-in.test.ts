import { describe, expect, it } from "vitest";
import { finishedDuringVisit, justInRows } from "./download-just-in.js";

describe("VI012 just in", () => {
  const now = Date.parse("2026-11-10T12:00:00Z");
  const row = (id: string, status: string, completedAt: string | null) => ({ id, status, completedAt });

  it("lists recently imported downloads, newest first and bounded", () => {
    const rows = [
      row("old", "imported", "2026-11-10T08:00:00Z"),
      row("a", "imported", "2026-11-10T11:00:00Z"),
      row("b", "imported", "2026-11-10T11:30:00Z"),
      row("failed", "failed", "2026-11-10T11:50:00Z"),
      row("nodate", "imported", null),
    ];
    expect(justInRows(rows, now).map((r) => r.id)).toEqual(["b", "a"]);
    expect(justInRows(rows, now, undefined, 1).map((r) => r.id)).toEqual(["b"]);
  });

  it("animates only what left the queue during this visit", () => {
    const imported = [row("a", "imported", null), row("b", "imported", null)];
    expect(finishedDuringVisit(null, new Set(), imported)).toEqual([]);
    expect(finishedDuringVisit(new Set(["a", "c"]), new Set(["c"]), imported)).toEqual(["a"]);
  });
});

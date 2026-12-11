import { describe, expect, it } from "vitest";
import type { CalendarEntry } from "./calendar.js";
import { weekStrip, weekStripPoster } from "./week-strip.js";

const entry = (id: string, date: string): CalendarEntry => ({
  id,
  domain: "movie",
  date,
  at: null,
  releaseType: "digital",
  title: id,
  detail: null,
  parentId: id,
  route: null,
  status: "unaired",
  monitored: true,
  hasFile: false,
});

describe("VI015 week strip", () => {
  it("always has seven days from today, with entries on their own day", () => {
    const strip = weekStrip([entry("a", "2026-11-09"), entry("b", "2026-11-12"), entry("c", "2026-11-12"), entry("late", "2026-11-16")], "2026-11-09");
    expect(strip.map((d) => d.day)).toEqual(["2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15"]);
    expect(strip[0]).toMatchObject({ kind: "today", items: [{ id: "a" }] });
    expect(strip[1]).toMatchObject({ kind: "tomorrow", items: [] });
    expect(strip[3]!.items.map((e) => e.id)).toEqual(["b", "c"]);
    expect(strip.flatMap((d) => d.items).some((e) => e.id === "late")).toBe(false);
  });
  it("uses only same-origin artwork paths as posters", () => {
    expect(weekStripPoster("/api/v1/artwork/poster/m1")).toBe("/api/v1/artwork/poster/m1");
    expect(weekStripPoster("https://evil.test/p.jpg")).toBeNull();
    expect(weekStripPoster(undefined)).toBeNull();
  });
});

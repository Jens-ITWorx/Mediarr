import { describe, expect, it } from "vitest";
import { validateCalendarEntries, type CalendarEntry } from "./calendar.js";

const entry: CalendarEntry = {
  id: "movie-1", title: "Film", domain: "movie", date: "2026-11-26", status: "missing",
  at: null, detail: null, parentId: null, route: null, releaseType: "digital", monitored: true, hasFile: false,
};

describe("dashboard calendar entries", () => {
  it("accepts an empty calendar and a release without artwork", () => {
    expect(() => validateCalendarEntries([])).not.toThrow();
    expect(() => validateCalendarEntries([entry])).not.toThrow();
  });
  it.each([null, { ...entry, title: {} }, { ...entry, date: "2026-02-30" }, { ...entry, posterUrl: {} }])(
    "rejects a malformed row before rendering", row => {
      expect(() => validateCalendarEntries([row as CalendarEntry])).toThrow();
    }
  );
});

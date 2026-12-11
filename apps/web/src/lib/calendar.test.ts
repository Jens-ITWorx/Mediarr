import { describe, expect, it, vi } from "vitest";
import {
  availableFrom,
  nextUpcoming,
  addDays,
  addMonths,
  buildCalendarQuery,
  groupByLocalDay,
  isCalendarDate,
  localDayOf,
  monthGrid,
  parseCalendarSearch,
  rangeFor,
  relativeDayKind,
  shiftAnchor,
  startOfWeek,
  splitAtNow,
  type CalendarEntry,
} from "./calendar.js";

describe("calendar in the selected display zone", () => {
  it("keeps timed releases and Activity headings on the same day as the displayed clock", async () => {
    vi.resetModules();
    vi.stubGlobal("localStorage", { getItem: (key: string) => key === "mediarr.timePreferences"
      ? JSON.stringify({ timeZone: "Pacific/Kiritimati", clock: "24h" })
      : null });
    try {
      const { entriesInCalendarRange, todayLocal, localDayOf } = await import("./calendar.js");
      const { activityDayKey, activityDayKind } = await import("./activity-view.js");
      const at = "2026-12-31T12:15:00Z";
      expect(todayLocal(new Date(at))).toBe("2027-01-01");
      expect(localDayOf({ date: "2026-12-31", at })).toBe("2027-01-01");
      expect(localDayOf({ date: "2026-12-31", at: null })).toBe("2026-12-31");
      const release: CalendarEntry = { id: "episode", domain: "podcast", date: "2026-12-31", at, releaseType: "published",
        title: "Midnight release", detail: null, route: null, parentId: null, status: "unaired", monitored: true, hasFile: false };
      expect(entriesInCalendarRange([{ ...release, at: null }, release], { start: "2027-01-01", end: "2027-01-01" })).toEqual([release]);
      expect(activityDayKey(at)).toBe("2027-01-01");
      expect(activityDayKind("2026-12-31", new Date(at))).toBe("yesterday");
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("requests UTC neighbors so cross-midnight releases can appear in a one-day view", () => {
    const url = new URL(buildCalendarQuery({ monitored: "monitored" }, { start: "2027-01-01", end: "2027-01-01" }), "http://localhost");
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: "2026-12-31", end: "2027-01-02", monitored: "monitored" });
  });
});

/** Calendar date math must be immune to the viewer's timezone, DST, leap days and year ends. */
describe("calendar date arithmetic (local dates)", () => {
  it("adds days across a DST change, a leap day and a year end without shifting", () => {
    expect(addDays("2026-03-28", 1)).toBe("2026-03-29"); // EU DST starts 2026-03-29
    expect(addDays("2026-03-29", 1)).toBe("2026-03-30");
    expect(addDays("2026-10-24", 1)).toBe("2026-10-25"); // EU DST ends 2026-10-25
    expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(addDays("2024-02-29", 1)).toBe("2024-03-01");
    expect(addDays("2025-12-31", 1)).toBe("2026-01-01");
    expect(addDays("2026-01-01", -1)).toBe("2025-12-31");
  });

  it("adds months by clamping to the last day of the target month", () => {
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2024-01-31", 1)).toBe("2024-02-29");
    expect(addMonths("2026-12-15", 1)).toBe("2027-01-15");
    expect(addMonths("2026-03-01", -1)).toBe("2026-02-01");
  });

  it("finds the start of the week for Monday- and Sunday-first weeks", () => {
    // 2026-03-15 is a Sunday
    expect(startOfWeek("2026-03-15", 1)).toBe("2026-03-09");
    expect(startOfWeek("2026-03-15", 0)).toBe("2026-03-15");
    expect(startOfWeek("2026-03-16", 1)).toBe("2026-03-16");
    expect(startOfWeek("2026-03-16", 0)).toBe("2026-03-15");
  });

  it("rejects rolled-over dates", () => {
    expect(isCalendarDate("2026-02-29")).toBe(false);
    expect(isCalendarDate("2024-02-29")).toBe(true);
    expect(isCalendarDate("2026-13-01")).toBe(false);
    expect(isCalendarDate("2026-3-1")).toBe(false);
  });
});

describe("month grid", () => {
  it("covers the month in whole weeks and flags neighbouring-month days", () => {
    const grid = monthGrid("2026-02-10", 1);
    expect(grid.year).toBe(2026);
    expect(grid.month).toBe(2);
    expect(grid.weeks).toHaveLength(5);
    expect(grid.weeks[0]![0]!.date).toBe("2026-01-26");
    expect(grid.weeks[0]![0]!.inMonth).toBe(false);
    expect(grid.weeks[0]![6]!.date).toBe("2026-02-01");
    expect(grid.weeks[4]![6]!.date).toBe("2026-03-01");
    for (const week of grid.weeks) expect(week).toHaveLength(7);
  });

  it("handles a leap February and a six-row month", () => {
    const leap = monthGrid("2024-02-01", 1);
    expect(leap.weeks.flat().some((d) => d.date === "2024-02-29" && d.inMonth)).toBe(true);
    // August 2026 starts on a Saturday and has 31 days → 6 rows with a Monday start
    const six = monthGrid("2026-08-20", 1);
    expect(six.weeks).toHaveLength(6);
    expect(six.weeks[0]![0]!.date).toBe("2026-07-27");
    expect(six.weeks[5]![6]!.date).toBe("2026-09-06");
    // May 2026 ends on a Sunday → exactly 5 rows
    expect(monthGrid("2026-05-20", 1).weeks).toHaveLength(5);
  });
});

describe("view ranges and navigation", () => {
  const today = "2026-03-15";
  it("derives the server window per view", () => {
    expect(rangeFor({ view: "day", at: today }, today, 1)).toMatchObject({ start: today, end: today });
    expect(rangeFor({ view: "week", at: today }, today, 1)).toMatchObject({ start: "2026-03-09", end: "2026-03-15" });
    expect(rangeFor({ view: "month", at: today }, today, 1)).toMatchObject({ start: "2026-02-23", end: "2026-04-05" });
    expect(rangeFor({ view: "agenda", at: today }, today, 1)).toMatchObject({ start: "2026-03-08", end: "2026-04-14" });
    expect(rangeFor({ view: "list", at: today, past: 0, future: 90 }, today, 1)).toMatchObject({ start: today, end: "2026-06-13" });
    // no view/anchor → month around today
    expect(rangeFor({}, today, 1).view).toBe("month");
  });

  it("moves by the unit of the view", () => {
    expect(shiftAnchor("month", "2026-03-31", 1, {})).toBe("2026-04-01");
    expect(shiftAnchor("month", "2026-01-15", -1, {})).toBe("2025-12-01");
    expect(shiftAnchor("week", "2026-03-15", 1, {})).toBe("2026-03-22");
    expect(shiftAnchor("day", "2026-12-31", 1, {})).toBe("2027-01-01");
    expect(shiftAnchor("agenda", "2026-03-15", 1, { past: 7, future: 30 })).toBe("2026-04-22");
  });
});

describe("search state", () => {
  it("keeps only valid values and drops all-of-everything filters", () => {
    expect(
      parseCalendarSearch({ view: "week", at: "2026-03-15", domains: "movie,episode,bogus", status: "missing", monitored: "monitored", past: "3", future: "999" })
    ).toEqual({ view: "week", at: "2026-03-15", domains: "movie,episode", status: "missing", monitored: "monitored", past: 3 });
    expect(parseCalendarSearch({ view: "nope", at: "2026-02-30", domains: "movie,episode,comic,podcast,audiobook,book" })).toEqual({});
  });
});

describe("local-day bucketing", () => {
  it("never shifts a date-only entry and buckets an instant by the viewer's local day", () => {
    expect(localDayOf({ date: "2026-03-14", at: null })).toBe("2026-03-14");
    const instant = "2026-03-14T23:30:00.000Z";
    const expected = (() => {
      const d = new Date(instant);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    })();
    expect(localDayOf({ date: "2026-03-14", at: instant })).toBe(expected);
    const entries: CalendarEntry[] = [
      { id: "b", domain: "episode", date: "2026-03-15", at: null, releaseType: "air", title: "B", detail: null, parentId: null, route: null, status: "unaired", monitored: true, hasFile: false },
      { id: "a", domain: "episode", date: "2026-03-14", at: null, releaseType: "air", title: "A", detail: null, parentId: null, route: null, status: "missing", monitored: true, hasFile: false },
    ];
    expect([...groupByLocalDay(entries).keys()]).toEqual(["2026-03-14", "2026-03-15"]);
  });
});

describe("relative day names (VI016)", () => {
  it("names today and tomorrow, across a month end", () => {
    expect(relativeDayKind("2026-10-31", "2026-10-31")).toBe("today");
    expect(relativeDayKind("2026-11-01", "2026-10-31")).toBe("tomorrow");
    expect(relativeDayKind("2026-11-02", "2026-10-31")).toBeNull();
    expect(relativeDayKind("2026-10-30", "2026-10-31")).toBeNull();
  });
});

describe("empty week and air time (SN013, SN014)", () => {
  const entry = (id: string, date: string, at: string | null = null) => ({
    id, domain: "episode" as const, date, at, releaseType: "episode", title: id, detail: null, parentId: null,
    route: null, status: "unaired" as const, monitored: true, hasFile: false,
  });
  it("names the first date still to come", () => {
    expect(nextUpcoming([entry("b", "2026-12-20"), entry("a", "2026-12-12"), entry("old", "2026-11-01")], "2026-11-06")).toEqual({
      entry: entry("a", "2026-12-12"),
      day: "2026-12-12",
    });
    expect(nextUpcoming([entry("old", "2026-11-01")], "2026-11-06")).toBeNull();
    expect(nextUpcoming([], "2026-11-06")).toBeNull();
  });
  it("gives a clock time only for a real instant", () => {
    expect(availableFrom(entry("x", "2026-12-12", "2026-12-12T02:00:00Z"))?.toISOString()).toBe("2026-12-12T02:00:00.000Z");
    expect(availableFrom(entry("x", "2026-12-12"))).toBeNull();
    expect(availableFrom(entry("x", "2026-12-12", "garbage"))).toBeNull();
  });
});

describe("VI024 now line", () => {
  const now = Date.parse("2026-11-06T20:00:00Z");
  it("splits timed entries around now and keeps all-day entries before the line", () => {
    const entries = [
      { id: "late", at: "2026-11-06T21:00:00Z" },
      { id: "allday", at: null },
      { id: "early", at: "2026-11-06T18:00:00Z" },
    ];
    const split = splitAtNow(entries, now);
    expect(split?.before.map((e) => e.id)).toEqual(["allday", "early"]);
    expect(split?.after.map((e) => e.id)).toEqual(["late"]);
  });
  it("draws no line when nothing has a time", () => {
    expect(splitAtNow([{ at: null }], now)).toBeNull();
    expect(splitAtNow([], now)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { albumDateCandidateFields, isPartialCalendarDate } from "./partial-calendar-date.js";

describe("Partial calendar date", () => {
  it.each(["0001", "2000-02-29", "2400-02-29", "2001-02", "9999-12-31"])(
    "accepts exact precision %s",
    (date) => expect(isPartialCalendarDate(date)).toBe(true)
  );
  it.each([
    "",
    "0000",
    "1900-02-29",
    "2001-02-29",
    "2001-00",
    "2001-04-31",
    "2001-2",
    "2001-01-01T00:00:00Z",
    "2001\n",
    null,
    undefined,
    2001,
  ])("refuses invalid evidence %s", (date) => expect(isPartialCalendarDate(date)).toBe(false));
  const current = { year: 2001, firstReleaseDate: "2001-02", yearLocked: false, dateLocked: false };
  it("permits coherent paired provider changes", () =>
    expect(albumDateCandidateFields(current, { year: 2002, firstReleaseDate: "2002" })).toEqual(
      []
    ));
  it("holds both supplied temporal fields when a locked year would contradict the date", () =>
    expect(
      albumDateCandidateFields(
        { ...current, yearLocked: true },
        { year: 2002, firstReleaseDate: "2002" }
      )
    ).toEqual(["year", "firstReleaseDate"]));
  it("holds both supplied temporal fields when a locked date would contradict the year", () =>
    expect(
      albumDateCandidateFields(
        { ...current, dateLocked: true },
        { year: 2002, firstReleaseDate: "2002" }
      )
    ).toEqual(["year", "firstReleaseDate"]));
  it("holds only the locked field when retained evidence is coherent", () =>
    expect(
      albumDateCandidateFields(
        { ...current, dateLocked: true },
        { year: 2001, firstReleaseDate: "2001-03" }
      )
    ).toEqual(["firstReleaseDate"]));
  it("does not invent a year for a supplied date when canonical year is unknown", () =>
    expect(
      albumDateCandidateFields(
        { ...current, year: null, firstReleaseDate: null },
        { firstReleaseDate: "2001" }
      )
    ).toEqual(["firstReleaseDate"]));
});

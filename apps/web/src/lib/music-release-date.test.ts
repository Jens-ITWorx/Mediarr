import { expect, it } from "vitest";
import { musicReleaseDateLabel } from "./music-release-date.js";

it.each(["2001", "2001-02", "2001-02-28"])("keeps canonical precision %s", (date) => {
  expect(musicReleaseDateLabel(date, 2001)).toBe(date);
});

it.each([undefined, null, "", "2001-02-29", "2002", "x".repeat(8192), {}, 2001])(
  "retains the legacy year without trusting malformed or inconsistent dates %#",
  (date) => expect(musicReleaseDateLabel(date, 2001)).toBe("2001")
);

it.each([undefined, null, NaN, 0, 10000, 2001.5, "2001"])(
  "does not invent a date or trust an invalid year %#",
  (year) => expect(musicReleaseDateLabel("2001-02", year)).toBe("Unknown")
);

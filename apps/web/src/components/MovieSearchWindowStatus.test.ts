import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MovieSearchWindowStatus } from "./MovieSearchWindowStatus.js";
it("shows only proven search-from dates, no new search action, and no invented date for unknown or baseline states", () => {
  const window = { daysBeforeDigitalRelease: 7, region: "BE", digitalDate: "2027-03-16", searchFrom: "2027-03-09", source: "tmdb", state: "scheduled", reason: "digital-date" };
  const html = renderToStaticMarkup(createElement(MovieSearchWindowStatus, { window }));
  expect(html).toContain("Searches from"); expect(html).toContain("additional digital window (BE)"); expect(html).not.toContain("<button");
  expect(renderToStaticMarkup(createElement(MovieSearchWindowStatus, { window: { ...window, searchFrom: null, digitalDate: null, source: null, state: "unknown", reason: "date-unavailable" } }))).toContain("date unknown");
  expect(renderToStaticMarkup(createElement(MovieSearchWindowStatus, { window: { ...window, searchFrom: null, state: "not-applicable", reason: "minimum-availability" } }))).toContain("existing availability policy applies");
  expect(renderToStaticMarkup(createElement(MovieSearchWindowStatus, { window: undefined }))).toBe("");
});

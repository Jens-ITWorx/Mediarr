import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CalendarBookSeriesHandoff } from "./CalendarBookSeriesHandoff.js";
import type { CalendarEntry } from "../lib/calendar.js";
vi.mock("@tanstack/react-router", () => ({ Link: ({ children, params, hash }: { children?: ReactNode; params: { id: string }; hash: string }) => createElement("a", { href: `/books/authors/${params.id}#${hash}` }, children) }));
const id = "11111111-2222-4333-8444-555555555555", authorId = "22222222-2222-4333-8444-555555555555";
it("hands following to the existing author review rather than turning a calendar locator into a mutation", () => {
  const entry: CalendarEntry = { id, parentId: id, domain: "book", date: "2027-04-01", at: null, route: `/books/${id}`, title: "Volume two", detail: null, releaseType: "published", monitored: false, hasFile: false, status: "unmonitored", bookSeriesAnnouncement: { authorId, previousWorkId: "33333333-2222-4333-8444-555555555555", seriesName: "Exact Series", seriesPosition: 2, dateSource: "manual", followPath: `/books/works/${id}/series-follow` } };
  const html = renderToStaticMarkup(createElement(CalendarBookSeriesHandoff, { entry }));
  expect(html).toContain(`/books/authors/${authorId}#book-series-work-${id}`);
  expect(html).toContain("Review following this volume");
  expect(html).toContain("Exact Series #2");
  expect(html).toContain("explicit manual metadata");
  expect(html).not.toContain("/series-follow");
  expect(html).not.toContain("<button");
  const legacy = { ...entry }; delete legacy.bookSeriesAnnouncement;
  expect(renderToStaticMarkup(createElement(CalendarBookSeriesHandoff, { entry: legacy }))).toBe("");
});

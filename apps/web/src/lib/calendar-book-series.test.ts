import { expect, it } from "vitest";
import { calendarBookSeriesAnnouncement } from "./calendar-book-series.js";
import { parseCalendarSearch, type CalendarEntry } from "./calendar.js";
const id = "11111111-2222-4333-8444-555555555555", authorId = "22222222-2222-4333-8444-555555555555", previousWorkId = "33333333-2222-4333-8444-555555555555";
const calendarBookFixture = (): CalendarEntry => ({ id, parentId: id, domain: "book", date: "2027-04-01", at: null, route: `/books/${id}`, title: "Volume two", detail: null, releaseType: "published", monitored: false, hasFile: false, status: "unmonitored", bookSeriesAnnouncement: { authorId, previousWorkId, seriesName: "Exact Series", seriesPosition: 2, dateSource: "googlebooks", followPath: `/books/works/${id}/series-follow` } });
it("keeps book filters and full-date exact follow locators without accepting partial or cross-resource evidence", () => {
  const entry = calendarBookFixture();
  expect(parseCalendarSearch({ domains: "book" }).domains).toBe("book");
  expect(calendarBookSeriesAnnouncement(entry)?.authorId).toBe(authorId);
  expect(calendarBookSeriesAnnouncement({ ...entry, date: "2027-04" })).toBeNull();
  expect(calendarBookSeriesAnnouncement({ ...entry, parentId: previousWorkId })).toBeNull();
  expect(calendarBookSeriesAnnouncement({ ...entry, bookSeriesAnnouncement: { ...entry.bookSeriesAnnouncement!, followPath: "/api/v1/books/evil" } })).toBeNull();
  expect(calendarBookSeriesAnnouncement({ ...entry, bookSeriesAnnouncement: { ...entry.bookSeriesAnnouncement!, previousWorkId: id } })).toBeNull();
});

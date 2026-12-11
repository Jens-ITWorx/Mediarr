import { describe, expect, it } from "vitest";
import { formatRecent, formatRelative } from "./format.js";

describe("formatRelative", () => {
  const now = Date.parse("2026-11-06T12:00:00.000Z");
  it("names the largest whole unit in the past and future", () => {
    expect(formatRelative("2026-11-03T12:00:00.000Z", now, "en")).toBe("3 days ago");
    expect(formatRelative("2026-11-06T14:00:00.000Z", now, "en")).toBe("in 2 hours");
    expect(formatRelative("2026-11-06T11:59:30.000Z", now, "en")).toBe("30 seconds ago");
  });
  it("speaks Dutch for the Dutch locale", () => {
    expect(formatRelative("2026-11-04T12:00:00.000Z", now, "nl-BE")).toBe("eergisteren");
    expect(formatRelative("2026-11-03T12:00:00.000Z", now, "nl-BE")).toBe("3 dagen geleden");
  });
  it("never throws on a broken timestamp", () => {
    expect(formatRelative("not a date", now, "en")).toBe("—");
  });
});

describe("formatRecent (VI093)", () => {
  const now = Date.parse("2026-11-06T12:00:00.000Z");
  it("is relative within a week and a date after that", () => {
    expect(formatRecent("2026-11-06T10:00:00.000Z", now, "en")).toBe("2 hours ago");
    expect(formatRecent("2026-10-01T12:00:00.000Z", now, "en")).toBe("Oct 1, 2026");
    expect(formatRecent("nonsense", now, "en")).toBe("—");
  });
});

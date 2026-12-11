import { describe, expect, it } from "vitest";
import { normalizePublishDate } from "./date-normalization.js";

describe("publish date normalization", () => {
  it.each([
    "Aug 20, 2026 24:00 GMT",
    "02/28/2026 24:00",
    "2026/08/20 24:00 UTC",
    "08 20 2026 24:00 UTC",
    "2026 08 20 24:00 UTC",
    "2026 Aug 20 24:00 UTC",
    "20-Aug-2026 24:00 UTC",
    "20 August 2026 24:00 GMT",
    "20-Aug-2026 10:00:60 UTC",
    "Aug 20, 2026 00:00 AM GMT",
    "Aug 20, 2026 00:00 PM GMT",
  ])("rejects impossible clock components in non-ISO dates (%s)", (value) => {
    expect(normalizePublishDate(value)).toBeNull();
  });

  it("keeps supported non-ISO dates with valid clock components", () => {
    expect(normalizePublishDate("Aug 20, 2026 23:59 GMT")).toBe("2026-08-20T23:59:00.000Z");
    expect(normalizePublishDate("Aug 20, 2026 12:00 AM GMT")).toBe("2026-08-20T00:00:00.000Z");
    expect(normalizePublishDate("Aug 20, 2026 12:00 PM GMT")).toBe("2026-08-20T12:00:00.000Z");
    expect(normalizePublishDate("02/28/2026 23:59")).toBe("2026-02-28T23:59:00.000Z");
  });

  it("interprets offset-free datetimes as UTC regardless of the process timezone", () => {
    const originalTimezone = process.env.TZ;
    try {
      process.env.TZ = "Pacific/Honolulu";
      const honolulu = normalizePublishDate("2026-08-20T10:00:00");
      process.env.TZ = "Asia/Tokyo";
      const tokyo = normalizePublishDate("2026-08-20T10:00:00");

      expect(honolulu).toBe("2026-08-20T10:00:00.000Z");
      expect(tokyo).toBe(honolulu);
    } finally {
      if (originalTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = originalTimezone;
    }
  });
});

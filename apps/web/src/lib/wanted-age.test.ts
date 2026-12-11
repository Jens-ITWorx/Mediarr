import { describe, expect, it } from "vitest";
import { wantedAge } from "./wanted-age.js";

const now = Date.parse("2026-11-09T12:00:00.000Z");

describe("wanted age (VI081)", () => {
  it("counts whole days since the first search", () => {
    expect(wantedAge("2026-09-29T12:00:00.000Z", now)).toEqual({ days: 41, fraction: 41 / 90 });
  });
  it("caps the bar and keeps a sliver for today", () => {
    expect(wantedAge("2025-01-01T00:00:00.000Z", now)?.fraction).toBe(1);
    expect(wantedAge("2026-11-09T11:00:00.000Z", now)).toEqual({ days: 0, fraction: 0.04 });
  });
  it("shows nothing for unknown, never or future values", () => {
    expect(wantedAge(undefined, now)).toBeNull();
    expect(wantedAge(null, now)).toBeNull();
    expect(wantedAge("soon", now)).toBeNull();
    expect(wantedAge("2027-01-01T00:00:00.000Z", now)).toBeNull();
  });
});

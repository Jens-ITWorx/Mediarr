import { describe, expect, it } from "vitest";
import {
  DEFAULT_REPRESENTATION_LIFECYCLE,
  normalizeRepresentationLifecycle,
} from "./representations.js";

describe("representation retention grace normalization", () => {
  it("keeps legacy profiles at zero additional grace", () => {
    expect(
      normalizeRepresentationLifecycle({
        retention: { mode: "managed", minimumAgeDays: 30 },
      }).retention
    ).toEqual({ mode: "managed", minimumAgeDays: 30, gracePeriodDays: 0, requireWatched: false, requireStoragePressure: false });
    expect(DEFAULT_REPRESENTATION_LIFECYCLE.retention.gracePeriodDays).toBe(0);
  });

  it("clamps grace to a non-negative whole number", () => {
    expect(
      normalizeRepresentationLifecycle({
        retention: { mode: "managed", minimumAgeDays: 10, gracePeriodDays: 7.9 },
      }).retention.gracePeriodDays
    ).toBe(7);
    expect(
      normalizeRepresentationLifecycle({
        retention: { mode: "managed", minimumAgeDays: 10, gracePeriodDays: -4 },
      }).retention.gracePeriodDays
    ).toBe(0);
  });
});

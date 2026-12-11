import { describe, expect, it } from "vitest";
import { expectedProfileSize } from "./profile-expected-size.js";

describe("expected size per profile (ST021)", () => {
  it("uses the preferred GiB of the cutoff quality and multiplies by the movies using it", () => {
    expect(expectedProfileSize({ cutoff: "Bluray-1080p", sizeLimits: { "Bluray-1080p": { prefGb: 9 } } }, 412)).toEqual({ perMovieGiB: 9, basis: "fixed", runtimeMinutes: null, totalGiB: 3708 });
  });
  it("projects a per-minute definition over the stated runtime", () => {
    expect(expectedProfileSize({ cutoff: "WEB-1080p", sizeLimits: { "WEB-1080p": { unit: "MiB/min", preferred: 64 } } }, null)).toEqual({ perMovieGiB: 7.5, basis: "runtime", runtimeMinutes: 120, totalGiB: null });
  });
  it("falls back to the middle of min and max, and stays unknown without a definition", () => {
    expect(expectedProfileSize({ cutoff: "q", sizeLimits: { q: { minGb: 2, maxGb: 6 } } }, 0)?.perMovieGiB).toBe(4);
    expect(expectedProfileSize({ cutoff: "q", sizeLimits: {} }, 3)).toBeNull();
    expect(expectedProfileSize({ cutoff: "q", sizeLimits: { q: { maxGb: 6 } } }, 3)).toBeNull();
  });
});

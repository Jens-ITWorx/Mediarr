import { describe, expect, it } from "vitest";
import { phaseDurations } from "./activity-phase-durations.js";

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 10, 12, minutes)).toISOString();

describe("phaseDurations (OP007)", () => {
  it("measures each step until the next and marks the longest", () => {
    const result = phaseDurations([{ occurredAt: at(0) }, { occurredAt: at(2) }, { occurredAt: at(30) }], {
      running: false,
      now: Date.parse(at(40)),
    });
    expect(result.map((entry) => entry.ms)).toEqual([2 * 60_000, 28 * 60_000, null]);
    expect(result.map((entry) => entry.longest)).toEqual([false, true, false]);
  });

  it("works on a newest-first list and lets the running step last until now", () => {
    const result = phaseDurations([{ occurredAt: at(10) }, { occurredAt: at(0) }], {
      running: true,
      now: Date.parse(at(70)),
    });
    expect(result[1]!.ms).toBe(10 * 60_000);
    expect(result[0]!.ms).toBe(60 * 60_000);
    expect(result[0]!.longest).toBe(true);
  });

  it("does not mark a longest step when only one step is measured", () => {
    const result = phaseDurations([{ occurredAt: at(0) }, { occurredAt: at(5) }], { running: false, now: 0 });
    expect(result.some((entry) => entry.longest)).toBe(false);
    expect(result[0]!.text).not.toBeNull();
  });

  it("leaves unparseable times unknown", () => {
    const result = phaseDurations([{ occurredAt: "nope" }, { occurredAt: at(0) }], { running: false, now: 0 });
    expect(result[0]).toEqual({ ms: null, text: null, longest: false });
  });
});

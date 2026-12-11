import { describe, expect, it } from "vitest";
import { dayRuns, localDayBounds, type ScheduleEntryView } from "./schedule-day.js";

const dayStart = Date.parse("2026-11-09T00:00:00.000Z");
const dayEnd = Date.parse("2026-11-10T00:00:00.000Z");
const entry = (overrides: Partial<ScheduleEntryView>): ScheduleEntryView => ({
  name: "task",
  jobType: "task.run",
  enabled: true,
  everyMs: 6 * 3_600_000,
  nextRunAt: "2026-11-09T09:00:00.000Z",
  lastEnqueuedAt: null,
  lastSucceededAt: null,
  lastFailedAt: null,
  ...overrides,
});

describe("FE016 runs within a day", () => {
  it("steps from the next run in both directions over the day", () => {
    expect(dayRuns(entry({}), dayStart, dayEnd).marks).toEqual([0.125, 0.375, 0.625, 0.875]);
  });

  it("places an overdue next run on the same grid", () => {
    const runs = dayRuns(entry({ nextRunAt: "2026-11-08T21:00:00.000Z" }), dayStart, dayEnd);
    expect(runs.marks).toEqual([0.125, 0.375, 0.625, 0.875]);
  });

  it("thins very frequent tasks and says so", () => {
    const runs = dayRuns(entry({ everyMs: 60_000 }), dayStart, dayEnd);
    expect(runs.frequent).toBe(true);
    expect(runs.marks.length).toBeLessThanOrEqual(48);
  });

  it("draws nothing for a disabled or unreadable schedule", () => {
    expect(dayRuns(entry({ enabled: false }), dayStart, dayEnd).marks).toEqual([]);
    expect(dayRuns(entry({ everyMs: null }), dayStart, dayEnd).marks).toEqual([]);
    expect(dayRuns(entry({ nextRunAt: "" }), dayStart, dayEnd).marks).toEqual([]);
  });

  it("calls a task failing only when its last failure is newer than its last success", () => {
    expect(dayRuns(entry({ lastFailedAt: "2026-11-09T05:00:00.000Z" }), dayStart, dayEnd).failing).toBe(true);
    expect(
      dayRuns(entry({ lastFailedAt: "2026-11-09T05:00:00.000Z", lastSucceededAt: "2026-11-09T06:00:00.000Z" }), dayStart, dayEnd).failing
    ).toBe(false);
  });

  it("spans one local day", () => {
    const { start, end } = localDayBounds(new Date(2026, 10, 9, 15, 30));
    expect(new Date(start).getHours()).toBe(0);
    expect(end - start).toBeGreaterThanOrEqual(23 * 3_600_000);
  });
});

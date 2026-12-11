import { describe, expect, it } from "vitest";
import { describeDays, formatQuietHours, parseQuietHours, quietHoursSentence } from "./quiet-hours.js";

describe("ST082 quiet hours", () => {
  it("round-trips the stored window with and without weekdays", () => {
    expect(parseQuietHours("23:00-07:00")).toEqual({ start: "23:00", end: "07:00", days: [] });
    expect(parseQuietHours("23:00-07:00@5,1,2")).toEqual({ start: "23:00", end: "07:00", days: [1, 2, 5] });
    expect(parseQuietHours("23:00-07:00@1,2,3,4,5,6,7")?.days).toEqual([]);
    expect(parseQuietHours("nonsense")).toBeNull();
    expect(formatQuietHours({ start: "23:00", end: "07:00", days: [3, 1] })).toBe("23:00-07:00@1,3");
    expect(formatQuietHours({ start: "23:00", end: "07:00", days: [] })).toBe("23:00-07:00");
  });

  it("describes runs of days as a range", () => {
    expect(describeDays([1, 2, 3, 4, 5])).not.toContain(",");
    expect(describeDays([1, 3, 5]).split(",")).toHaveLength(3);
    expect(describeDays([1, 2, 3, 6])).toContain(",");
    expect(quietHoursSentence("23:00-07:00@1,2,3,4,5")).toContain("23:00");
    expect(quietHoursSentence(null)).toBeNull();
  });
});

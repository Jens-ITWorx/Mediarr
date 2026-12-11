import { describe, expect, it } from "vitest";
import { chapterClock } from "./feed-extras.js";

describe("OM088 chapter clock", () => {
  it("formats chapter starts as m:ss or h:mm:ss", () => {
    expect(chapterClock(0)).toBe("0:00");
    expect(chapterClock(245)).toBe("4:05");
    expect(chapterClock(3723.9)).toBe("1:02:03");
    expect(chapterClock(Number.NaN)).toBe("0:00");
    expect(chapterClock(-5)).toBe("0:00");
  });
});

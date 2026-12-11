import { describe, expect, it } from "vitest";
import { parseWaitMinutes, waitPreview } from "./wait-duration.js";

describe("wait durations in hours or minutes (ST042)", () => {
  it("reads bare minutes and unit forms", () => {
    expect(parseWaitMinutes("90")).toBe(90);
    expect(parseWaitMinutes("90m")).toBe(90);
    expect(parseWaitMinutes("2u")).toBe(120);
    expect(parseWaitMinutes("2h")).toBe(120);
    expect(parseWaitMinutes("1u30m")).toBe(90);
    expect(parseWaitMinutes("1 uur 15 min")).toBe(75);
    expect(parseWaitMinutes("1,5u")).toBe(90);
    expect(parseWaitMinutes("1d")).toBe(1440);
  });

  it("refuses text that is not a duration", () => {
    expect(parseWaitMinutes("")).toBeNull();
    expect(parseWaitMinutes("soon")).toBeNull();
    expect(parseWaitMinutes("2x")).toBeNull();
    expect(parseWaitMinutes("-5")).toBeNull();
    expect(parseWaitMinutes("2u later")).toBeNull();
  });

  it("previews the conversion", () => {
    expect(waitPreview("150")).toBe("= 2 h 30 min");
    expect(waitPreview("0")).toBe("no wait");
    expect(waitPreview("abc")).toBeNull();
  });
});

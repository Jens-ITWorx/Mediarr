import { describe, expect, it } from "vitest";
import { cardSize, formatBytes } from "./format.js";

describe("cardSize", () => {
  it("says nothing when nothing is on disk", () => {
    expect(cardSize(0, "unknown")).toBeNull();
  });

  it("says the size is unknown when it is", () => {
    expect(cardSize(null, "unknown")).toBe("unknown");
    expect(cardSize(undefined, "unknown")).toBe("unknown");
  });

  it("formats a real size", () => {
    expect(cardSize(1_500_000, "unknown")).toBe(formatBytes(1_500_000));
  });
});

describe("formatBytes", () => {
  it("rolls a size that rounds to a thousand over to the next unit", () => {
    expect(formatBytes(999_999_999)).toBe(formatBytes(1_000_000_000));
    expect(formatBytes(999_600)).toBe(formatBytes(1_000_000));
    expect(formatBytes(999_400)).not.toBe(formatBytes(1_000_000));
  });
});

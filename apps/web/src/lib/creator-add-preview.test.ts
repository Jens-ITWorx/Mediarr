import { describe, expect, it } from "vitest";
import { previewDuration } from "./creator-add-preview.js";

describe("OM118 preview durations", () => {
  it("formats known lengths and leaves unknown ones out", () => {
    expect(previewDuration(725)).toBe("12:05");
    expect(previewDuration(3723)).toBe("1:02:03");
    expect(previewDuration(0)).toBeNull();
    expect(previewDuration(null)).toBeNull();
  });
});

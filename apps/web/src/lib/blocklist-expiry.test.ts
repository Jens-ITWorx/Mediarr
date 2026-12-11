import { describe, expect, it } from "vitest";
import { blockDurationBody, blockDurationLabel, blockExpiryText } from "./blocklist-expiry.js";

describe("blocklist expiry (OP088)", () => {
  it("sends no expiry for an always-block and 30 days for a temporary one", () => {
    expect(blockDurationBody("always")).toEqual({});
    expect(blockDurationBody("30")).toEqual({ expiresInDays: 30 });
  });
  it("labels both durations differently", () => {
    expect(blockDurationLabel("always")).not.toBe(blockDurationLabel("30"));
  });
  it("names the expiry date only for a temporary block", () => {
    expect(blockExpiryText(null)).toBeNull();
    expect(blockExpiryText("garbage")).toBeNull();
    expect(blockExpiryText("2026-12-10T12:00:00.000Z")).toMatch(/2026/);
  });
});

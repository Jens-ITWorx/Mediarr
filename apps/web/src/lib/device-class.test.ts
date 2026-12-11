import { describe, expect, it } from "vitest";
import { isLowPowerDevice } from "./device-class.js";

describe("weak devices get solid bars (MA043)", () => {
  it("treats four cores or two gigabytes as weak, and unknown values as capable", () => {
    expect(isLowPowerDevice({ hardwareConcurrency: 4 })).toBe(true);
    expect(isLowPowerDevice({ hardwareConcurrency: 8, deviceMemory: 2 })).toBe(true);
    expect(isLowPowerDevice({ hardwareConcurrency: 8, deviceMemory: 8 })).toBe(false);
    expect(isLowPowerDevice({})).toBe(false);
    expect(isLowPowerDevice({ hardwareConcurrency: 0 })).toBe(false);
  });
});

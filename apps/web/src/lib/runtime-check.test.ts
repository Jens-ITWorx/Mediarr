import { describe, expect, it } from "vitest";
import { runtimeMismatch } from "./runtime-check.js";

describe("runtimeMismatch (FS037)", () => {
  it("flags a file far shorter or longer than the provider runtime", () => {
    expect(runtimeMismatch(100 * 60, 128)).toEqual({ actualMinutes: 100, expectedMinutes: 128 });
    expect(runtimeMismatch(2 * 60, 95)).toEqual({ actualMinutes: 2, expectedMinutes: 95 });
    expect(runtimeMismatch(175 * 60, 140)).toEqual({ actualMinutes: 175, expectedMinutes: 140 });
  });

  it("stays quiet for small differences and unknown facts", () => {
    expect(runtimeMismatch(124 * 60, 128)).toBeNull(); // 4 min
    expect(runtimeMismatch(160 * 60, 150)).toBeNull(); // 10 min but under 10 %
    expect(runtimeMismatch(undefined, 128)).toBeNull();
    expect(runtimeMismatch(100 * 60, null)).toBeNull();
    expect(runtimeMismatch(0, 128)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { MAX_KIBPS, parseKiB } from "./ClientBandwidth.js";

describe("bandwidth limit input", () => {
  it("accepts empty (no limit) and whole numbers in range only", () => {
    expect(parseKiB("")).toEqual({ ok: true, value: null });
    expect(parseKiB(" 512 ")).toEqual({ ok: true, value: 512 });
    expect(parseKiB(String(MAX_KIBPS))).toEqual({ ok: true, value: MAX_KIBPS });
    for (const bad of ["abc", "0", "-5", "1.5", "Infinity", String(MAX_KIBPS + 1)])
      expect(parseKiB(bad).ok, bad).toBe(false);
  });
});

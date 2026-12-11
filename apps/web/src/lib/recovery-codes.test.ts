import { describe, expect, it } from "vitest";
import { recoveryCodesSummary, recoveryCodesText } from "./recovery-codes.js";

describe("ST094 recovery codes", () => {
  it("writes every code on its own line under a header naming the account", () => {
    const text = recoveryCodesText(["aaaa-bbbb", "cccc-dddd"], "admin", new Date("2026-11-10T09:00:00Z"));
    const lines = text.split("\n");
    expect(lines[0]).toContain("admin");
    expect(text).toContain("2026-11-10");
    expect(lines).toContain("aaaa-bbbb");
    expect(lines).toContain("cccc-dddd");
  });
  it("says how many of the set are left, only when the set size is known", () => {
    expect(recoveryCodesSummary(7, 10)).toContain("7");
    expect(recoveryCodesSummary(7, 10)).toContain("10");
    expect(recoveryCodesSummary(7, undefined)).toBe("7");
    expect(recoveryCodesSummary(0, 0)).toBe("0");
  });
});

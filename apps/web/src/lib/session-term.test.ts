import { describe, expect, it } from "vitest";
import { SESSION_TERM_DAYS, sessionDaysLeft } from "./session-term.js";

describe("session term (SN085)", () => {
  const now = Date.parse("2026-11-09T12:00:00Z");
  it("counts whole days left before the recorded expiry", () => {
    expect(sessionDaysLeft("2026-12-09T12:00:00Z", now)).toBe(SESSION_TERM_DAYS);
    expect(sessionDaysLeft("2026-11-09T13:00:00Z", now)).toBe(1);
    expect(sessionDaysLeft("2026-11-01T00:00:00Z", now)).toBe(0);
  });
  it("keeps an unreadable expiry unknown", () => {
    expect(sessionDaysLeft("soon", now)).toBeNull();
    expect(sessionDaysLeft(undefined, now)).toBeNull();
    expect(sessionDaysLeft(null, now)).toBeNull();
  });
});

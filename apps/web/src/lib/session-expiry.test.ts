import { describe, expect, it } from "vitest";
import { SESSION_WARNING_MS, sessionExpiresSoon } from "./session-expiry.js";

describe("MA100 session expiry warning", () => {
  const now = Date.parse("2026-11-11T12:00:00.000Z");
  it("warns only inside the window", () => {
    expect(sessionExpiresSoon(new Date(now + SESSION_WARNING_MS - 1).toISOString(), now)).toBe(true);
    expect(sessionExpiresSoon(new Date(now + SESSION_WARNING_MS + 60_000).toISOString(), now)).toBe(false);
  });
  it("never warns for a missing, unreadable or past time", () => {
    expect(sessionExpiresSoon(undefined, now)).toBe(false);
    expect(sessionExpiresSoon("not a date", now)).toBe(false);
    expect(sessionExpiresSoon(new Date(now - 1).toISOString(), now)).toBe(false);
  });
});

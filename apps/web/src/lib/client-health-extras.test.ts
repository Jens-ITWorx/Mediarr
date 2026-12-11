import { describe, expect, it } from "vitest";
import { accountExpiryView, canRetryBlockedImports, usedShare } from "./client-health-extras.js";

const now = new Date("2026-11-10T12:00:00Z");

describe("accountExpiryView", () => {
  it("is unknown when the client reports nothing", () => {
    expect(accountExpiryView(null, now)).toEqual({ state: "unknown" });
    expect(accountExpiryView("not a date", now)).toEqual({ state: "unknown" });
  });
  it("warns inside fourteen days and reports expiry", () => {
    expect(accountExpiryView("2026-11-15T12:00:00Z", now)).toMatchObject({ state: "soon", daysLeft: 5 });
    expect(accountExpiryView("2027-01-10T12:00:00Z", now)).toMatchObject({ state: "ok" });
    expect(accountExpiryView("2026-11-01T00:00:00Z", now).state).toBe("expired");
  });
});

describe("usedShare", () => {
  it("is null when the folder cannot be measured", () => {
    expect(usedShare({ path: "/d", freeBytes: null, totalBytes: null, state: "unknown" })).toBeNull();
  });
  it("computes the used share", () => {
    expect(usedShare({ path: "/d", freeBytes: 25, totalBytes: 100, state: "ok" })).toBe(0.75);
  });
});

describe("canRetryBlockedImports", () => {
  it("needs a reachable blocked import", () => {
    expect(canRetryBlockedImports({ total: 3, reachable: 0 })).toBe(false);
    expect(canRetryBlockedImports({ total: 3, reachable: 2 })).toBe(true);
    expect(canRetryBlockedImports(undefined)).toBe(false);
  });
});

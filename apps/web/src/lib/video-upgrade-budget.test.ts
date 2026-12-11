import { expect, it } from "vitest";
import { readVideoUpgradeBudget, readVideoUpgradeBudgetHold, videoUpgradeBudgetPayload } from "./video-upgrade-budget.js";
const now = Date.parse("2026-11-16T09:00:00Z");
const value = { enabled: true, valid: true, weeklyLimitBytes: 1000, weekStart: "2026-11-16T00:00:00.000Z", resetsAt: "2026-11-23T00:00:00.000Z", timeZone: "UTC", accounting: "payload-byte-admission", coverage: "admissions-since-enabled", accountingStartedAt: "2026-11-16T08:00:00.000Z", chargedBytes: 600, reservedBytes: 600, recordedDownloadedBytes: 200, remainingBytes: 400, legacyActiveUnaccounted: false, exhausted: false, revision: "a".repeat(64) };
it("retains the admission/lower-bound scope and rejects stale or inconsistent counters", () => {
  expect(readVideoUpgradeBudget(value, now)?.remainingBytes).toBe(400);
  expect(readVideoUpgradeBudget(value, Date.parse(value.resetsAt))).toBeNull();
  expect(readVideoUpgradeBudget({ ...value, remainingBytes: 1000 }, now)).toBeNull();
  expect(readVideoUpgradeBudget({ ...value, chargedBytes: 100, remainingBytes: 900 }, now)).toBeNull();
  expect(readVideoUpgradeBudget({ ...value, valid: false, chargedBytes: null, reservedBytes: null, recordedDownloadedBytes: null, remainingBytes: null, exhausted: true }, now)?.valid).toBe(false);
});
it("requires a positive exact byte amount or explicit disabled null, never treats zero as unlimited", () => {
  expect(videoUpgradeBudgetPayload(true, "20", value.revision)?.weeklyLimitBytes).toBe(20 * 1024 ** 3);
  expect(videoUpgradeBudgetPayload(true, "0", value.revision)).toBeNull();
  expect(videoUpgradeBudgetPayload(true, "0.0000000001", value.revision)).toBeNull();
  expect(videoUpgradeBudgetPayload(false, "", value.revision)?.weeklyLimitBytes).toBeNull();
  expect(videoUpgradeBudgetPayload(false, "", "stale")).toBeNull();
  expect(readVideoUpgradeBudgetHold({ reason: "weekly-limit", resetsAt: value.resetsAt })?.reason).toBe("weekly-limit");
  expect(readVideoUpgradeBudgetHold({ reason: "arbitrary", resetsAt: value.resetsAt })).toBeNull();
});

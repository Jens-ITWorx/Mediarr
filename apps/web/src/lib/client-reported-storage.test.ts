import { expect, it } from "vitest";
import { readReportedClientStorage, storageWarningBytes, STORAGE_GIB } from "./client-reported-storage.js";
const fixture = () => ({ source: "client-api", scope: "configured-default-folders", state: "reported", reason: null, observedAt: new Date().toISOString(), folders: [{ role: "default-save", freeBytes: 0, totalBytes: null, approximate: false, state: "low" }], warning: { minFreeBytes: 20 * STORAGE_GIB, enabled: true, revision: "2026-11-16T00:00:00.000Z" } });
it("keeps native free-only zero known and drops stale or contradictory evidence", () => {
  const value = fixture(), now = Date.parse(value.observedAt);
  expect(readReportedClientStorage(value, now)?.folders[0]?.freeBytes).toBe(0);
  expect(readReportedClientStorage(value, now + 600001)).toMatchObject({ state: "unknown", reason: "stale", folders: [], observedAt: null });
  expect(readReportedClientStorage(value, now - 1)?.state).toBe("unknown");
  expect(readReportedClientStorage({ ...value, folders: [{ ...value.folders[0], freeBytes: 100, totalBytes: 50 }] }, now)).toBeNull();
  expect(readReportedClientStorage({ ...value, state: "unknown", reason: "read-failed" }, now)).toBeNull();
  expect(readReportedClientStorage({ ...value, warning: { ...value.warning, minFreeBytes: 0, enabled: false }, folders: [{ ...value.folders[0], state: "disabled" }] }, now)?.warning.enabled).toBe(false);
});
it("converts thresholds exactly and keeps zero explicit without rounding unsafe byte values", () => {
  expect(storageWarningBytes("20")).toBe(20 * STORAGE_GIB); expect(storageWarningBytes("0")).toBe(0);
  expect(storageWarningBytes("0.5")).toBe(STORAGE_GIB / 2);
  expect(storageWarningBytes(String(1 / STORAGE_GIB))).toBe(1);
  expect(storageWarningBytes("-1")).toBeNull(); expect(storageWarningBytes("Infinity")).toBeNull(); expect(storageWarningBytes("")).toBeNull();
  expect(storageWarningBytes("0.00000000001")).toBeNull(); expect(storageWarningBytes("9999999999")).toBeNull();
});

import { expect, it } from "vitest";
import { readDownloadCategoryDrift, readDownloadDestination } from "./download-readiness.js";
it("accepts only the bounded canonical title folder, not absolute paths, filenames or multi-target guesses", () => {
  const value = { state: "planned", scope: "title-folder", rootLabel: "Films", relativeFolder: "Dune (2021)", source: "current-canonical-policy", reason: null };
  expect(readDownloadDestination(value)?.relativeFolder).toBe("Dune (2021)");
  expect(readDownloadDestination({ ...value, relativeFolder: "/host/private" })).toBeNull();
  expect(readDownloadDestination({ ...value, relativeFolder: "Dune/Season 1" })).toBeNull();
  expect(readDownloadDestination({ ...value, rootLabel: "C:private" })).toBeNull();
  expect(readDownloadDestination({ ...value, relativeFolder: "😀".repeat(31) })).toBeNull();
  expect(readDownloadDestination({ ...value, source: null })).toBeNull();
  expect(readDownloadDestination({ ...value, scope: "file" })).toBeNull();
  expect(readDownloadDestination({ ...value, state: "unknown", rootLabel: null, relativeFolder: null, source: null, reason: "multi-target" })?.state).toBe("unknown");
});
it("keeps explicitly cleared native categories distinct from missing, expired or contradictory evidence", () => {
  const now = Date.now(), value = { state: "changed", expected: "Films", reported: "", observedAt: new Date(now).toISOString(), reason: null };
  expect(readDownloadCategoryDrift(value, now)?.reported).toBe("");
  expect(readDownloadCategoryDrift({ ...value, reported: null }, now)).toBeNull();
  expect(readDownloadCategoryDrift({ ...value, expected: "x".repeat(257) }, now)).toBeNull();
  expect(readDownloadCategoryDrift({ ...value, reported: "Films" }, now)).toBeNull();
  expect(readDownloadCategoryDrift(value, now + 600001)).toMatchObject({ state: "unknown", reason: "stale", reported: null });
  expect(readDownloadCategoryDrift(value, now - 1)?.state).toBe("unknown");
  expect(readDownloadCategoryDrift({ state: "unknown", expected: null, reported: null, observedAt: null, reason: "not-reported" }, now)?.reason).toBe("not-reported");
});

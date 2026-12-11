import { expect, it } from "vitest";
import { cleanupKnownEstimate, cleanupParams, cleanupRequest, readCleanupAdvice, readWeeklyCleanupAdvice } from "./cleanup-proposals.js";
import { advice, mixedAdvice } from "./cleanup-proposals.fixture.js";
it("bounds the request and accepts advisory-only bytes with an independent fresh review", () => {
  expect(cleanupRequest("1.5", "180")).toEqual({ targetBytes: 1610612736, olderThanDays: 180 });
  expect(cleanupRequest("", "30")).toEqual({ olderThanDays: 30 });
  for (const [target, age] of [["-1", "180"], ["Infinity", "180"], ["1e99", "180"], ["1", "29"], ["1", "180.5"]]) expect(cleanupRequest(target!, age!)).toBeNull();
  expect(readCleanupAdvice(advice)).toEqual(advice);
  expect(readCleanupAdvice({ ...advice, immediateFreedBytes: 1024 })).toBeNull();
  expect(readCleanupAdvice({ ...advice, requiresFreshReview: false })).toBeNull();
});
it("rejects fabricated yield, unsafe review identities and unknown hardlink yield counted toward the target", () => {
  expect(readCleanupAdvice({ ...advice, selection: { ...advice.selection, potentialDiskBytes: 999999 } })).toBeNull();
  expect(readCleanupAdvice({ ...advice, candidates: [{ ...advice.candidates[0], potentialDiskBytes: null }] })).toBeNull();
  expect(readCleanupAdvice({ ...advice, candidates: [{ ...advice.candidates[0], review: { kind: "library-deletion", mediaKind: "movie", identityId: "../../secret" } }] })).toBeNull();
  expect(readCleanupAdvice({ ...advice, candidates: [{ ...advice.candidates[0], potentialDiskBytes: null, fileEstimates: [{ ...advice.candidates[0]!.fileEstimates[0], potentialDiskBytes: null }] }], selection: { ...advice.selection, ids: [], libraryBytes: 0, potentialDiskBytes: 0, targetCoveredByEstimate: false } })).not.toBeNull();
});
it("serializes an explicit empty selection and preserves opaque cursors without guessing IDs", () => {
  const empty = cleanupParams({ olderThanDays: 180, manualSelection: true, selectedIds: [], cursor: "opaque+/=" });
  expect(empty.get("manualSelection")).toBe("true");
  expect(empty.getAll("selectedIds")).toEqual([]);
  expect(empty.get("cursor")).toBe("opaque+/=");
  expect(cleanupParams({ olderThanDays: 180, selectedIds: ["a", "b"] }).getAll("selectedIds")).toEqual(["a", "b"]);
});
it("keeps weekly public coverage and fresh per-file yield bounded and deduplicated", () => {
  const weekly = { available: true, week: advice.generatedAt, observedAt: advice.generatedAt, complete: true, incomplete: false, budgetLimited: false, coverage: "captured-public-proposals-only", candidates: advice.candidates, nextOffset: null };
  expect(readWeeklyCleanupAdvice(weekly, 0)?.available).toBe(true);
  expect(readWeeklyCleanupAdvice({ ...weekly, coverage: "all-household-files" }, 0)).toBeNull();
  expect(readWeeklyCleanupAdvice({ ...weekly, nextOffset: 0 }, 0)).toBeNull();
  expect(cleanupKnownEstimate([...advice.candidates, ...advice.candidates])).toBe(1024);
  expect(cleanupKnownEstimate([advice.candidates[0]!, { ...advice.candidates[0]!, potentialDiskBytes: null, fileEstimates: [{ ...advice.candidates[0]!.fileEstimates[0]!, potentialDiskBytes: null }] }])).toBe(0);
});
it("supports the selectable four-source mix without double counting or treating quick hashes as full-byte proof", () => {
  expect(readCleanupAdvice(mixedAdvice)?.selection.potentialDiskBytes).toBe(3072);
  const candidates = mixedAdvice.candidates.map(row => row.source === "byte-duplicate" ? { ...row, review: { ...row.review, proof: "quick-hash" } } : row);
  expect(readCleanupAdvice({ ...mixedAdvice, candidates })).toBeNull();
  expect(readCleanupAdvice({ ...mixedAdvice, selection: { ...mixedAdvice.selection, potentialDiskBytes: 5120 } })).toBeNull();
});

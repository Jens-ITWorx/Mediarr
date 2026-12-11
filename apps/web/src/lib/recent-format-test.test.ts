import { describe, expect, it } from "vitest";
import { prepareRecentFormatRequest, readRecentFormatTest, recentFormatDraftKey, stableRecentFormatJson, type RecentFormatDraft } from "./recent-format-test.js";
const requestId = "11111111-1111-4111-8111-111111111111", time = "2026-11-07T12:00:00.000Z";
const draft = (): RecentFormatDraft => ({ draftId: "local-format", name: "Web rule", formatId: "saved-format", formatUpdatedAt: time, editorVersion: 3, spec: { conditions: [{ type: "title", patterns: ["WEB"] }] }, mediaDomains: ["movie"] });
const request = () => prepareRecentFormatRequest(draft(), requestId)!;
const sample = (n: number) => ({ id: String(n).repeat(64), title: `Stored release ${n}`, recordedAt: time, domain: "movie", sizeBytes: null as number | null, titleTruncated: false, canonicalMatched: false as boolean | null, canonicalValid: true as boolean | null, evidenceComplete: false, unknownReason: "missing_condition_facts" as string | null });
const response = () => ({ ...request(), draftHash: "f".repeat(64), counts: { observationsScanned: 5, uniqueCandidates: 4, duplicateObservations: 1, matched: 1, notMatched: 1, unknown: 1, invalid: 1, outOfScope: 0, evaluated: 4, canonicalMatched: 1, canonicalNotMatched: 2, insufficientHistory: true }, provenance: { source: "decision_snapshots", selectionScope: "recent-snapshot-window-current-access", unreadableSnapshots: 0, evidenceScope: "recorded-title-and-size-reparsed", canonicalSpecVersion: "legacy", legacyMissingFacts: true, snapshotLimit: 500, snapshotsExamined: 2, historyComplete: true }, examples: { matched: [{ ...sample(1), canonicalMatched: true, evidenceComplete: true, unknownReason: null }], notMatched: [{ ...sample(2), evidenceComplete: true, unknownReason: null }], unknown: [sample(3)], invalid: [{ ...sample(4), canonicalValid: false, unknownReason: null }] } });
describe("ST025 exact current draft", () => {
  it("uses stable object keys but preserves expression/array order and metadata binding", () => {
    expect(stableRecentFormatJson({ b: 1, a: 2 })).toBe(stableRecentFormatJson({ a: 2, b: 1 }));
    expect(stableRecentFormatJson([1, 2])).not.toBe(stableRecentFormatJson([2, 1]));
    expect(recentFormatDraftKey(draft())).not.toBe(recentFormatDraftKey({ ...draft(), editorVersion: 4 }));
    expect(recentFormatDraftKey(draft())).not.toBe(recentFormatDraftKey({ ...draft(), draftId: "another-local-format" }));
  });
  it("refuses non-finite, cyclic and non-JSON draft facts instead of colliding them with null", () => {
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    for (const value of [NaN, Infinity, cyclic, new Date()]) expect(stableRecentFormatJson(value)).toBeNull();
    expect(prepareRecentFormatRequest({ ...draft(), spec: { size: NaN } }, requestId)).toBeNull();
    expect(prepareRecentFormatRequest({ ...draft(), spec: undefined }, requestId)).toBeNull();
  });
  it("binds saved formats to their reviewed version while allowing explicit new unsaved drafts", () => {
    expect(request().formatId).toBe("saved-format");
    expect(prepareRecentFormatRequest({ ...draft(), formatId: null, formatUpdatedAt: time }, requestId)).toBeNull();
    expect(prepareRecentFormatRequest({ ...draft(), formatId: null, formatUpdatedAt: null }, requestId)?.formatId).toBeNull();
  });
});
describe("ST025 canonical booleans versus evidence completeness", () => {
  it("preserves a legacy false result in the separate canonical total without relabeling unknown as known nonmatch", () => {
    const result = readRecentFormatTest(response(), request());
    expect(result?.counts.notMatched).toBe(1); expect(result?.counts.canonicalNotMatched).toBe(2); expect(result?.counts.unknown).toBe(1);
    expect(result?.examples.unknown[0]?.canonicalMatched).toBe(false); expect(result?.examples.unknown[0]?.canonicalValid).toBe(true); expect(result?.provenance.legacyMissingFacts).toBe(true);
  });
  it("rejects response binding drift in run, saved format/version, spec and media scope", () => {
    for (const value of [{ ...response(), requestId: "22222222-2222-4222-8222-222222222222" }, { ...response(), formatId: "another" }, { ...response(), formatUpdatedAt: "2026-11-07T12:00:01.000Z" }, { ...response(), spec: { conditions: [] } }, { ...response(), mediaDomains: ["series"] }]) expect(readRecentFormatTest(value, request())).toBeNull();
  });
  it("rejects incoherent bucket booleans/completeness and duplicate sample IDs", () => {
    const contradiction = response(); contradiction.examples.matched[0]!.canonicalMatched = false;
    expect(readRecentFormatTest(contradiction, request())).toBeNull();
    const unknown = response(); unknown.examples.unknown[0]!.evidenceComplete = true;
    expect(readRecentFormatTest(unknown, request())).toBeNull();
    const duplicate = response(); duplicate.examples.notMatched[0]!.id = duplicate.examples.matched[0]!.id;
    expect(readRecentFormatTest(duplicate, request())).toBeNull();
  });
  it("rejects count partitions, over500 scans and non-whitelisted source payload", () => {
    const counts = response(); counts.counts.notMatched++;
    expect(readRecentFormatTest(counts, request())).toBeNull();
    expect(readRecentFormatTest({ ...response(), rawCandidates: [{ credentials: "forbidden fixture data" }] }, request())).toBeNull();
    const oversized = response(); oversized.counts.observationsScanned = 501;
    expect(readRecentFormatTest(oversized, request())).toBeNull();
  });
  it("distinguishes valid empty history from a malformed or failed read", () => {
    const value = response(); value.counts = { observationsScanned: 0, uniqueCandidates: 0, duplicateObservations: 0, matched: 0, notMatched: 0, unknown: 0, invalid: 0, outOfScope: 0, evaluated: 0, canonicalMatched: 0, canonicalNotMatched: 0, insufficientHistory: true }; value.provenance.snapshotsExamined = 0; value.provenance.legacyMissingFacts = false; value.examples = { matched: [], notMatched: [], unknown: [], invalid: [] };
    expect(readRecentFormatTest(value, request())?.counts.observationsScanned).toBe(0);
    expect(readRecentFormatTest({}, request())).toBeNull();
  });
  it("accepts a bounded500 window without claiming exhausted history", () => {
    const value = response(); value.counts = { observationsScanned: 500, uniqueCandidates: 500, duplicateObservations: 0, matched: 100, notMatched: 200, unknown: 100, invalid: 50, outOfScope: 50, evaluated: 400, canonicalMatched: 120, canonicalNotMatched: 230, insufficientHistory: false }; value.provenance.snapshotsExamined = 500; value.provenance.historyComplete = false;
    expect(readRecentFormatTest(value, request())?.provenance.historyComplete).toBe(false);
    value.provenance.historyComplete = true; expect(readRecentFormatTest(value, request())).toBeNull();
  });
});


it("keeps unreadable visible snapshots separate from actual release observations", () => {
  const value = response(); value.counts = { observationsScanned: 0, uniqueCandidates: 0, duplicateObservations: 0, matched: 0, notMatched: 0, unknown: 0, invalid: 0, outOfScope: 0, evaluated: 0, canonicalMatched: 0, canonicalNotMatched: 0, insufficientHistory: true }; value.examples = { matched: [], notMatched: [], unknown: [], invalid: [] }; value.provenance.historyComplete = false; value.provenance.snapshotsExamined = 1; value.provenance.unreadableSnapshots = 1; value.provenance.legacyMissingFacts = false;
  const result = readRecentFormatTest(value, request());
  expect(result?.counts.observationsScanned).toBe(0); expect(result?.counts.unknown).toBe(0); expect(result?.provenance.unreadableSnapshots).toBe(1);
});

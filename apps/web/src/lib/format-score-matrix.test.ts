import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { claimMatrixFlow, matrixReceiptMatches, matrixSnapshot, settleMatrixFlow, type MatrixApply, type MatrixFlow } from "./format-score-matrix.js";
import { configuredScoreSum, matrixCellScore, matrixDraftSum, parseMatrixScore } from "./format-score-matrix.js";
describe("ST027 configured weights, not release scores", () => {
  it("keeps finite negative/decimal/zero values and never treats a blank or partial draft as zero", () => {
    expect(parseMatrixScore("-12.5")).toBe(-12.5); expect(parseMatrixScore("0")).toBe(0); expect(parseMatrixScore("1e3")).toBe(1000);
    for (const value of ["", " ", "-", "12x", "NaN", "Infinity"]) expect(parseMatrixScore(value)).toBeNull();
  });
  it("sums all configured weights, including unavailable format references; invalid or overflow stays unknown", () => {
    expect(configuredScoreSum({ known: 100, unavailable: -25.5 })).toBe(74.5);
    expect(configuredScoreSum({})).toBe(0);
    expect(configuredScoreSum({ invalid: "25" })).toBeNull();
    expect(configuredScoreSum({ a: Number.MAX_VALUE, b: Number.MAX_VALUE })).toBeNull();
    expect(matrixCellScore({}, "registered-format")).toBe(0);
    expect(matrixCellScore({ existing: null }, "existing")).toBeNull();
  });
  it("only removes an unavailable weight after explicit per-cell removal and preserves unrelated profiles", () => {
    const scores = { known: 10, unavailable: 15 };
    expect(matrixDraftSum(scores, "a", [{ profileId: "b", formatId: "unavailable", value: null }])).toBe(25);
    expect(matrixDraftSum(scores, "a", [{ profileId: "a", formatId: "unavailable", value: null }])).toBe(10);
    expect(scores).toEqual({ known: 10, unavailable: 15 });
    expect(matrixDraftSum(scores, "a", [{ profileId: "a", formatId: "known", value: "" }])).toBeNull();
  });
  it("treats legacy format IDs as literal dictionary keys", () => {
    const scores = JSON.parse('{"__proto__":4,"constructor":2}') as Record<string, number>;
    expect(matrixDraftSum(scores, "a", [{ profileId: "a", formatId: "__proto__", value: "-1.5" }])).toBe(0.5);
    expect(matrixDraftSum(scores, "a", [{ profileId: "a", formatId: "__proto__", value: null }])).toBe(2);
    expect(scores["__proto__"]).toBe(4);
  });
});


const id = "11111111-1111-4111-8111-111111111111", formatId = "22222222-2222-4222-8222-222222222222", op = "33333333-3333-4333-8333-333333333333", before = "2026-11-07T12:00:00.000Z", after = "2026-11-07T12:00:00.001Z";
const snapshot = () => ({ scope: "configured-format-weights", catalogRevision: "a".repeat(64), rows: [{ id: formatId, name: "Known format", kind: "registered", updatedAt: before }, { id: "gone", name: null, kind: "missing", updatedAt: null }], paging: { offset: 0, limit: 50, total: 2, hasMore: false }, profiles: [{ id, name: "Saved profile", updatedAt: before, revision: "b".repeat(64), isDefault: false, archivedAt: null, cells: [{ formatId, present: false, score: 0 }, { formatId: "gone", present: true, score: 15 }], configuredTotal: 15, invalidFormatIds: ["gone"], invalidFormatCount: 1, invalidWeights: false }] });
const request = (): MatrixApply => ({ operationId: op, expectedCatalogRevision: "a".repeat(64), profiles: [{ id, expectedUpdatedAt: before, expectedRevision: "b".repeat(64), cells: [{ formatId, score: -12.5 }, { formatId: "gone", score: null }] }] });
const receipt = () => ({ operationId: op, catalogRevision: "a".repeat(64), profiles: [{ id, reviewedUpdatedAt: before, reviewedRevision: "b".repeat(64), updatedAt: after, revision: "c".repeat(64), changed: true, configuredTotal: -12.5, appliedCells: request().profiles[0]!.cells }] });
describe("ST027 full current identity and revision binding", () => {
  it("accepts registered absent-zero and explicit missing weights without inventing a format name", () => {
    const parsed = matrixSnapshot(snapshot(), [id], 0);
    expect(parsed?.rows[1]?.name).toBeNull(); expect(parsed?.profiles[0]?.cells[0]?.score).toBe(0);
    expect(parsed?.profiles[0]?.configuredTotal).toBe(15);
  });
  it("rejects foreign/duplicate selected IDs, offsets, mixed profile revisions and catalog drift", () => {
    const initial = matrixSnapshot(snapshot(), [id], 0)!;
    expect(matrixSnapshot(snapshot(), [formatId], 0)).toBeNull();
    expect(matrixSnapshot(snapshot(), [id, id], 0)).toBeNull();
    expect(matrixSnapshot(snapshot(), [id], 50)).toBeNull();
    const changed = snapshot(); changed.profiles[0]!.revision = "d".repeat(64);
    expect(matrixSnapshot(changed, [id], 0, initial)).toBeNull();
    expect(matrixSnapshot({ ...snapshot(), catalogRevision: "d".repeat(64) }, [id], 0, initial)).toBeNull();
  });
  it("keeps malformed whole-map presence unknown and never upgrades it to absent zero", () => {
    const value = snapshot(); value.profiles[0]!.invalidWeights = true;
    const unknown = { ...value, profiles: [{ ...value.profiles[0]!, cells: value.profiles[0]!.cells.map(cell => ({ ...cell, present: null, score: null })), invalidFormatIds: [], invalidFormatCount: null, configuredTotal: null }] };
    expect(matrixSnapshot(unknown, [id], 0)?.profiles[0]?.cells[0]?.present).toBeNull();
  });
});
describe("ST027 exact atomic receipt and durable operation", () => {
  it("requires the same operation/catalog/profile revisions and exact finite/null reviewed changes", () => {
    expect(matrixReceiptMatches(receipt(), request())).toBe(true);
    expect(matrixReceiptMatches({ ...receipt(), operationId: id }, request())).toBe(false);
    expect(matrixReceiptMatches({ ...receipt(), catalogRevision: "f".repeat(64) }, request())).toBe(false);
    const wrong = receipt(); wrong.profiles[0]!.appliedCells = [{ formatId, score: 0 }];
    expect(matrixReceiptMatches(wrong, request())).toBe(false);
    const stale = receipt(); stale.profiles[0]!.reviewedRevision = "f".repeat(64);
    expect(matrixReceiptMatches(stale, request())).toBe(false);
    const falseRemoval = receipt(); falseRemoval.profiles[0]!.changed = false; falseRemoval.profiles[0]!.updatedAt = before; falseRemoval.profiles[0]!.revision = "b".repeat(64);
    expect(matrixReceiptMatches(falseRemoval, request())).toBe(false);
    const numericRequest = request(); numericRequest.profiles[0]!.cells = [{ formatId, score: 12.5 }];
    const unchangedNumeric = receipt(); unchangedNumeric.profiles[0]!.appliedCells = numericRequest.profiles[0]!.cells;
    unchangedNumeric.profiles[0]!.changed = false; unchangedNumeric.profiles[0]!.updatedAt = before; unchangedNumeric.profiles[0]!.revision = "b".repeat(64);
    expect(matrixReceiptMatches(unchangedNumeric, numericRequest)).toBe(false);
  });
  it("adopts one synchronous claim, blocks unknown repeat and ignores late foreign/purged settlement", () => {
    const client = new QueryClient(), key = ["format-score-matrix-flow", "actor", false, "admin"];
    client.setQueryData<MatrixFlow | null>(key, null); let claims = 0;
    for (const operationId of [op, id]) client.setQueryData<MatrixFlow | null>(key, old => { const next = claimMatrixFlow(old, { ...request(), operationId }); if (next) claims++; return next ?? old; });
    expect(claims).toBe(1);
    client.setQueryData<MatrixFlow | null>(key, old => settleMatrixFlow(old, op, "uncertain"));
    expect(claimMatrixFlow(client.getQueryData(key), { ...request(), operationId: id })).toBeNull();
    client.setQueryData<MatrixFlow | null>(key, old => settleMatrixFlow(old, id, "saved"));
    expect(client.getQueryData<MatrixFlow>(key)?.stage).toBe("uncertain");
    client.removeQueries({ queryKey: key, exact: true });
    client.setQueryData<MatrixFlow | null>(key, old => settleMatrixFlow(old, op, "saved"));
    expect(client.getQueryState(key)).toBeUndefined(); client.clear();
  });
});


describe("ST027 legacy identities", () => {
  it("binds comma-containing profile IDs and empty missing-format IDs without changing them", () => {
    const value = snapshot(); value.profiles[0]!.id = "legacy,profile"; value.rows[1]!.id = ""; value.profiles[0]!.cells[1]!.formatId = ""; value.profiles[0]!.invalidFormatIds = [""];
    expect(matrixSnapshot(value, ["legacy,profile"], 0)?.profiles[0]?.cells[1]?.formatId).toBe("");
  });
});

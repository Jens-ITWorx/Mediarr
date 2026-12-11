import { describe, expect, it } from "vitest";
import { t } from "../i18n/messages.js";
import { readImportUndoReview, reviewSummary } from "./import-undo.js";

const file = (verdict: string, method = "move") => ({ libraryPath: `/lib/${verdict}`, originalPath: "/dl/x", method, verdict, libraryUnchanged: true, originalPresent: false });

describe("OP098 import undo review reader", () => {
  it("reads a review and summarises it honestly", () => {
    const kept = readImportUndoReview({ planId: "p", planStatus: "completed", completedAt: null, method: "hardlink", files: [file("kept_original", "hardlink")], undoOffered: false });
    expect(reviewSummary(kept)).toBe(t("importUndo.summary.kept"));
    const move = readImportUndoReview({ planId: "p", planStatus: "completed", completedAt: null, method: "move", files: [file("move_reversible_evidence")], undoOffered: false });
    expect(reviewSummary(move)).toBe(t("importUndo.summary.moveEvidence"));
    const mixed = readImportUndoReview({ planId: "p", planStatus: "completed", completedAt: null, method: "mixed", files: [file("move_reversible_evidence"), file("move_library_changed")], undoOffered: false });
    expect(reviewSummary(mixed)).toBe(t("importUndo.summary.mixed"));
    const failed = readImportUndoReview({ planId: "p", planStatus: "failed", completedAt: null, method: "move", files: [], undoOffered: false });
    expect(reviewSummary(failed)).toBe(t("importUndo.notCompleted"));
  });

  it("never trusts an answer that claims an undo is offered, or unknown verdicts", () => {
    expect(() => readImportUndoReview({ planStatus: "completed", method: "move", files: [], undoOffered: true })).toThrow();
    expect(() => readImportUndoReview({ planStatus: "completed", method: "move", files: [file("delete_it")], undoOffered: false })).toThrow();
    expect(() => readImportUndoReview(null)).toThrow();
  });
});

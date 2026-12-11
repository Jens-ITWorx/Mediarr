import { t, type MessageKey } from "../i18n/messages.js";

/**
 * OP098 — the read-only answer to "can this import be undone?". The server compares the File
 * Operation Journal with the files on disk; this module only reads that answer strictly and turns
 * each verdict into words. No verdict ever offers an action.
 */

export type ImportMethod = "move" | "hardlink" | "reflink" | "copy" | "unknown";
export type ImportUndoVerdict =
  | "move_reversible_evidence"
  | "move_library_changed"
  | "move_original_occupied"
  | "move_original_folder_missing"
  | "move_cross_filesystem"
  | "kept_original"
  | "unknown_method";

export interface ImportUndoFile {
  libraryPath: string;
  originalPath: string | null;
  method: ImportMethod;
  verdict: ImportUndoVerdict;
  originalPresent: boolean | null;
}

export interface ImportUndoReview {
  planStatus: string;
  method: ImportMethod | "mixed";
  files: ImportUndoFile[];
}

const METHODS: readonly ImportMethod[] = ["move", "hardlink", "reflink", "copy", "unknown"];
const VERDICTS: readonly ImportUndoVerdict[] = [
  "move_reversible_evidence",
  "move_library_changed",
  "move_original_occupied",
  "move_original_folder_missing",
  "move_cross_filesystem",
  "kept_original",
  "unknown_method",
];

export function readImportUndoReview(raw: unknown): ImportUndoReview {
  const fail = (): never => {
    throw new Error(t("importUndo.invalidAnswer"));
  };
  if (!raw || typeof raw !== "object") return fail();
  const value = raw as Record<string, unknown>;
  // the server never offers execution; an answer claiming otherwise is not trusted
  if (value.undoOffered !== false || typeof value.planStatus !== "string" || !Array.isArray(value.files)) return fail();
  const method = value.method === "mixed" ? "mixed" : (METHODS.find((m) => m === value.method) ?? fail());
  const files = value.files.map((entry): ImportUndoFile => {
    const f = entry as Record<string, unknown> | null;
    if (!f || typeof f.libraryPath !== "string" || !(f.originalPath === null || typeof f.originalPath === "string")) return fail();
    return {
      libraryPath: f.libraryPath,
      originalPath: f.originalPath as string | null,
      method: METHODS.find((m) => m === f.method) ?? fail(),
      verdict: VERDICTS.find((v) => v === f.verdict) ?? fail(),
      originalPresent: typeof f.originalPresent === "boolean" ? f.originalPresent : null,
    };
  });
  return { planStatus: value.planStatus, method, files };
}

export function verdictKey(verdict: ImportUndoVerdict): MessageKey {
  return `importUndo.verdict.${verdict}` as MessageKey;
}

export function methodKey(method: ImportMethod | "mixed"): MessageKey {
  return `importUndo.method.${method}` as MessageKey;
}

/** A summary line for the whole import: only a completed import has anything to undo. */
export function reviewSummary(review: ImportUndoReview): string {
  if (review.planStatus !== "completed") return t("importUndo.notCompleted");
  if (review.files.length === 0) return t("importUndo.noFiles");
  if (review.files.every((f) => f.verdict === "kept_original")) return t("importUndo.summary.kept");
  if (review.files.every((f) => f.verdict === "move_reversible_evidence")) return t("importUndo.summary.moveEvidence");
  return t("importUndo.summary.mixed");
}

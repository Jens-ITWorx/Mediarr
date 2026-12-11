import { promises as fsp } from "node:fs";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db } from "@mediarr/database";
import { quickHash } from "@mediarr/storage";

/**
 * OP098 — "can this import be undone?", answered from the File Operation Journal and current
 * filesystem evidence. READ-ONLY: it stats paths and compares the journal's recorded size and
 * quick hash, nothing more. It never moves, links or deletes anything.
 *
 * Only a MOVE import could in principle be reversed (the library file moved back to where it came
 * from). A hardlink, reflink or copy import left the original in place; undoing it would mean
 * deleting the library copy, which is an owner decision, so the review says so and offers nothing.
 * Executing even the move-back is not offered either: taking a file out of the library is a
 * destructive media effect, and the library-side records an import created (file assets, edition
 * or episode links, ownership claims) have no reviewed reverse path yet.
 */

export type ImportMethod = "move" | "hardlink" | "reflink" | "copy" | "unknown";

export type ImportUndoVerdict =
  /** move import whose evidence still holds: library file unchanged, original place free */
  | "move_reversible_evidence"
  /** move import, but the library file changed or is gone */
  | "move_library_changed"
  /** move import, but something now occupies the original path */
  | "move_original_occupied"
  /** move import, but the original folder no longer exists */
  | "move_original_folder_missing"
  /** move across filesystems: reversing it would be a full copy, never offered */
  | "move_cross_filesystem"
  /** hardlink/reflink/copy: the original stayed; undo would delete the library copy */
  | "kept_original"
  /** the journal does not say how the file was imported */
  | "unknown_method";

export interface ImportUndoFile {
  libraryPath: string;
  originalPath: string | null;
  method: ImportMethod;
  verdict: ImportUndoVerdict;
  /** null when not checked for this method */
  libraryUnchanged: boolean | null;
  originalPresent: boolean | null;
}

export interface ImportUndoReview {
  planId: string;
  planStatus: string;
  completedAt: string | null;
  method: ImportMethod | "mixed";
  files: ImportUndoFile[];
  /** never true: execution is deliberately not offered (see module comment) */
  undoOffered: false;
}

const METHODS: readonly ImportMethod[] = ["move", "hardlink", "reflink", "copy"];

async function exists(p: string): Promise<boolean> {
  return fsp.lstat(p).then(() => true, () => false);
}

async function libraryUnchanged(target: string, expected: { sizeBytes?: number; quickHash?: string }): Promise<boolean> {
  try {
    const stat = await fsp.lstat(target);
    if (!stat.isFile() || stat.size !== expected.sizeBytes || !expected.quickHash) return false;
    return (await quickHash(target)) === expected.quickHash;
  } catch {
    return false;
  }
}

/** The plan the review is about and the resource it imported for (for privacy scoping). */
export async function importUndoSubject(
  db: Db,
  planId: string
): Promise<{ resourceRef: string | null; correlationId: string }> {
  const plan = await db.selectFrom("import_plans").select(["id", "correlation_id"]).where("id", "=", planId).executeTakeFirst();
  if (!plan) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.importUndo.notFound"), 404);
  const grab = await db.selectFrom("grabs").select("resource_ref").where("import_plan_id", "=", planId).executeTakeFirst();
  return { resourceRef: grab?.resource_ref ?? null, correlationId: plan.correlation_id };
}

export async function reviewImportUndo(db: Db, planId: string): Promise<ImportUndoReview> {
  const plan = await db
    .selectFrom("import_plans")
    .select(["id", "status", "completed_at"])
    .where("id", "=", planId)
    .executeTakeFirst();
  if (!plan) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.importUndo.notFound"), 404);
  const ops = await db
    .selectFrom("file_operations")
    .select(["kind", "source_path", "target_path", "expected", "state"])
    .where("plan_id", "=", planId)
    .orderBy("step_index")
    .execute();
  // one entry per imported file: the first transfer step names method, source and final target
  const byTarget = new Map<string, { source: string | null; expected: Record<string, unknown>; crossDevice: boolean }>();
  for (const op of ops) {
    if (op.kind === "mkdir" || op.kind === "verify" || !op.target_path) continue;
    let expected: Record<string, unknown> = {};
    try {
      expected = JSON.parse(op.expected) as Record<string, unknown>;
    } catch {
      expected = {};
    }
    const current = byTarget.get(op.target_path);
    if (!current) {
      // a copy step that belongs to a move means the move crossed filesystems
      byTarget.set(op.target_path, { source: op.source_path, expected, crossDevice: op.kind === "copy" && expected.strategy === "move" });
    }
  }
  const files: ImportUndoFile[] = [];
  for (const [target, entry] of [...byTarget.entries()].slice(0, 200)) {
    const method: ImportMethod = METHODS.includes(entry.expected.strategy as ImportMethod)
      ? (entry.expected.strategy as ImportMethod)
      : "unknown";
    const base = { libraryPath: target, originalPath: entry.source, method };
    if (method === "unknown" || !entry.source) {
      files.push({ ...base, verdict: "unknown_method", libraryUnchanged: null, originalPresent: null });
      continue;
    }
    if (method !== "move") {
      files.push({ ...base, verdict: "kept_original", libraryUnchanged: null, originalPresent: await exists(entry.source) });
      continue;
    }
    if (entry.crossDevice) {
      files.push({ ...base, verdict: "move_cross_filesystem", libraryUnchanged: null, originalPresent: await exists(entry.source) });
      continue;
    }
    const unchanged = await libraryUnchanged(target, entry.expected as { sizeBytes?: number; quickHash?: string });
    const occupied = await exists(entry.source);
    const folder = await fsp.stat(path.dirname(entry.source)).then((s) => s.isDirectory(), () => false);
    const verdict: ImportUndoVerdict = !unchanged
      ? "move_library_changed"
      : occupied
        ? "move_original_occupied"
        : !folder
          ? "move_original_folder_missing"
          : "move_reversible_evidence";
    files.push({ ...base, verdict, libraryUnchanged: unchanged, originalPresent: occupied });
  }
  const methods = new Set(files.map((f) => f.method));
  return {
    planId: plan.id,
    planStatus: plan.status,
    completedAt: plan.completed_at,
    method: methods.size === 1 ? [...methods][0]! : methods.size === 0 ? "unknown" : "mixed",
    files,
    undoOffered: false,
  };
}

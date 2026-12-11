import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { quickHash } from "@mediarr/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reviewImportUndo } from "./services/importUndoReview.js";

/** OP098: the undo review is read-only and honest about what the journal and the disk say. */
describe("OP098 import undo review", () => {
  let context: TestDbContext;
  let dir: string;
  beforeEach(async () => {
    context = await createSqliteTestDb();
    dir = mkdtempSync(path.join(tmpdir(), "mediarr-undo-review-"));
    mkdirSync(path.join(dir, "downloads"), { recursive: true });
    mkdirSync(path.join(dir, "library"), { recursive: true });
  });
  afterEach(async () => {
    await context.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  const plan = async (id: string, status: "completed" | "failed" = "completed") =>
    context.handle.db.insertInto("import_plans").values({ id, status, plan: "{}", correlation_id: `c-${id}`, created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(), completed_at: status === "completed" ? new Date().toISOString() : null, error: null, op_count: 2 }).execute();
  let step = 0;
  const op = async (planId: string, kind: string, source: string | null, target: string, expected: Record<string, unknown>) =>
    context.handle.db.insertInto("file_operations").values({ id: `op-${++step}`, plan_id: planId, step_index: step, kind: kind as never,
      source_path: source, target_path: target, expected: JSON.stringify(expected), state: "done", attempt: 1, started_at: null, finished_at: null, error: null }).execute();

  it("a same-disk move with unchanged library file and a free original reads as reversible evidence, without touching anything", async () => {
    const source = path.join(dir, "downloads", "Movie.mkv");
    const target = path.join(dir, "library", "Movie (2020).mkv");
    writeFileSync(target, "movie-bytes");
    const expected = { strategy: "move", placeMode: "rename-source", sizeBytes: 11, quickHash: await quickHash(target) };
    await plan("p1");
    await op("p1", "mkdir", null, path.dirname(target), expected);
    await op("p1", "place", source, target, expected);
    await op("p1", "verify", source, target, expected);
    const review = await reviewImportUndo(context.handle.db, "p1");
    expect(review).toMatchObject({ method: "move", undoOffered: false });
    expect(review.files).toEqual([expect.objectContaining({ libraryPath: target, originalPath: source, verdict: "move_reversible_evidence", libraryUnchanged: true, originalPresent: false })]);

    // something now sits at the original place
    writeFileSync(source, "other");
    expect((await reviewImportUndo(context.handle.db, "p1")).files[0]?.verdict).toBe("move_original_occupied");
    rmSync(source);
    // the library file changed
    writeFileSync(target, "edited-bytes!");
    expect((await reviewImportUndo(context.handle.db, "p1")).files[0]?.verdict).toBe("move_library_changed");
  });

  it("hardlink and copy imports say the original stayed and offer nothing", async () => {
    const source = path.join(dir, "downloads", "Show.mkv");
    writeFileSync(source, "x");
    await plan("p2");
    await op("p2", "hardlink", source, path.join(dir, "library", "Show.mkv"), { strategy: "hardlink", sizeBytes: 1, quickHash: "h" });
    await op("p2", "copy", path.join(dir, "downloads", "B.mkv"), path.join(dir, "library", "B.mkv"), { strategy: "copy", sizeBytes: 1, quickHash: "h" });
    const review = await reviewImportUndo(context.handle.db, "p2");
    expect(review.method).toBe("mixed");
    expect(review.files.map((f) => f.verdict)).toEqual(["kept_original", "kept_original"]);
    expect(review.files[0]?.originalPresent).toBe(true);
    expect(review.undoOffered).toBe(false);
  });

  it("a cross-disk move is reported as such and an unknown plan is not found", async () => {
    await plan("p3");
    const target = path.join(dir, "library", "C.mkv");
    await op("p3", "copy", path.join(dir, "downloads", "C.mkv"), target, { strategy: "move", sizeBytes: 1, quickHash: "h" });
    await op("p3", "place", path.join(dir, "downloads", "C.mkv"), target, { strategy: "move", placeMode: "partial", sizeBytes: 1, quickHash: "h" });
    expect((await reviewImportUndo(context.handle.db, "p3")).files[0]?.verdict).toBe("move_cross_filesystem");
    await expect(reviewImportUndo(context.handle.db, "missing")).rejects.toMatchObject({ statusCode: 404 });
  });
});

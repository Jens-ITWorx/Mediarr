import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ImportExecutor, planImport } from "./index.js";
import { testWriteAuthorizer } from "./testing.js";

/** R2: File Operation Journal atomicity — no executable partial plan; move fenced against source drift. */
let dbCtx: TestDbContext;
let tmp: string;
beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-journal-"));
});
afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function source(name: string, bytes = "movie-bytes"): string {
  const p = path.join(tmp, name);
  writeFileSync(p, Buffer.from(bytes));
  return p;
}

describe("atomic plan materialization", () => {
  it("materializes the plan + all operations atomically (op_count matches)", async () => {
    const plan = await planImport({ files: [{ sourcePath: source("a.mkv"), targetPath: path.join(tmp, "lib", "A", "A.mkv"), role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: false });
    await new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() }).createPlan(plan);
    const planRow = await dbCtx.handle.db.selectFrom("import_plans").select(["op_count"]).where("id", "=", plan.id).executeTakeFirstOrThrow();
    const ops = await dbCtx.handle.db.selectFrom("file_operations").select((e) => e.fn.countAll<number>().as("n")).where("plan_id", "=", plan.id).executeTakeFirstOrThrow();
    expect(planRow.op_count).toBe(Number(ops.n));
    expect(planRow.op_count).toBeGreaterThan(0);
  });

  it("REFUSES a plan whose operations are incomplete (simulated partial materialization)", async () => {
    const target = path.join(tmp, "lib", "B", "B.mkv");
    const plan = await planImport({ files: [{ sourcePath: source("b.mkv"), targetPath: target, role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: false });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    // simulate a crash that left the materialization incomplete: drop one operation row
    const anOp = await dbCtx.handle.db.selectFrom("file_operations").select(["id"]).where("plan_id", "=", plan.id).executeTakeFirstOrThrow();
    await dbCtx.handle.db.deleteFrom("file_operations").where("id", "=", anOp.id).execute();

    const report = await executor.execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(report.reason).toMatch(/not fully materialized/);
    expect(existsSync(target)).toBe(false); // nothing executed
  });
});

describe("V4-J1 legacy-plan fail-closed refusal", () => {
  it("REFUSES a plan with NULL op_count (unprovable completeness) — invalidated, nothing executed", async () => {
    const target = path.join(tmp, "lib", "L", "L.mkv");
    const plan = await planImport({ files: [{ sourcePath: source("legacy.mkv"), targetPath: target, role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: false });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    // simulate a legacy row: clear op_count (as a pre-0030 plan would have)
    await dbCtx.handle.db.updateTable("import_plans").set({ op_count: null }).where("id", "=", plan.id).execute();

    const report = await executor.execute(plan.id);
    expect(report.status).toBe("failed");
    expect(report.reason).toMatch(/INVALIDATED_REPLAN_REQUIRED/);
    expect(report.reason).toMatch(/op_count missing/);
    expect(existsSync(target)).toBe(false); // never operated on any file
    // the plan is marked terminally invalidated and stays refused on re-execute
    const row = await dbCtx.handle.db.selectFrom("import_plans").select(["status", "error"]).where("id", "=", plan.id).executeTakeFirstOrThrow();
    expect(row.status).toBe("invalidated");
    const again = await executor.execute(plan.id);
    expect(again.status).toBe("failed");
    expect(existsSync(target)).toBe(false);
  });

  it("REFUSES a plan whose source-consuming op has NO captured source identity (pre-H8) — invalidated, source untouched", async () => {
    const src = source("no-identity.mkv");
    const target = path.join(tmp, "lib", "N", "N.mkv");
    // a MOVE plan → the place/rename-source (or copy) op consumes the source and needs its identity
    const plan = await planImport({ files: [{ sourcePath: src, targetPath: target, role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: false });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    // simulate a pre-H8 legacy plan: strip the captured sourceInode from every operation's `expected`.
    const ops = await dbCtx.handle.db.selectFrom("file_operations").select(["id", "expected"]).where("plan_id", "=", plan.id).execute();
    for (const op of ops) {
      const exp = JSON.parse(op.expected) as Record<string, unknown>;
      delete exp.sourceInode;
      delete exp.sourceDevice;
      delete exp.sourceType;
      await dbCtx.handle.db.updateTable("file_operations").set({ expected: JSON.stringify(exp) }).where("id", "=", op.id).execute();
    }

    const report = await executor.execute(plan.id);
    expect(report.status).toBe("failed");
    expect(report.reason).toMatch(/INVALIDATED_REPLAN_REQUIRED/);
    expect(report.reason).toMatch(/source identity/);
    expect(existsSync(src)).toBe(true); // the source was NEVER moved/consumed
    expect(existsSync(target)).toBe(false);
    expect((await dbCtx.handle.db.selectFrom("import_plans").select("status").where("id", "=", plan.id).executeTakeFirstOrThrow()).status).toBe("invalidated");
  });

  it("a modern plan (op_count set + captured source identity) still executes normally", async () => {
    const target = path.join(tmp, "lib", "M", "M.mkv");
    const plan = await planImport({ files: [{ sourcePath: source("modern.mkv"), targetPath: target, role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: false });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("completed");
    expect(existsSync(target)).toBe(true);
  });
});

describe("pre-op source-identity fence (move TOCTOU)", () => {
  it("REFUSES a same-device move whose source was replaced since planning (fail closed)", async () => {
    const src = source("c.mkv", "original-planned-content");
    const target = path.join(tmp, "lib", "C", "C.mkv");
    const plan = await planImport({ files: [{ sourcePath: src, targetPath: target, role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: false });
    expect(plan.files[0]!.strategy).toBe("move");
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);

    // the source is replaced by a DIFFERENT file at the same path AFTER planning (TOCTOU)
    writeFileSync(src, Buffer.from("something-completely-different-and-longer"));

    const report = await executor.execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(report.reason).toMatch(/step .*place/);
    expect(existsSync(target)).toBe(false); // the drifted file was NOT moved into the library
    expect(existsSync(src)).toBe(true); // source left intact for review
  });

  it("completes a same-device move when the source is unchanged", async () => {
    const src = source("d.mkv", "stable");
    const target = path.join(tmp, "lib", "D", "D.mkv");
    const plan = await planImport({ files: [{ sourcePath: src, targetPath: target, role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: false });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("completed");
    expect(existsSync(target)).toBe(true);
    expect(existsSync(src)).toBe(false);
  });

  it("REFUSES a same-device move when the destination appears at the final placement boundary", async () => {
    const src = source("late-target-source.mkv", "reviewed-source");
    const target = path.join(tmp, "lib", "Late", "Late.mkv");
    const plan = await planImport({
      files: [{ sourcePath: src, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
    });
    expect(plan.files[0]!.strategy).toBe("move");

    const executor = new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      beforeMoveRename: async (sourcePath, targetPath) => {
        expect(sourcePath).toBe(src);
        expect(targetPath).toBe(target);
        writeFileSync(target, Buffer.from("intruder-target"));
      },
    });
    await executor.createPlan(plan);

    const report = await executor.execute(plan.id);

    expect(report.status).toBe("needs_review");
    expect(report.reason).toMatch(/step .*place/);
    expect(readFileSync(src, "utf8")).toBe("reviewed-source");
    expect(readFileSync(target, "utf8")).toBe("intruder-target");
  });
});

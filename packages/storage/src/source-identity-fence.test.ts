import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  renameSync,
  existsSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ImportExecutor, planImport, sourceContentSnapshot, type ImportPolicy } from "./index.js";
import { testWriteAuthorizer } from "./testing.js";

/**
 * V3-H8 (V4-F5/F6/F7) — File Operation Journal source-object identity fencing. The plan records the
 * source's (dev, ino, type, size) at plan time; immediately before a source-consuming syscall the
 * executor re-lstats the source and REFUSES if it is a different object — even when the bytes are
 * byte-for-byte identical. The operator reviewed an object identity, not a path.
 *
 * The adversarial swap replaces the file UNDER the path (keep the original as a sibling, then rename
 * a replacement over the source), which keeps the original file id allocated on filesystems that
 * may otherwise reuse an inode immediately after delete.
 */
let dbCtx: TestDbContext;
let tmp: string;

beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-h8-"));
  mkdirSync(path.join(tmp, "src"), { recursive: true });
  mkdirSync(path.join(tmp, "lib"), { recursive: true });
});
afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const ORIGINAL = Buffer.from("ORIGINAL-MEDIA-BYTES-1234567890");

/** Replace the file at `p` with a NEW object carrying `bytes`, while retaining the old object. */
function swapObjectAt(p: string, bytes: Buffer): void {
  const displaced = `${p}.original`;
  const replacement = `${p}.replacement`;
  renameSync(p, displaced);
  writeFileSync(replacement, bytes);
  renameSync(replacement, p);
}

const policies: Record<
  string,
  { policy: ImportPolicy; preserveSource: boolean; consumesSource: boolean }
> = {
  hardlink: {
    policy: { preferHardlink: true, allowReflink: false, allowMove: false },
    preserveSource: true,
    consumesSource: false,
  },
  copy: {
    policy: { preferHardlink: false, allowReflink: false, allowMove: false },
    preserveSource: true,
    consumesSource: false,
  },
  move: {
    policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
    consumesSource: true,
  },
};

describe("V3-H8 source-object identity fence", () => {
  for (const [strategy, cfg] of Object.entries(policies)) {
    it(`${strategy}: refuses BEFORE the syscall when the source was replaced with a DIFFERENT inode (identical bytes)`, async () => {
      const src = path.join(tmp, "src", `${strategy}.mkv`);
      const target = path.join(tmp, "lib", `${strategy}.mkv`);
      writeFileSync(src, ORIGINAL);
      const originalIno = String(statSync(src, { bigint: true }).ino);

      // plan captures the source object identity (dev, ino, type, size)
      const plan = await planImport({
        files: [{ sourcePath: src, targetPath: target, role: "media" }],
        policy: cfg.policy,
        preserveSource: cfg.preserveSource,
      });

      // adversary swaps the file under the path with a NEW object — SAME bytes, new inode
      swapObjectAt(src, Buffer.from(ORIGINAL));
      expect(String(statSync(src, { bigint: true }).ino)).not.toBe(originalIno); // sanity: the inode really changed

      const executor = new ImportExecutor(dbCtx.handle.db, {
        authorizeWrite: testWriteAuthorizer(),
      });
      await executor.createPlan(plan);
      const report = await executor.execute(plan.id);

      // fail closed — refused, never operated on the replacement object
      expect(report.status).toBe("needs_review");
      // the journal step records WHY: the source object identity fence tripped
      const ops = await dbCtx.handle.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", plan.id)
        .execute();
      const refused = ops.find((o) => (o.error ?? "").includes("SOURCE_REPLACED"));
      expect(refused, "a step should be flagged SOURCE_REPLACED").toBeTruthy();
      // the target was never created from the replacement object
      expect(existsSync(target)).toBe(false);
      // the (replaced) source is left in place for a move — nothing was consumed under a wrong identity
      if (cfg.consumesSource) expect(existsSync(src)).toBe(true);
      // no link/copy/move step was marked done
      expect(
        ops.some((o) => o.state === "done" && ["hardlink", "copy", "place"].includes(o.kind))
      ).toBe(false);
    });
  }

  it("a reviewed full digest refuses a same-inode, same-size rewrite before any journal filesystem step", async () => {
    const src = path.join(tmp, "src", "content-bound.mkv");
    const targetDir = path.join(tmp, "lib", "must-not-be-created");
    const target = path.join(targetDir, "content-bound.mkv");
    writeFileSync(src, ORIGINAL);
    const before = statSync(src);
    const digest = (await sourceContentSnapshot(src)).sha256;
    const plan = await planImport({
      files: [
        {
          sourcePath: src,
          targetPath: target,
          role: "media",
          sourceContentSha256: digest,
        },
      ],
      policy: { preferHardlink: true, allowReflink: false, allowMove: false },
      preserveSource: true,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
    });
    await executor.createPlan(plan);

    const changed = Buffer.from(ORIGINAL);
    changed[10] = changed[10]! ^ 0xff;
    writeFileSync(src, changed);
    const after = statSync(src);
    expect(String(after.ino)).toBe(String(before.ino));
    expect(after.size).toBe(before.size);

    const report = await executor.execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(report.sourceChanged).toBe(true);
    expect(report.reason).toMatch(/SHA-256|SOURCE_CHANGED/i);
    expect(existsSync(targetDir)).toBe(false);
    const ops = await dbCtx.handle.db
      .selectFrom("file_operations")
      .select(["state"])
      .where("plan_id", "=", plan.id)
      .execute();
    expect(ops.every((operation) => operation.state === "pending")).toBe(true);
  });

  it("still imports normally when the source is untouched (control — the fence does not over-refuse)", async () => {
    const src = path.join(tmp, "src", "ok.mkv");
    const target = path.join(tmp, "lib", "ok.mkv");
    writeFileSync(src, ORIGINAL);
    const plan = await planImport({
      files: [{ sourcePath: src, targetPath: target, role: "media" }],
      policy: { preferHardlink: true, allowReflink: false, allowMove: false },
      preserveSource: true,
    });
    const executor = new ImportExecutor(dbCtx.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("completed");
    expect(existsSync(target)).toBe(true);
  });
});

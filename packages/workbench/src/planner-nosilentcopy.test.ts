import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type * as Storage from "@mediarr/storage";

/**
 * Workbench re-verify (adversarial) — NO SILENT hardlink→copy.
 *
 * planImport is KNOWN to downgrade a preserve-source link to a byte-doubling COPY when the target is
 * on a different filesystem than the source (packages/storage/src/plan.ts lines 119-126). The workbench
 * executor must NOT let an operator's APPROVED hardlink silently execute as that copy — the plan hash
 * covered "hardlink", not a copy that doubles storage. This mock reproduces exactly that cross-device
 * downgrade (only when the target path is marked "xdev"), so the guard is exercised deterministically
 * without needing two real filesystems in CI.
 */
vi.mock("@mediarr/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof Storage>();
  return {
    ...actual,
    planImport: vi.fn(async (input: Parameters<typeof actual.planImport>[0]) => {
      const real = await actual.planImport(input);
      if (input.files.some((f) => f.targetPath.includes("xdev"))) {
        return {
          ...real,
          files: real.files.map((f) => ({ ...f, strategy: "copy" as const, crossDevice: true })),
          warnings: [
            ...real.warnings,
            "cross-device: importing will COPY, doubling storage for this release",
          ],
        };
      }
      return real; // same-device: the real (hardlink) plan
    }),
  };
});

import { WorkbenchPlanExecutor, WorkbenchPlanStore, type PlanItemInput } from "./index.js";
import { testWriteAuthorizer } from "@mediarr/storage/testing";

let ctx: TestDbContext;
let tmp: string;
const mapping = (
  filePath: string,
  targetPath: string,
  over: Partial<PlanItemInput> = {}
): PlanItemInput => ({
  filePath,
  domain: "movie",
  targetPath,
  strategy: "move",
  sizeBytes: 100,
  preserveSource: false,
  targetRoot: path.join(tmp, "out"),
  ownershipExpectation: "unknown:0",
  ops: ["mkdir(target dir)", "move(source → target)"],
  warnings: [],
  storageDeltaBytes: 0,
  ...over,
});
const mk = (name: string): string => {
  const p = path.join(tmp, "in", name);
  writeFileSync(p, Buffer.from(`bytes-${name}`));
  return p;
};

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-wb-nsc-"));
  mkdirSync(path.join(tmp, "in"), { recursive: true });
  mkdirSync(path.join(tmp, "out", "xdev"), { recursive: true });
  mkdirSync(path.join(tmp, "out", "same"), { recursive: true });
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function executeStored(item: PlanItemInput) {
  const plan = await new WorkbenchPlanStore(ctx.handle.db).create([item], {
    origin: "test",
    safeMode: false,
  });
  return new WorkbenchPlanExecutor(ctx.handle.db, testWriteAuthorizer()).execute(plan.id);
}

describe("stored-plan workbench executor — no silent hardlink→copy", () => {
  it("REFUSES (fail-closed) when an approved hardlink would become a byte-doubling copy on a different filesystem", async () => {
    const src = mk("preserved.mkv");
    const target = path.join(tmp, "out", "xdev", "preserved.mkv"); // "xdev" → mocked cross-device
    const res = await executeStored(
      mapping(src, target, {
        strategy: "hardlink",
        preserveSource: true,
        ops: ["mkdir(target dir)", "hardlink(source → target)"],
      })
    );

    expect(res.imported).toBe(0);
    expect(res.results[0]!.status).toBe("skipped");
    expect(res.results[0]!.reason).toMatch(/byte-doubling COPY/i);
    expect(res.results[0]!.reason).toMatch(/re-plan/i);
    // NOTHING was written to the cross-device target — the copy never happened
    expect(existsSync(target)).toBe(false);
    const placed = await ctx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .where("path", "=", target)
      .executeTakeFirst();
    expect(placed).toBeUndefined();
    // the source is untouched (still present for seeding)
    expect(existsSync(src)).toBe(true);
  });

  it("an EXPLICITLY approved copy is NOT refused — the operator chose the doubling knowingly", async () => {
    const src = mk("explicit-copy.mkv");
    const target = path.join(tmp, "out", "xdev", "explicit-copy.mkv");
    const res = await executeStored(
      mapping(src, target, {
        strategy: "copy",
        preserveSource: true,
        ops: ["mkdir(target dir)", "copy(source → target)"],
        storageDeltaBytes: 100,
      })
    );
    // guard only fires for approved HARDLINK → copy; an approved copy passes through and executes
    expect(res.results[0]!.reason ?? "").not.toMatch(/byte-doubling COPY/i);
    expect(res.results[0]!.status).toBe("imported");
    expect(existsSync(target)).toBe(true); // the copy the operator asked for was made
  });

  it("a same-filesystem hardlink executes normally (the guard does not over-refuse)", async () => {
    const src = mk("local.mkv");
    const target = path.join(tmp, "out", "same", "local.mkv"); // no "xdev" → real hardlink plan
    const res = await executeStored(
      mapping(src, target, {
        strategy: "hardlink",
        preserveSource: true,
        ops: ["mkdir(target dir)", "hardlink(source → target)"],
      })
    );
    expect(res.results[0]!.status).toBe("imported");
    expect(existsSync(target)).toBe(true);
    expect(existsSync(src)).toBe(true); // hardlink preserves the source
  });
});

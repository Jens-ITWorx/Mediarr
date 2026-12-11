import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ImportExecutor } from "./executor.js";
import { planImport } from "./plan.js";
import { testWriteAuthorizer } from "./testing.js";

describe("per-step target containment fence", () => {
  let db: TestDbContext;
  let tmp: string;

  beforeEach(async () => {
    db = await createSqliteTestDb();
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-target-fence-"));
  });
  afterEach(async () => {
    await db.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it.each(["hardlink", "copy"] as const)(
    "rechecks after the first step check before a %s target mutation",
    async (strategy) => {
      const source = path.join(tmp, "source.mkv");
      const root = path.join(tmp, "library");
      const parent = path.join(root, "approved");
      const outside = path.join(tmp, "outside");
      mkdirSync(parent, { recursive: true });
      mkdirSync(outside);
      writeFileSync(source, "reviewed-media-bytes");
      const target = path.join(parent, "Movie.mkv");
      const plan = await planImport({
        files: [{ sourcePath: source, targetPath: target, role: "media" }],
        policy: {
          preferHardlink: strategy === "hardlink",
          allowReflink: false,
          allowMove: false,
        },
        preserveSource: true,
      });
      let checks = 0;
      const executor = new ImportExecutor(db.handle.db, {
        authorizeWrite: testWriteAuthorizer(),
        verifyTarget: async () => {
          checks++;
          if (checks === 1) {
            rmSync(parent, { recursive: true });
            symlinkSync(outside, parent, process.platform === "win32" ? "junction" : "dir");
            return true; // models a swap immediately after the just-completed check
          }
          return false;
        },
      });
      await executor.createPlan(plan);
      const report = await executor.execute(plan.id);
      expect(report.status).toBe("needs_review");
      expect(checks).toBeGreaterThanOrEqual(2);
      expect(existsSync(path.join(outside, "Movie.mkv"))).toBe(false);
      expect(existsSync(source)).toBe(true);
    }
  );

  it("rechecks containment after partial cleanup and immediately before opening the copy", async () => {
    const source = path.join(tmp, "source.mkv");
    const root = path.join(tmp, "library");
    const parent = path.join(root, "approved");
    const outside = path.join(tmp, "outside");
    mkdirSync(parent, { recursive: true });
    mkdirSync(outside);
    writeFileSync(source, "reviewed-media-bytes");
    const target = path.join(parent, "Movie.mkv");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      preserveSource: true,
    });
    let checks = 0;
    const executor = new ImportExecutor(db.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      verifyTarget: async () => {
        checks++;
        if (checks === 4) {
          rmSync(parent, { recursive: true });
          symlinkSync(outside, parent, process.platform === "win32" ? "junction" : "dir");
          return false;
        }
        return true;
      },
    });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(checks).toBe(4);
    expect(existsSync(path.join(outside, ".Movie.mkv.mediarr-partial"))).toBe(false);
    expect(existsSync(path.join(outside, "Movie.mkv"))).toBe(false);
    expect(existsSync(source)).toBe(true);
  });
});

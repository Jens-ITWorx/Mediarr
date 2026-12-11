import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ImportExecutor, planImport } from "./index.js";
import { testWriteAuthorizer } from "./testing.js";

describe("exact in-plan target collision fence", () => {
  let db: TestDbContext;
  let tmp: string;

  beforeEach(async () => {
    db = await createSqliteTestDb();
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-in-plan-exact-collision-"));
  });

  afterEach(async () => {
    await db.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("marks equal targets for review before either distinct source can be placed", async () => {
    const firstSource = path.join(tmp, "disc-1-part-1.m4b");
    const secondSource = path.join(tmp, "disc-2-part-1.m4b");
    const firstBytes = Buffer.from("synthetic-disc-one-part-one");
    const secondBytes = Buffer.from("synthetic-disc-two-part-one");
    writeFileSync(firstSource, firstBytes);
    writeFileSync(secondSource, secondBytes);

    const targetPath = path.join(tmp, "library", "An Example Book", "An Example Book.m4b");
    const targetDirectory = path.dirname(targetPath);
    expect(existsSync(targetDirectory)).toBe(false);

    const snapshot = (filePath: string) => {
      const stat = lstatSync(filePath, { bigint: true });
      return {
        bytes: readFileSync(filePath),
        identity: {
          device: stat.dev,
          inode: stat.ino,
          links: stat.nlink,
          mode: stat.mode,
          size: stat.size,
          regularFile: stat.isFile(),
        },
      };
    };
    const firstBefore = snapshot(firstSource);
    const secondBefore = snapshot(secondSource);
    expect(firstBefore.identity.regularFile).toBe(true);
    expect(secondBefore.identity.regularFile).toBe(true);
    expect(firstBefore.identity.inode).not.toBe(secondBefore.identity.inode);

    const plan = await planImport({
      files: [
        { sourcePath: firstSource, targetPath, role: "media" },
        { sourcePath: secondSource, targetPath, role: "media" },
      ],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
    });

    expect(plan.files).toHaveLength(2);
    expect(plan.files.map((file) => file.targetPath)).toEqual([targetPath, targetPath]);
    expect(plan.collisions).toEqual([{ targetPath, existingPath: targetPath, kind: "exact" }]);

    const executor = new ImportExecutor(db.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
    });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);

    expect(report).toEqual({
      status: "needs_review",
      reason: "unresolved target collisions",
      importedFiles: [],
    });
    expect(existsSync(targetPath)).toBe(false);
    expect(existsSync(targetDirectory)).toBe(false);
    expect(snapshot(firstSource)).toEqual(firstBefore);
    expect(snapshot(secondSource)).toEqual(secondBefore);
    expect(await db.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
    expect(
      (
        await db.handle.db
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", plan.id)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("needs_review");
  });
});

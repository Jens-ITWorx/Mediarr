import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { ImportExecutor, planImport, sourceContentSnapshot } from "./index.js";
import { testWriteAuthorizer } from "./testing.js";

describe.each(await testDialects())("journal owner fencing [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let temp: string;
  let source: string;
  let target: string;
  beforeEach(async () => {
    ctx = await create();
    temp = mkdtempSync(path.join(tmpdir(), "mediarr-journal-owner-"));
    source = path.join(temp, "source.flac");
    target = path.join(temp, "library", "target.flac");
    writeFileSync(source, "synthetic journal owner fixture");
  });
  afterEach(async () => {
    await ctx.cleanup();
    rmSync(temp, { recursive: true, force: true });
  });
  const plan = async () => ({
    ...(await planImport({
      files: [
        {
          sourcePath: source,
          targetPath: target,
          role: "media",
          sourceContentSha256: (await sourceContentSnapshot(source)).sha256,
        },
      ],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
      probeCapabilities: false,
    })),
    captureTargetIdentity: true,
  });

  it("refuses all journal writes and filesystem effects when the owner guard denies", async () => {
    const prepared = await plan();
    const executor = new ImportExecutor(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      guardJournalWrite: async () => {
        throw new Error("fixture owner lost");
      },
    });
    await executor.createPlan(prepared);
    await expect(executor.execute(prepared.id)).rejects.toThrow("fixture owner lost");
    expect(existsSync(source)).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(
      await ctx.handle.db.selectFrom("import_plans").select("status").executeTakeFirstOrThrow()
    ).toEqual({ status: "planned" });
    expect(
      (await ctx.handle.db.selectFrom("file_operations").select("attempt").execute()).every(
        (step) => step.attempt === 0
      )
    ).toBe(true);
  });

  it("admits every plan/step write in a transaction and rolls back a failing guard", async () => {
    const prepared = await plan();
    let checks = 0;
    const guardJournalWrite = async (trx: Db, id: string) => {
      checks++;
      expect(trx.isTransaction).toBe(true);
      expect(id).toBe(prepared.id);
      await trx
        .updateTable("import_plans")
        .set({ error: "uncommitted guard marker" })
        .where("id", "=", id)
        .execute();
      throw new Error("fixture owner revoked under lock");
    };
    const executor = new ImportExecutor(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      guardJournalWrite,
    });
    await executor.createPlan(prepared);
    await expect(executor.execute(prepared.id)).rejects.toThrow("fixture owner revoked under lock");
    expect(checks).toBeGreaterThan(0);
    expect(
      await ctx.handle.db
        .selectFrom("import_plans")
        .select(["status", "error"])
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "planned", error: null });
  });

  it("does not let a retired worker record a receipt or late failure after placement", async () => {
    const prepared = await plan();
    let current = true;
    const executor = new ImportExecutor(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      guardJournalWrite: async (trx: Db) => {
        expect(trx.isTransaction).toBe(true);
        if (!current) throw new Error("fixture owner retired");
      },
      beforeMoveRename: async () => {
        current = false;
      },
    });
    await executor.createPlan(prepared);
    await expect(executor.execute(prepared.id)).rejects.toThrow("fixture owner retired");
    expect(existsSync(target)).toBe(true);
    expect(existsSync(source)).toBe(false);
    const placement = await ctx.handle.db
      .selectFrom("file_operations")
      .selectAll()
      .where("kind", "=", "place")
      .executeTakeFirstOrThrow();
    expect(placement.state).toBe("in_progress");
    expect(JSON.parse(placement.expected).targetReceipt).toBeUndefined();
    expect(
      await ctx.handle.db
        .selectFrom("import_plans")
        .select(["status", "error"])
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "executing", error: null });
  });

  it("preserves successful execution while guarding each journal transition", async () => {
    const prepared = await plan();
    let checks = 0;
    const executor = new ImportExecutor(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      guardJournalWrite: async (trx: Db, id: string) => {
        expect(trx.isTransaction).toBe(true);
        expect(id).toBe(prepared.id);
        checks++;
      },
    });
    await executor.createPlan(prepared);
    expect((await executor.execute(prepared.id)).status).toBe("completed");
    const count = await ctx.handle.db
      .selectFrom("file_operations")
      .select(({ fn }) => fn.countAll<string>().as("count"))
      .executeTakeFirstOrThrow();
    expect(checks).toBeGreaterThanOrEqual(Number(count.count) * 2 + 2);
  });

  it("releases reserved capacity when ownership denies the first executing transition", async () => {
    const prepared = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      preserveSource: true,
      probeCapabilities: false,
    });
    expect(prepared.requiredBytes).toBeGreaterThan(0);
    const executor = new ImportExecutor(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      freeBytesFn: async () => 1_000_000,
      guardJournalWrite: async () => {
        throw new Error("fixture owner retired before execution");
      },
    });
    await executor.createPlan(prepared);
    await expect(executor.execute(prepared.id)).rejects.toThrow(
      "fixture owner retired before execution"
    );
    expect(
      await ctx.handle.db
        .selectFrom("space_reservations")
        .select("id")
        .where("released_at", "is", null)
        .execute()
    ).toEqual([]);
    expect(existsSync(target)).toBe(false);
  });
});

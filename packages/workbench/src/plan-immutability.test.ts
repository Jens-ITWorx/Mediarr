import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  unlinkSync,
  symlinkSync,
  renameSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import {
  WorkbenchPlanStore,
  WorkbenchPlanExecutor,
  containPath,
  WorkbenchPathError,
  discover,
  hashPlanItems,
  type PlanItemInput,
  type RegisteredRoot,
} from "./index.js";

/**
 * Adversarial coverage for the reviewed-plan contract (M30 §11/§12/§19/§23). The property under test
 * is always the same: the effects that execute are EXACTLY the effects that were reviewed, or nothing
 * executes at all.
 */

let ctx: TestDbContext;
let tmp: string;
let roots: RegisteredRoot[];

const src = () => path.join(tmp, "src");
const lib = () => path.join(tmp, "lib");

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-wbplan-"));
  mkdirSync(src(), { recursive: true });
  mkdirSync(lib(), { recursive: true });
  roots = [
    { id: "downloads", kind: "downloads", path: src(), writable: false },
    { id: "movies", kind: "library", domain: "movie", path: lib(), writable: true },
  ];
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function makeFile(name: string, content = "media-bytes"): string {
  const p = path.join(src(), name);
  writeFileSync(p, content);
  return p;
}

function mapping(
  sourcePath: string,
  targetName: string,
  over: Partial<PlanItemInput> = {}
): PlanItemInput {
  return {
    filePath: sourcePath,
    domain: "movie",
    targetPath: path.join(lib(), targetName),
    strategy: "hardlink",
    sizeBytes: 11,
    preserveSource: true,
    targetRoot: lib(),
    ownershipExpectation: "torrent-owned",
    representationTarget: "movie:hd",
    ops: ["mkdir(target dir)", "hardlink(source → target)"],
    warnings: [],
    storageDeltaBytes: 0,
    ...over,
  };
}

const store = () => new WorkbenchPlanStore(ctx.handle.db);
const executor = () => new WorkbenchPlanExecutor(ctx.handle.db, testWriteAuthorizer());

async function expectNoJournalEffects(): Promise<void> {
  const importPlans = await ctx.handle.db
    .selectFrom("import_plans")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .executeTakeFirstOrThrow();
  const operations = await ctx.handle.db
    .selectFrom("file_operations")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .executeTakeFirstOrThrow();
  expect(Number(importPlans.count)).toBe(0);
  expect(Number(operations.count)).toBe(0);
}

describe("reviewed plans are durable and immutable", () => {
  it("persists the reviewed evidence, not just a client-supplied hash", async () => {
    const file = makeFile("Dune.2021.mkv");
    const plan = await store().create([mapping(file, "Dune (2021).mkv")], {
      origin: "manual",
      safeMode: false,
    });

    const loaded = await store().load(plan.id);
    expect(loaded).not.toBeNull();
    const item = loaded!.items[0]!;
    // the identity the operator's review was judged against is on the record
    expect(item.sourceDeviceId).not.toBe("");
    expect(item.sourceInode).not.toBe("");
    expect(item.sourceType).toBe("file");
    expect(item.sourceSizeBytes).toBe(11);
    expect(item.sourceContentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(item.strategy).toBe("hardlink");
    expect(item.representationTarget).toBe("movie:hd");
    expect(loaded!.operationCount).toBe(2);
    expect(loaded!.planHash).toBe(plan.planHash);
  });

  it("executes exactly the reviewed operations and records the outcome", async () => {
    const file = makeFile("Dune.2021.mkv");
    const plan = await store().create([mapping(file, "Dune (2021).mkv")], {
      origin: "manual",
      safeMode: false,
    });

    const result = await executor().execute(plan.id);
    expect(result.stale).toBe(false);
    expect(result.planOnly).toBe(false);
    expect(result.imported).toBe(1);

    const after = await store().load(plan.id);
    expect(after!.status).toBe("executed");
    expect(after!.items[0]!.status).toBe("imported");
  });

  it("refuses a reviewed parent replaced by an outside symlink before execution", async () => {
    const file = makeFile("TargetSwap.mkv");
    const parent = path.join(lib(), "approved");
    const outside = path.join(tmp, "outside");
    mkdirSync(parent);
    mkdirSync(outside);
    const target = path.join(parent, "TargetSwap.mkv");
    const plan = await store().create([mapping(file, path.relative(lib(), target))], {
      origin: "manual",
      safeMode: false,
    });
    rmSync(parent, { recursive: true });
    symlinkSync(outside, parent, process.platform === "win32" ? "junction" : "dir");

    const result = await executor().execute(plan.id);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("PLAN_STALE");
    expect(existsSync(path.join(outside, "TargetSwap.mkv"))).toBe(false);
    await expectNoJournalEffects();
  });

  it("rechecks target containment at the journal effect boundary", async () => {
    const file = makeFile("LateTargetSwap.mkv");
    const parent = path.join(lib(), "late-approved");
    const outside = path.join(tmp, "late-outside");
    mkdirSync(parent);
    mkdirSync(outside);
    const plan = await store().create(
      [mapping(file, path.join("late-approved", "LateTargetSwap.mkv"))],
      { origin: "manual", safeMode: false }
    );
    const authorize = testWriteAuthorizer();
    let swapped = false;
    const raced = new WorkbenchPlanExecutor(ctx.handle.db, async () => {
      const journaled = await ctx.handle.db
        .selectFrom("file_operations")
        .select("id")
        .executeTakeFirst();
      if (journaled && !swapped) {
        swapped = true;
        rmSync(parent, { recursive: true });
        symlinkSync(outside, parent, process.platform === "win32" ? "junction" : "dir");
      }
      return authorize();
    });

    const result = await raced.execute(plan.id);
    expect(swapped).toBe(true);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("PLAN_STALE");
    expect(existsSync(path.join(outside, "LateTargetSwap.mkv"))).toBe(false);
    const operations = await ctx.handle.db.selectFrom("file_operations").select("state").execute();
    expect(operations.some((operation) => operation.state === "needs_review")).toBe(true);
  });

  it("refuses a target swapped during probe authorization before probing or journaling", async () => {
    const file = makeFile("ProbeTargetSwap.mkv");
    const parent = path.join(lib(), "probe-approved");
    const outside = path.join(tmp, "probe-outside");
    mkdirSync(parent);
    mkdirSync(outside);
    const plan = await store().create(
      [mapping(file, path.join("probe-approved", "ProbeTargetSwap.mkv"))],
      { origin: "manual", safeMode: false }
    );
    const authorize = testWriteAuthorizer();
    let swapped = false;
    const raced = new WorkbenchPlanExecutor(ctx.handle.db, async () => {
      expect(await ctx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
      swapped = true;
      rmSync(parent, { recursive: true });
      symlinkSync(outside, parent, process.platform === "win32" ? "junction" : "dir");
      return authorize();
    });
    // A final empty directory alone would miss a probe that wrote and removed an outside file.
    const writes = vi.spyOn(fsp, "writeFile");
    try {
      const result = await raced.execute(plan.id);
      expect(swapped).toBe(true);
      expect(result.stale).toBe(true);
      expect(result.conflicts.map((conflict) => conflict.code)).toContain("PLAN_STALE");
      expect(result.imported).toBe(0);
      expect(
        writes.mock.calls.filter(([target]) =>
          path.basename(String(target)).startsWith(".mediarr-probe-")
        )
      ).toHaveLength(0);
      expect(readdirSync(outside)).toEqual([]);
      await expectNoJournalEffects();
    } finally {
      writes.mockRestore();
    }
  });

  it("refuses when the registered root object itself is replaced", async () => {
    const file = makeFile("RootSwap.mkv");
    const plan = await store().create([mapping(file, "RootSwap.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    const oldRoot = path.join(tmp, "old-lib");
    await import("node:fs/promises").then(({ rename }) => rename(lib(), oldRoot));
    mkdirSync(lib());

    const result = await executor().execute(plan.id);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("PLAN_STALE");
    expect(existsSync(path.join(lib(), "RootSwap.mkv"))).toBe(false);
    expect(existsSync(path.join(oldRoot, "RootSwap.mkv"))).toBe(false);
    await expectNoJournalEffects();
  });

  it("refuses when the source was REPLACED after review (same path, new inode)", async () => {
    const file = makeFile("Show.S01E01.mkv");
    const plan = await store().create([mapping(file, "Show S01E01.mkv")], {
      origin: "manual",
      safeMode: false,
    });

    // Retain the old inode so allocator reuse cannot defeat the replacement fixture.
    const originalIdentity = statSync(file);
    renameSync(file, `${file}.before-replacement`);
    writeFileSync(file, "media-bytes");
    expect(statSync(file).ino).not.toBe(originalIdentity.ino);

    const result = await executor().execute(plan.id);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((c) => c.code)).toContain("SOURCE_CHANGED");
    expect(result.imported).toBe(0);
    expect((await store().load(plan.id))!.status).toBe("stale");
  });

  it("refuses when the source content changed size after review", async () => {
    const file = makeFile("Movie.mkv");
    const plan = await store().create([mapping(file, "Movie.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    writeFileSync(file, "media-bytes-but-longer-now");

    const result = await executor().execute(plan.id);
    expect(result.conflicts.map((c) => c.code)).toContain("SOURCE_CHANGED");
    expect(result.imported).toBe(0);
  });

  it("refuses a same-inode, same-size rewrite before execution with zero journal or filesystem effect", async () => {
    const file = makeFile("SameObject.mkv");
    const plan = await store().create([mapping(file, path.join("same-object", "SameObject.mkv"))], {
      origin: "manual",
      safeMode: false,
    });
    const before = statSync(file);

    // This was the vulnerable case: dev/inode/type/size remain identical while every byte changes.
    writeFileSync(file, "MEDIA-BYTES");
    const after = statSync(file);
    expect(String(after.ino)).toBe(String(before.ino));
    expect(after.size).toBe(before.size);

    const result = await executor().execute(plan.id);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("SOURCE_CHANGED");
    expect(result.imported).toBe(0);
    expect(existsSync(path.join(lib(), "same-object"))).toBe(false);
    await expectNoJournalEffects();
  });

  it("rechecks same-inode, same-size content immediately before a domain callback", async () => {
    const file = makeFile("DomainRace.mkv");
    const plan = await store().create([mapping(file, "DomainRace.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    const before = statSync(file);
    let canonicalEffects = 0;

    // ownershipOf runs after the whole-plan source preflight. Mutate there to deterministically
    // exercise the second fence at the domain effect boundary.
    const result = await executor().execute(plan.id, {
      ownershipOf: async () => {
        writeFileSync(file, "MEDIA-BYTES");
        return "torrent-owned";
      },
      executeDomainItem: async () => {
        canonicalEffects += 1;
        return { status: "imported", reason: null };
      },
    });

    const after = statSync(file);
    expect(String(after.ino)).toBe(String(before.ino));
    expect(after.size).toBe(before.size);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("SOURCE_CHANGED");
    expect(canonicalEffects).toBe(0);
    expect(existsSync(path.join(lib(), "DomainRace.mkv"))).toBe(false);
    await expectNoJournalEffects();
  });

  it("stales the batch when target containment changes inside a domain callback", async () => {
    const file = makeFile("DomainTargetRace.mkv");
    const parent = path.join(lib(), "domain-approved");
    const outside = path.join(tmp, "domain-outside");
    mkdirSync(parent);
    mkdirSync(outside);
    const plan = await store().create(
      [mapping(file, path.join("domain-approved", "DomainTargetRace.mkv"))],
      { origin: "manual", safeMode: false }
    );

    const result = await executor().execute(plan.id, {
      executeDomainItem: async () => {
        rmSync(parent, { recursive: true });
        symlinkSync(outside, parent, process.platform === "win32" ? "junction" : "dir");
        return { status: "failed", reason: "journal target fence" };
      },
    });

    expect(result.stale).toBe(true);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("PLAN_STALE");
    expect((await store().load(plan.id))!.status).toBe("stale");
    expect(existsSync(path.join(outside, "DomainTargetRace.mkv"))).toBe(false);
  });

  it("rechecks same-inode, same-size content immediately before journal materialization", async () => {
    const file = makeFile("JournalRace.mkv");
    const plan = await store().create(
      [mapping(file, path.join("journal-race", "JournalRace.mkv"))],
      {
        origin: "manual",
        safeMode: false,
      }
    );
    const before = statSync(file);

    const result = await executor().execute(plan.id, {
      ownershipOf: async () => {
        writeFileSync(file, "MEDIA-BYTES");
        return "torrent-owned";
      },
    });

    const after = statSync(file);
    expect(String(after.ino)).toBe(String(before.ino));
    expect(after.size).toBe(before.size);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("SOURCE_CHANGED");
    expect(existsSync(path.join(lib(), "journal-race"))).toBe(false);
    await expectNoJournalEffects();
  });

  it("classifies a post-journal same-inode rewrite as stale and stops the remaining batch", async () => {
    const first = makeFile("LateFirst.mkv");
    const second = makeFile("LateSecond.mkv");
    const plan = await store().create(
      [
        mapping(first, path.join("late-first", "LateFirst.mkv")),
        mapping(second, path.join("late-second", "LateSecond.mkv")),
      ],
      { origin: "manual", safeMode: false }
    );
    const before = statSync(first);
    const authorize = testWriteAuthorizer();
    let rewritten = false;
    const lateRaceExecutor = new WorkbenchPlanExecutor(ctx.handle.db, async () => {
      // S14: planning may also ask for (probe) authority; the race is the first authorization
      // asked once the journal is durable.
      const journaled = await ctx.handle.db
        .selectFrom("file_operations")
        .select("id")
        .executeTakeFirst();
      if (journaled && !rewritten) {
        rewritten = true;
        writeFileSync(first, "MEDIA-BYTES");
      }
      return authorize();
    });

    // ImportExecutor asks for authorization after its journal is durable but before its own full
    // source preflight. This deterministically exercises the last cross-layer race window.
    const result = await lateRaceExecutor.execute(plan.id);

    const after = statSync(first);
    expect(String(after.ino)).toBe(String(before.ino));
    expect(after.size).toBe(before.size);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("SOURCE_CHANGED");
    expect(result.imported).toBe(0);
    expect(result.results.every((item) => item.status === "skipped")).toBe(true);
    expect((await store().load(plan.id))!.status).toBe("stale");
    expect(existsSync(path.join(lib(), "late-first"))).toBe(false);
    expect(existsSync(path.join(lib(), "late-second"))).toBe(false);
    const operations = await ctx.handle.db
      .selectFrom("file_operations")
      .select(["state"])
      .execute();
    expect(operations.length).toBeGreaterThan(0);
    expect(operations.every((operation) => operation.state === "pending")).toBe(true);
  });

  it("does not misclassify a domain post-move failure as source drift", async () => {
    const file = makeFile("MovedThenMetadataFailed.mkv");
    const plan = await store().create(
      [
        mapping(file, "MovedThenMetadataFailed.mkv", {
          strategy: "move",
          preserveSource: false,
        }),
      ],
      { origin: "manual", safeMode: false }
    );

    const result = await executor().execute(plan.id, {
      executeDomainItem: async () => {
        // Model a valid source-consuming domain journal followed by metadata/postprocess failure.
        unlinkSync(file);
        return { status: "failed", reason: "metadata reconciliation failed" };
      },
    });

    expect(result.stale).toBe(false);
    expect(result.failed).toBe(1);
    expect(result.conflicts).toEqual([]);
    expect(result.results[0]!.reason).toMatch(/metadata reconciliation failed/);
    expect(existsSync(file)).toBe(false);
  });

  it("does not misclassify a post-journal bookkeeping failure after MOVE as source drift", async () => {
    const file = makeFile("MovedThenRecordFailed.mkv");
    const target = path.join(lib(), "MovedThenRecordFailed.mkv");
    const plan = await store().create(
      [mapping(file, "MovedThenRecordFailed.mkv", { strategy: "move", preserveSource: false })],
      { origin: "manual", safeMode: false }
    );
    await sql`
      create trigger fail_workbench_imported_result
      before update of status on workbench_plan_items
      when new.status = 'imported'
      begin
        select raise(abort, 'simulated bookkeeping failure');
      end
    `.execute(ctx.handle.db);

    const result = await executor().execute(plan.id);

    expect(result.stale).toBe(false);
    expect(result.failed).toBe(1);
    expect(result.conflicts).toEqual([]);
    expect(result.results[0]!.reason).toMatch(/simulated bookkeeping failure/);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(target)).toBe(true);
  });

  it("fails closed for a legacy reviewed item without a source-content digest", async () => {
    const file = makeFile("Legacy.mkv");
    const plan = await store().create([mapping(file, "Legacy.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    await ctx.handle.db
      .updateTable("workbench_plan_items")
      .set({ source_content_sha256: null })
      .where("plan_id", "=", plan.id)
      .execute();

    const result = await executor().execute(plan.id);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((conflict) => conflict.code)).toContain("PLAN_STALE");
    expect(result.imported).toBe(0);
    expect(existsSync(path.join(lib(), "Legacy.mkv"))).toBe(false);
  });

  it("refuses when the source vanished after review", async () => {
    const file = makeFile("Gone.mkv");
    const plan = await store().create([mapping(file, "Gone.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    unlinkSync(file);

    const result = await executor().execute(plan.id);
    expect(result.conflicts.map((c) => c.code)).toContain("SOURCE_MISSING");
    expect(result.imported).toBe(0);
  });

  it("refuses when a file APPEARED at the reviewed target (TARGET_EXISTS, never a silent overwrite)", async () => {
    const file = makeFile("New.mkv");
    const plan = await store().create([mapping(file, "New.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    writeFileSync(path.join(lib(), "New.mkv"), "somebody-else-got-here-first");

    const result = await executor().execute(plan.id);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((c) => c.code)).toContain("TARGET_EXISTS");
    expect(result.imported).toBe(0);
  });

  it("refuses when ownership changed since review", async () => {
    const file = makeFile("Owned.mkv");
    const plan = await store().create([mapping(file, "Owned.mkv")], {
      origin: "manual",
      safeMode: false,
    });

    const result = await executor().execute(plan.id, {
      ownershipOf: async () => "cross-seeded-by-two-torrents",
    });
    expect(result.conflicts.map((c) => c.code)).toContain("OWNERSHIP_CONFLICT");
    expect(result.imported).toBe(0);
  });

  it("refuses when the representation target changed since review (no cross-wiring into another slot)", async () => {
    const file = makeFile("Rep.mkv");
    const plan = await store().create([mapping(file, "Rep.mkv")], {
      origin: "manual",
      safeMode: false,
    });

    const result = await executor().execute(plan.id, {
      representationOf: async () => "movie:uhd",
    });
    expect(result.conflicts.map((c) => c.code)).toContain("REPRESENTATION_CONFLICT");
    expect(result.imported).toBe(0);
  });

  it("keeps a stale plan stale — a second execute does not slip through", async () => {
    const file = makeFile("Twice.mkv");
    const plan = await store().create([mapping(file, "Twice.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    writeFileSync(path.join(lib(), "Twice.mkv"), "occupied");

    expect((await executor().execute(plan.id)).stale).toBe(true);
    const second = await executor().execute(plan.id);
    expect(second.stale).toBe(true);
    expect(second.imported).toBe(0);
  });

  it("an executed plan is not re-executable", async () => {
    const file = makeFile("Once.mkv");
    const plan = await store().create([mapping(file, "Once.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    expect((await executor().execute(plan.id)).imported).toBe(1);

    const replay = await executor().execute(plan.id);
    expect(replay.planOnly).toBe(true);
    expect(replay.imported).toBe(0);
  });
});

describe("safe mode / shadow observe", () => {
  it("plans and previews but never executes an effect", async () => {
    const file = makeFile("Shadow.mkv");
    const plan = await store().create([mapping(file, "Shadow.mkv")], {
      origin: "manual",
      safeMode: true,
    });

    const result = await executor().execute(plan.id, { safeMode: true });
    expect(result.planOnly).toBe(true);
    expect(result.imported).toBe(0);
    expect(result.results[0]!.reason).toMatch(/PLAN ONLY/);
    // and nothing landed on disk
    expect(existsSync(path.join(lib(), "Shadow.mkv"))).toBe(false);
  });
});

describe("bulk batches isolate failure", () => {
  it.each(["move", "copy"] as const)(
    "resumes unfinished items after an already completed %s without replaying it",
    async (strategy) => {
      const a = makeFile("ResumeA.mkv"),
        b = makeFile("ResumeB.mkv");
      const plan = await store().create(
        [
          mapping(a, "ResumeA.mkv", { strategy, preserveSource: strategy !== "move" }),
          mapping(b, "ResumeB.mkv"),
        ],
        { origin: "manual", safeMode: false }
      );
      const completed = plan.items[0]!;
      writeFileSync(completed.targetPath, "media-bytes");
      if (strategy === "move") unlinkSync(a);
      await store().recordItemResult(completed.id, "imported", null, null);
      await store().markExecuting(plan.id, "interrupted-job");
      const ownershipOf = vi.fn(async (source: string) => {
        expect(source).toBe(b);
        return "torrent-owned";
      });
      const identityRevisionOf = vi.fn(async (item: { id: string }) => {
        expect(item.id).not.toBe(completed.id);
        return undefined;
      });
      const executeDomainItem = vi.fn(async (item: { id: string }) => {
        expect(item.id).not.toBe(completed.id);
        return null;
      });
      const preview = await executor().execute(plan.id, { safeMode: true });
      expect(preview).toMatchObject({ imported: 0, priorCompleted: 1, planOnly: true });
      expect(preview.results.map((item) => item.status)).toEqual(["imported", "skipped"]);
      expect(preview.results[0]?.previouslyCompleted).toBe(true);
      const result = await executor().execute(plan.id, {
        ownershipOf,
        identityRevisionOf,
        executeDomainItem,
      });
      expect(result.stale).toBe(false);
      expect(result.imported).toBe(1);
      expect(result.priorCompleted).toBe(1);
      expect(result.results[0]).toMatchObject({ status: "imported", previouslyCompleted: true });
      expect(executeDomainItem).toHaveBeenCalledTimes(1);
      expect(ownershipOf).toHaveBeenCalledTimes(1);
      expect(existsSync(a)).toBe(strategy !== "move");
      expect(existsSync(path.join(lib(), "ResumeB.mkv"))).toBe(true);
      const operations = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
      expect(operations).toHaveLength(1);
      expect((await store().load(plan.id))?.status).toBe("executed");
    }
  );
  it.each(["completed output changed", "unfinished ownership changed"])(
    "refuses resume when %s",
    async (change) => {
      const a = makeFile("Retained.mkv"),
        b = makeFile("Unfinished.mkv");
      const plan = await store().create(
        [
          mapping(a, "Retained.mkv", { strategy: "move", preserveSource: false }),
          mapping(b, "Unfinished.mkv"),
        ],
        { origin: "manual", safeMode: false }
      );
      writeFileSync(
        plan.items[0]!.targetPath,
        change === "completed output changed" ? "other-bytes" : "media-bytes"
      );
      unlinkSync(a);
      await store().recordItemResult(plan.items[0]!.id, "imported", null, null);
      await store().markExecuting(plan.id, "interrupted-job");
      const result = await executor().execute(plan.id, { ownershipOf: async () => "new-owner" });
      expect(result.stale).toBe(true);
      expect(result).toMatchObject({ imported: 0, priorCompleted: 1, planOnly: true });
      expect(result.results[0]).toMatchObject({
        itemId: plan.items[0]!.id,
        targetPath: plan.items[0]!.targetPath,
        status: "imported",
        previouslyCompleted: true,
      });
      expect(result.results[1]?.status).toBe("skipped");
      expect(
        result.conflicts.some(
          (conflict) =>
            conflict.code ===
            (change === "completed output changed" ? "PLAN_STALE" : "OWNERSHIP_CONFLICT")
        )
      ).toBe(true);
      expect(existsSync(path.join(lib(), "Unfinished.mkv"))).toBe(false);
      expect(existsSync(b)).toBe(true);
      await expectNoJournalEffects();
    }
  );

  it("one conflicting item makes the whole reviewed plan stale rather than half-executing", async () => {
    const a = makeFile("A.mkv");
    const b = makeFile("B.mkv");
    const plan = await store().create([mapping(a, "A.mkv"), mapping(b, "B.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    // only B is compromised
    writeFileSync(path.join(lib(), "B.mkv"), "occupied");

    const result = await executor().execute(plan.id);
    expect(result.stale).toBe(true);
    expect(result.conflicts.map((c) => c.code)).toContain("TARGET_EXISTS");
    // A was NOT imported — an approved batch is reviewed as a whole
    expect(result.imported).toBe(0);
    expect(existsSync(path.join(lib(), "A.mkv"))).toBe(false);
  });

  it("imports every clean item in a multi-item batch", async () => {
    const a = makeFile("C1.mkv");
    const b = makeFile("C2.mkv");
    const plan = await store().create([mapping(a, "C1.mkv"), mapping(b, "C2.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    const result = await executor().execute(plan.id);
    expect(result.imported).toBe(2);
    expect(result.failed).toBe(0);
  });
});

describe("multi-episode mapping", () => {
  it("records every episode a single file satisfies, in one representation", async () => {
    const file = makeFile("Show.S01E01E02.mkv");
    const plan = await store().create(
      [
        mapping(file, "Show S01E01-E02.mkv", {
          domain: "episode",
          episodeTargets: ["ep-identity-1", "ep-identity-2"],
          representationTarget: "series:hd",
        }),
      ],
      { origin: "manual", safeMode: false }
    );
    const loaded = await store().load(plan.id);
    expect(loaded!.items[0]!.episodeTargets).toEqual(["ep-identity-1", "ep-identity-2"]);
    expect(loaded!.items[0]!.representationTarget).toBe("series:hd");
  });

  it("the plan hash covers the representation, so a slot change is a different plan", async () => {
    const base = {
      sourcePath: "/x/a.mkv",
      sourceDeviceId: "1",
      sourceInode: "2",
      sourceType: "file",
      sourceSizeBytes: 10,
      sourceContentSha256: "a".repeat(64),
      targetPath: "/lib/a.mkv",
      targetDeviceId: "1",
      targetRoot: "/lib",
      domain: "episode",
      strategy: "hardlink" as const,
      preserveSource: true,
      ownershipExpectation: "torrent-owned",
      identityRevision: "identity-v1",
      episodeTargets: ["episode-1"],
      storageDeltaBytes: 0,
    };
    const hd = hashPlanItems([{ ...base, representationTarget: "series:hd" }]);
    const uhd = hashPlanItems([{ ...base, representationTarget: "series:uhd" }]);
    expect(hd).not.toBe(uhd);
  });

  it("the plan hash covers the reviewed full-content digest", () => {
    const base = {
      sourcePath: "/x/a.mkv",
      sourceDeviceId: "1",
      sourceInode: "2",
      sourceType: "file",
      sourceSizeBytes: 10,
      targetPath: "/lib/a.mkv",
      targetDeviceId: "1",
      targetRoot: "/lib",
      domain: "episode",
      strategy: "hardlink" as const,
      preserveSource: true,
      ownershipExpectation: "torrent-owned",
      identityRevision: "identity-v1",
      representationTarget: "series:hd",
      episodeTargets: ["episode-1"],
      storageDeltaBytes: 0,
    };
    const first = hashPlanItems([{ ...base, sourceContentSha256: "a".repeat(64) }]);
    const second = hashPlanItems([{ ...base, sourceContentSha256: "b".repeat(64) }]);
    expect(first).not.toBe(second);
  });

  it("the plan hash covers canonical domain, identity and episode effects", () => {
    const base = {
      sourcePath: "/x/a.mkv",
      sourceDeviceId: "1",
      sourceInode: "2",
      sourceType: "file",
      sourceSizeBytes: 10,
      sourceContentSha256: "a".repeat(64),
      targetPath: "/lib/a.mkv",
      targetDeviceId: "1",
      targetRoot: "/lib",
      domain: "episode",
      strategy: "hardlink" as const,
      preserveSource: true,
      ownershipExpectation: "torrent-owned",
      identityRevision: "identity-v1",
      representationTarget: "series:hd",
      episodeTargets: ["episode-1"],
      storageDeltaBytes: 0,
    };
    const original = hashPlanItems([base]);
    expect(hashPlanItems([{ ...base, domain: "movie" }])).not.toBe(original);
    expect(hashPlanItems([{ ...base, identityRevision: "identity-v2" }])).not.toBe(original);
    expect(hashPlanItems([{ ...base, episodeTargets: ["episode-2"] }])).not.toBe(original);
  });
});

describe("registered-root containment (no host filesystem browsing)", () => {
  it("rejects a path outside every registered root", async () => {
    await expect(
      containPath(path.join(tmpdir(), "elsewhere", "x.mkv"), roots)
    ).rejects.toMatchObject({
      code: "ROOT_NOT_REGISTERED",
    });
  });

  it("rejects traversal out of a registered root", async () => {
    await expect(
      containPath(path.join(src(), "..", "..", "etc", "passwd"), roots)
    ).rejects.toBeInstanceOf(WorkbenchPathError);
  });

  it("rejects a symlink inside a root that escapes it", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-outside-"));
    writeFileSync(path.join(outside, "secret.mkv"), "not-yours");
    const link = path.join(src(), "escape.mkv");
    try {
      symlinkSync(path.join(outside, "secret.mkv"), link);
    } catch {
      return; // symlink creation needs privilege on some Windows hosts
    }
    await expect(containPath(link, roots)).rejects.toMatchObject({ code: "SYMLINK_ESCAPE" });
    rmSync(outside, { recursive: true, force: true });
  });

  it("accepts a legitimate path inside a root and reports it relative", async () => {
    const file = makeFile("Inside.mkv");
    const contained = await containPath(file, roots);
    expect(contained.root.id).toBe("downloads");
    expect(contained.relativePath).toBe("Inside.mkv");
  });

  it("refuses to plan into a read-only root", async () => {
    // the downloads root is registered non-writable; containWritablePath is what target paths use
    const { containWritablePath } = await import("./roots.js");
    await expect(containWritablePath(path.join(src(), "x.mkv"), roots)).rejects.toMatchObject({
      code: "ROOT_UNAVAILABLE",
    });
  });
});

describe("discovery is bounded, symlink-safe and cancellable", () => {
  it("never follows a symlink, reporting it as evidence instead", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-outside2-"));
    writeFileSync(path.join(outside, "secret.mkv"), "not-yours");
    try {
      symlinkSync(outside, path.join(src(), "linkdir"));
    } catch {
      return;
    }
    makeFile("Real.mkv");
    const page = await discover(src(), null, { roots });
    expect(page.files.map((f) => f.relativePath)).toContain("Real.mkv");
    expect(page.files.some((f) => f.path.includes("secret"))).toBe(false);
    expect(page.skipped.some((s) => s.reason === "symlink")).toBe(true);
    rmSync(outside, { recursive: true, force: true });
  });

  it("refuses to discover outside a registered root", async () => {
    await expect(discover(tmpdir(), null, { roots })).rejects.toBeInstanceOf(WorkbenchPathError);
  });

  it("paginates deterministically without repeating or dropping files", async () => {
    for (let i = 0; i < 12; i++) makeFile(`F${String(i).padStart(2, "0")}.mkv`);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 20; guard++) {
      const page: Awaited<ReturnType<typeof discover>> = await discover(src(), cursor, {
        roots,
        limit: 5,
      });
      seen.push(...page.files.map((f) => f.relativePath));
      cursor = page.cursor;
      if (!cursor) break;
    }
    expect(seen.length).toBe(12);
    expect(new Set(seen).size).toBe(12);
  });

  it("rejects a forged cursor pointing outside the scanned root", async () => {
    const forged = Buffer.from(
      JSON.stringify({ stack: [{ dir: tmpdir(), depth: 0 }], offset: 0 }),
      "utf8"
    ).toString("base64url");
    await expect(discover(src(), forged, { roots })).rejects.toBeInstanceOf(WorkbenchPathError);
  });

  it("S9: refuses an unsigned, re-signed or tampered cursor and one minted for another start", async () => {
    mkdirSync(path.join(src(), "sub"), { recursive: true });
    for (let i = 0; i < 6; i++) makeFile(`C${i}.mkv`);
    for (let i = 0; i < 3; i++) writeFileSync(path.join(src(), "sub", `S${i}.mkv`), "x");
    const first = await discover(src(), null, { roots, limit: 2 });
    expect(first.cursor).not.toBeNull();
    const [body, mac] = first.cursor!.split(".");
    expect(mac).toBeTruthy();
    const decoded = JSON.parse(Buffer.from(body!, "base64url").toString("utf8")) as {
      stack: { dir: string; depth: number }[];
      offset: number;
    };
    const reencode = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-cursor-outside-"));
    try {
      const forgedFrames = [
        // a frame outside the root, keeping the genuine signature
        `${reencode({ ...decoded, stack: [{ dir: outside, depth: 0 }] })}.${mac}`,
        // an out-of-range depth
        `${reencode({ ...decoded, stack: [{ dir: src(), depth: 9_999 }] })}.${mac}`,
        // an unsigned body
        reencode(decoded),
        // a garbage signature
        `${body}.${Buffer.from("not-a-mac").toString("base64url")}`,
      ];
      for (const forged of forgedFrames) {
        await expect(discover(src(), forged, { roots })).rejects.toMatchObject({
          code: "PATH_TRAVERSAL",
        });
      }
      // a genuine cursor is bound to the start it was minted for
      await expect(
        discover(path.join(src(), "sub"), first.cursor, { roots })
      ).rejects.toMatchObject({ code: "PATH_TRAVERSAL" });
      // and still resumes where it left off for its own start
      const second = await discover(src(), first.cursor, { roots, limit: 2 });
      expect(second.files.map((f) => f.relativePath)).not.toEqual(
        first.files.map((f) => f.relativePath)
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("S9: a cursor signed with a supplied key resumes under that key only (restart-safe)", async () => {
    for (let i = 0; i < 5; i++) makeFile(`K${i}.mkv`);
    const keyA = Buffer.alloc(32, 7);
    const first = await discover(src(), null, { roots, limit: 2, cursorKey: keyA });
    // a "restarted" caller holding the same persisted key resumes the walk
    const resumed = await discover(src(), first.cursor, {
      roots,
      limit: 2,
      cursorKey: async () => Buffer.from(keyA),
    });
    expect(resumed.files.map((f) => f.relativePath)).toEqual(["K2.mkv", "K3.mkv"]);
    await expect(
      discover(src(), first.cursor, { roots, cursorKey: Buffer.alloc(32, 8) })
    ).rejects.toMatchObject({ code: "PATH_TRAVERSAL", detail: "CURSOR_INVALID" });
    await expect(discover(src(), first.cursor, { roots })).rejects.toMatchObject({
      detail: "CURSOR_INVALID",
    });
  });

  it("S9: reports a directory deleted between pages as missing", async () => {
    const sub = path.join(src(), "0-gone"); // sorts first: queued on the stack by page one
    mkdirSync(sub, { recursive: true });
    writeFileSync(path.join(sub, "inner.mkv"), "x");
    for (let i = 0; i < 3; i++) makeFile(`M${i}.mkv`);
    const first = await discover(src(), null, { roots, limit: 1 });
    expect(first.cursor).not.toBeNull();
    rmSync(sub, { recursive: true, force: true });
    const skipped: { path: string; reason: string }[] = [];
    let cursor = first.cursor;
    for (let guard = 0; guard < 20 && cursor; guard++) {
      const page = await discover(src(), cursor, { roots, limit: 1 });
      skipped.push(...page.skipped);
      cursor = page.cursor;
    }
    expect(
      skipped.some((entry) => path.basename(entry.path) === "0-gone" && entry.reason === "missing")
    ).toBe(true);
  });

  it("S9: never follows a directory swapped for a symlink between pages", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-cursor-swap-"));
    writeFileSync(path.join(outside, "secret.mkv"), "not-yours");
    const sub = path.join(src(), "0-sub"); // sorts first: queued on the stack by page one
    mkdirSync(sub, { recursive: true });
    for (let i = 0; i < 4; i++) makeFile(`A${i}.mkv`);
    writeFileSync(path.join(sub, "inner.mkv"), "x");
    try {
      const first = await discover(src(), null, { roots, limit: 1 });
      expect(first.cursor).not.toBeNull();
      rmSync(sub, { recursive: true, force: true });
      try {
        symlinkSync(outside, sub, "dir");
      } catch {
        return; // symlink creation needs privilege on some Windows hosts
      }
      const seen: string[] = [];
      let cursor = first.cursor;
      for (let guard = 0; guard < 20 && cursor; guard++) {
        const page = await discover(src(), cursor, { roots, limit: 1 });
        seen.push(...page.files.map((f) => f.path));
        cursor = page.cursor;
      }
      expect(seen.some((p) => p.includes("secret"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("honours cancellation", async () => {
    for (let i = 0; i < 5; i++) makeFile(`X${i}.mkv`);
    const ac = new AbortController();
    ac.abort();
    await expect(discover(src(), null, { roots, signal: ac.signal })).rejects.toThrow(/cancelled/);
  });

  it("filters non-media by default and classifies what it keeps", async () => {
    makeFile("Movie.mkv");
    makeFile("notes.txt");
    const page = await discover(src(), null, { roots });
    expect(page.files.map((f) => f.relativePath)).toEqual(["Movie.mkv"]);
    expect(page.files[0]!.kind).toBe("media");
    expect(page.skipped.some((s) => s.reason === "filtered-extension")).toBe(true);
  });
});

describe("strategy fidelity", () => {
  it("a reviewed hardlink that is still a hardlink proceeds", async () => {
    const file = makeFile("Link.mkv");
    const plan = await store().create([mapping(file, "Link.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    const result = await executor().execute(plan.id);
    expect(result.imported).toBe(1);
    // the source is preserved — a hardlink never consumes it
    expect(existsSync(file)).toBe(true);
  });

  it("hardlinking preserves the source and shares the inode", async () => {
    const file = makeFile("Shared.mkv");
    const plan = await store().create([mapping(file, "Shared.mkv")], {
      origin: "manual",
      safeMode: false,
    });
    await executor().execute(plan.id);
    const a = statSync(file);
    const b = statSync(path.join(lib(), "Shared.mkv"));
    expect(String(b.ino)).toBe(String(a.ino));
  });
});

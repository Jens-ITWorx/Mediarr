import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { NamingEngine } from "@mediarr/naming";
import { WorkbenchPlanStore, type PlanItemInput, type StoredPlanItem } from "./plan-store.js";

const sourceBytes = Buffer.from("Synthetic immutable Workbench source bytes");
const templatesA = { authorFolder: "{Author}", bookFile: "{Title}" };
const templatesB = { authorFolder: "{Author}", bookFile: "Same Title" };
const namingRevision = (templates: typeof templatesA) =>
  `book-naming:v1:${createHash("sha256")
    .update(JSON.stringify({ version: 1, ...templates }))
    .digest("hex")}`;
const revisionA = namingRevision(templatesA);
const revisionB = namingRevision(templatesB);
const context = { origin: "manual", safeMode: false };

let ctx: TestDbContext;
let directory: string;
let source: string;
let library: string;
let target: string;
let store: WorkbenchPlanStore;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-wb-domain-revision-"));
  const downloads = path.join(directory, "downloads");
  library = path.join(directory, "library");
  mkdirSync(downloads);
  mkdirSync(library);
  source = path.join(downloads, "source.epub");
  writeFileSync(source, sourceBytes);
  target = new NamingEngine({ templates: templatesA })
    .book({ author: "Author", title: "Same Title", extension: ".epub" })
    .fullPath(library);
  store = new WorkbenchPlanStore(ctx.handle.db);
});

afterEach(async () => {
  try {
    expect(readFileSync(source)).toEqual(sourceBytes);
    expect(readdirSync(library)).toEqual([]);
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  } finally {
    await ctx.cleanup();
    const relative = path.relative(path.resolve(tmpdir()), path.resolve(directory));
    if (
      !relative ||
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      !path.basename(directory).startsWith("mediarr-wb-domain-revision-")
    )
      throw new Error("Unsafe domain-revision fixture cleanup");
    rmSync(directory, { recursive: true, force: true });
  }
});

function item(overrides: Partial<PlanItemInput> = {}): PlanItemInput {
  return {
    filePath: source,
    targetPath: target,
    targetRoot: library,
    domain: "book",
    strategy: "copy",
    sizeBytes: sourceBytes.length,
    preserveSource: true,
    ownershipExpectation: "unknown:0",
    identityRevision: revisionA,
    representationTarget: "book:epub",
    ops: ["mkdir(target dir)", "copy(source -> target)"],
    warnings: [],
    storageDeltaBytes: sourceBytes.length,
    ...overrides,
  };
}

async function planRows(db: Db) {
  return {
    plans: await db.selectFrom("workbench_plans").selectAll().orderBy("id").execute(),
    items: await db.selectFrom("workbench_plan_items").selectAll().orderBy("position").execute(),
  };
}

describe("immutable Workbench domain revision verification", () => {
  it("accepts a Book's exact current revision with real source and containment evidence", async () => {
    const plan = await store.create([item()], context);
    const stored = (await store.load(plan.id))!;
    expect(stored.items[0]).toMatchObject({
      identityRevision: revisionA,
      sourceContentSha256: createHash("sha256").update(sourceBytes).digest("hex"),
      targetRootRealPath: expect.any(String),
      targetRootDeviceId: expect.any(String),
      targetRootInode: expect.any(String),
      targetRelativePath: expect.any(String),
    });
    const identityRevisionOf = vi.fn(async (current: StoredPlanItem) => {
      expect(current.id).toBe(stored.items[0]!.id);
      return revisionA;
    });
    expect(await store.verify(stored, { identityRevisionOf })).toEqual([]);
    expect(identityRevisionOf).toHaveBeenCalledOnce();
    expect(await store.load(plan.id)).toEqual(stored);
  });

  it("refuses changed Book templates even when they render the same target path", async () => {
    const sameTarget = new NamingEngine({ templates: templatesB })
      .book({ author: "Author", title: "Same Title", extension: ".epub" })
      .fullPath(library);
    expect(sameTarget).toBe(target);
    expect(revisionB).not.toBe(revisionA);
    const plan = await store.create([item()], context);
    const conflicts = await store.verify(plan, {
      identityRevisionOf: async (_current: StoredPlanItem) => revisionB,
    });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      code: "PLAN_STALE",
      itemId: plan.items[0]!.id,
      sourcePath: source,
    });
  });

  it.each([
    ["legacy Book without a recorded witness", null, revisionA],
    ["unprovable Book with no recorded witness", null, null],
    ["unprovable Book with a recorded witness", revisionA, null],
  ] as const)("refuses %s", async (_label, reviewed, current) => {
    const plan = await store.create([item({ identityRevision: reviewed })], context);
    const identityRevisionOf = vi.fn(async (_item: StoredPlanItem) => current);
    const conflicts = await store.verify(plan, { identityRevisionOf });
    expect(identityRevisionOf).toHaveBeenCalledOnce();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ code: "PLAN_STALE", itemId: plan.items[0]!.id });
  });

  it("leaves a Movie unchanged when its domain does not participate", async () => {
    const plan = await store.create(
      [
        item({
          domain: "movie",
          identityRevision: "movie-identity-revision",
          representationTarget: "movie:hd",
        }),
      ],
      context
    );
    const stored = (await store.load(plan.id))!;
    const identityRevisionOf = vi.fn(async (current: StoredPlanItem) => {
      expect(current.domain).toBe("movie");
      return undefined;
    });
    expect(await store.verify(stored, { identityRevisionOf })).toEqual([]);
    expect(identityRevisionOf).toHaveBeenCalledOnce();
    expect(await store.load(plan.id)).toEqual(stored);
  });
});

describe("immutable Workbench plan admission transaction", () => {
  it("calls admission before and after all inserts on the same transaction", async () => {
    const transactions: Db[] = [];
    const observed: { plans: number; items: number }[] = [];
    const inputs = [item(), item({ targetPath: path.join(library, "second.epub") })];
    const admit = async (trx: Db) => {
      expect(trx.isTransaction).toBe(true);
      transactions.push(trx);
      const rows = await planRows(trx);
      observed.push({ plans: rows.plans.length, items: rows.items.length });
      if (observed.length === 2) {
        expect(rows.items.every((row) => row.plan_id === rows.plans[0]!.id)).toBe(true);
        expect(rows.items.map((row) => row.identity_revision)).toEqual([revisionA, revisionA]);
      }
    };
    const plan = await store.create(inputs, context, admit);
    expect(observed).toEqual([
      { plans: 0, items: 0 },
      { plans: 1, items: 2 },
    ]);
    expect(transactions).toHaveLength(2);
    expect(transactions[0]).toBe(transactions[1]);
    expect((await store.load(plan.id))!.items).toHaveLength(2);
    const committed = await planRows(ctx.handle.db);
    expect(committed.plans.map((row) => row.id)).toEqual([plan.id]);
    expect(committed.items).toHaveLength(2);
  });

  it("rolls back the plan and every item when the second admission call refuses", async () => {
    const failure = new Error("Book naming changed after plan insertion");
    const before = await planRows(ctx.handle.db);
    let calls = 0;
    let transaction: Db | undefined;
    const admit = async (trx: Db) => {
      expect(trx.isTransaction).toBe(true);
      calls++;
      const rows = await planRows(trx);
      if (calls === 1) {
        transaction = trx;
        expect(rows).toEqual(before);
      } else {
        expect(calls).toBe(2);
        expect(trx).toBe(transaction);
        expect(rows.plans).toHaveLength(1);
        expect(rows.items).toHaveLength(2);
        throw failure;
      }
    };
    await expect(
      store.create(
        [item(), item({ targetPath: path.join(library, "second.epub") })],
        context,
        admit
      )
    ).rejects.toBe(failure);
    expect(calls).toBe(2);
    expect(await planRows(ctx.handle.db)).toEqual(before);
  });
});

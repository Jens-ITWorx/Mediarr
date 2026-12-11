import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Db } from "@mediarr/database";
import { createSqliteTestDb, testDialects } from "@mediarr/database/testing";
import { ImportExecutor } from "./executor.js";
import { planImport, type ImportPlan, type ImportStrategy } from "./plan.js";
import { testWriteAuthorizer } from "./testing.js";
import { capturePlacementIdentity } from "./placement-identity.js";
import {
  ImportJournalProofConflict,
  completedImportReceiptFromJournal,
  readBoundedImportJournal,
  readBoundedMultipartImportJournal,
  readCompletedImportReceipt,
} from "./import-journal-proof.js";

async function fixture(create = createSqliteTestDb, metadata = false, copiedMove = false) {
  const context = await create();
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-derivation-proof-"));
  const source = path.join(dir, "original.flac"),
    target = path.join(dir, "copy.flac");
  const bytes = Buffer.from("synthetic immutable payload");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await writeFile(source, bytes);
  const plan = await planImport({
    probeCapabilities: false,
    files: [{ sourcePath: source, targetPath: target, sourceContentSha256: sha256 }],
    policy: { preferHardlink: false, allowReflink: false, allowMove: false },
    preserveSource: true,
  });
  if (copiedMove) {
    plan.files[0]!.strategy = "move";
    plan.files[0]!.moveMode = "copy-verify-retire";
    plan.files[0]!.sourceLinkCount = 1;
    plan.preserveSource = false;
  }
  plan.captureTargetIdentity = true;
  const db = context.handle.db;
  const executor = new ImportExecutor(db, {
    authorizeWrite: testWriteAuthorizer(),
    requireFreshArtifacts: true,
    capturePlacementIdentity: metadata,
  });
  await executor.createPlan(plan);
  expect((await executor.execute(plan.id)).status).toBe("completed");
  const place = await db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", plan.id)
    .where("kind", "=", "place")
    .executeTakeFirstOrThrow();
  return {
    db,
    plan,
    source,
    target,
    sha256,
    place,
    cleanup: async () => {
      await context.cleanup();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it("FE063 metadata placement receipt complements the full receipt without becoming content authority", async () => {
  const f = await fixture(createSqliteTestDb, true);
  try {
    const expected = JSON.parse(f.place.expected);
    expect(expected.placementIdentity).toEqual(await capturePlacementIdentity(f.target));
    expect((await readCompletedImportReceipt(f.db, f.plan)).sha256).toBe(f.sha256);
    const { targetReceipt: _receipt, ...metadataOnly } = expected;
    await f.db.updateTable("file_operations").set({ expected: JSON.stringify(metadataOnly) }).where("id", "=", f.place.id).execute();
    await expect(readCompletedImportReceipt(f.db, f.plan)).rejects.toThrow(/exact target receipt/);
    await f.db.updateTable("file_operations").set({ expected: JSON.stringify({ ...expected, placementIdentity: { ...expected.placementIdentity, inode: "123" } }) }).where("id", "=", f.place.id).execute();
    await expect(readCompletedImportReceipt(f.db, f.plan)).rejects.toThrow(/metadata differs/);
  } finally { await f.cleanup(); }
});

describe.each(await testDialects())(
  "bounded journal database portability [$name]",
  ({ create }) => {
    it.each(["plain", "budgeted", "multipart"])(
      "reads %s completed evidence without changing its rows",
      async (mode) => {
        const f = await fixture(create);
        try {
          const before = await journalRows(f.db, f.plan.id);
          const budget = { remainingBytes: 1_048_576 };
          const proof =
            mode === "multipart"
              ? await readBoundedMultipartImportJournal(f.db, f.plan.id, { targetCount: 1, budget })
              : await readBoundedImportJournal(
                  f.db,
                  f.plan.id,
                  f.plan,
                  mode === "budgeted" ? budget : undefined
                );
          expect(proof.journal.status).toBe("completed");
          expect(proof.steps.every((step) => step.state === "done")).toBe(true);
          expect(await journalRows(f.db, f.plan.id)).toEqual(before);
        } finally {
          await f.cleanup();
        }
      }
    );
  }
);

/** Synthetic journal proof only: this does not exercise native reflink or cross-device placement. */
async function receiptFixture(strategy: ImportStrategy, crossDevice = false) {
  const context = await createSqliteTestDb();
  const stamp = new Date().toISOString();
  const file = {
    sourcePath: "/synthetic/original.flac",
    targetPath: "/synthetic/derived.flac",
    sizeBytes: 4096,
    sourceQuickHash: "a".repeat(64),
    sourceContentSha256: "b".repeat(64),
    sourceDevice: "1",
    sourceInode: "10",
    sourceType: "file" as const,
    targetDevice: crossDevice ? "2" : "1",
    strategy,
    crossDevice,
    role: "media" as const,
  };
  const plan: ImportPlan = {
    id: randomUUID(),
    correlationId: randomUUID(),
    captureTargetIdentity: true,
    files: [file],
    collisions: [],
    requiredBytes: 4096,
    targetVolumeRoot: "/synthetic",
    volumeReservations: [],
    minFreeBytes: 0,
    preserveSource: strategy !== "move",
    permissions: { mode: null },
    warnings: [],
  };
  const db = context.handle.db;
  await new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() }).createPlan(plan);
  await db
    .updateTable("import_plans")
    .set({ status: "completed", completed_at: stamp })
    .where("id", "=", plan.id)
    .execute();
  await db
    .updateTable("file_operations")
    .set({ state: "done", attempt: 1, started_at: stamp, finished_at: stamp })
    .where("plan_id", "=", plan.id)
    .execute();
  const step = await db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", plan.id)
    .where("kind", "=", strategy === "hardlink" || strategy === "reflink" ? strategy : "place")
    .executeTakeFirstOrThrow();
  const expected = JSON.parse(step.expected);
  const receipt = {
    deviceId: file.targetDevice,
    inode: crossDevice || strategy === "hardlink" || strategy === "move" ? "10" : "11",
    type: "file",
    sizeBytes: file.sizeBytes,
    sha256: file.sourceContentSha256,
  };
  expected.targetReceipt = receipt;
  await db
    .updateTable("file_operations")
    .set({ expected: JSON.stringify(expected) })
    .where("id", "=", step.id)
    .execute();
  return { ...context, db, plan, file, receipt, step, expected };
}

async function journalRows(db: Db, planId: string) {
  const journal = await db
    .selectFrom("import_plans")
    .selectAll()
    .where("id", "=", planId)
    .executeTakeFirstOrThrow();
  const steps = await db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", planId)
    .orderBy("step_index")
    .execute();
  const bytes = [journal, ...steps].reduce(
    (total, row) =>
      total +
      Object.values(row).reduce<number>(
        (sum, value) => sum + (typeof value === "string" ? Buffer.byteLength(value) : 0),
        0
      ),
    0
  );
  return { journal, steps, bytes };
}

// Structural SQL fixture only; no multipart files are created or moved.
async function multipartFixture(targetCount = 24) {
  const seed = await receiptFixture("copy");
  const plan: ImportPlan = {
    ...seed.plan,
    id: randomUUID(),
    files: Array.from({ length: targetCount }, (_, index) => ({
      ...seed.file,
      sourcePath: `/synthetic/original-${index}.flac`,
      targetPath: `/synthetic/derived-${index}.flac`,
      sourceInode: String(100 + index),
    })),
  };
  await new ImportExecutor(seed.db, { authorizeWrite: testWriteAuthorizer() }).createPlan(plan);
  return { ...seed, plan, ...(await journalRows(seed.db, plan.id)) };
}

describe("budgeted 64-operation import journal", () => {
  it.each(["journal-id", "step-plan-id", "operation-count"] as const)(
    "refuses foreign %s in a structurally supplied completed proof",
    async (change) => {
      const f = await receiptFixture("copy");
      try {
        const proof = await readBoundedImportJournal(f.db, f.plan.id, f.plan);
        expect(completedImportReceiptFromJournal(f.plan, proof)).toEqual(f.receipt);
        if (change === "journal-id") proof.journal.id = randomUUID();
        else if (change === "step-plan-id") proof.steps[0]!.plan_id = randomUUID();
        else proof.journal.op_count = proof.steps.length + 1;
        const before = structuredClone(proof);
        expect(() => completedImportReceiptFromJournal(f.plan, proof)).toThrow(
          ImportJournalProofConflict
        );
        expect(proof).toEqual(before);
      } finally {
        await f.cleanup();
      }
    }
  );

  it.each([false, true])(
    "charges complete evidence once and validates its admitted receipt without rereading (reviewed: %s)",
    async (reviewed) => {
      const f = await receiptFixture("copy");
      try {
        const snapshot = await journalRows(f.db, f.plan.id);
        const budget = { remainingBytes: snapshot.bytes };
        let queries = 0;
        const observed = f.db.withPlugin({
          transformQuery: ({ node }) => {
            queries++;
            return node;
          },
          transformResult: async ({ result }) => result,
        });
        const proof = await readBoundedImportJournal(
          observed,
          f.plan.id,
          reviewed ? f.plan : undefined,
          budget
        );
        expect(proof).toEqual({ journal: snapshot.journal, steps: snapshot.steps });
        expect(budget.remainingBytes).toBe(0);
        const admittedQueries = queries;
        const before = structuredClone(proof);
        expect(completedImportReceiptFromJournal(f.plan, proof)).toEqual(f.receipt);
        expect(completedImportReceiptFromJournal(f.plan, proof)).toEqual(f.receipt);
        expect(queries).toBe(admittedQueries);
        expect(budget.remainingBytes).toBe(0);
        expect(proof).toEqual(before);
      } finally {
        await f.cleanup();
      }
    }
  );

  it.each([-1, 0.5, 1_048_577, NaN, Infinity])(
    "refuses invalid fixed-64 remaining budget %s before SQL",
    async (remainingBytes) => {
      await expect(
        readBoundedImportJournal({} as Db, randomUUID(), undefined, { remainingBytes })
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
    }
  );

  it("refuses an exhausted budget before raw journal hydration", async () => {
    const f = await receiptFixture("copy");
    try {
      let rawHydrated = false;
      const observed = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (result.rows.some((row) => typeof row.plan === "string" || "expected" in row))
            rawHydrated = true;
          return result;
        },
      });
      const budget = { remainingBytes: 0 };
      let refused = false;
      try {
        await readBoundedImportJournal(observed, f.plan.id, undefined, budget);
      } catch (error) {
        expect(error).toBeInstanceOf(ImportJournalProofConflict);
        refused = true;
      }
      expect(rawHydrated).toBe(false);
      expect(refused).toBe(true);
      expect(budget.remainingBytes).toBe(0);
    } finally {
      await f.cleanup();
    }
  });

  it("never hydrates a plan larger than the global 1 MiB budget", async () => {
    const f = await receiptFixture("copy");
    try {
      const original = JSON.stringify(f.plan);
      const grown = original + " ".repeat(1_048_577 - Buffer.byteLength(original));
      await f.db
        .updateTable("import_plans")
        .set({ plan: grown })
        .where("id", "=", f.plan.id)
        .execute();
      let oversizedHydrated = false;
      const observed = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (result.rows.some((row) => row.plan === grown)) oversizedHydrated = true;
          return result;
        },
      });
      const budget = { remainingBytes: 1_048_576 };
      let refused = false;
      try {
        await readBoundedImportJournal(observed, f.plan.id, undefined, budget);
      } catch (error) {
        expect(error).toBeInstanceOf(ImportJournalProofConflict);
        refused = true;
      }
      expect(oversizedHydrated).toBe(false);
      expect(refused).toBe(true);
      expect(budget.remainingBytes).toBe(1_048_576);
    } finally {
      await f.cleanup();
    }
  });

  it("pins plan admission when a valid generated plan grows past 1 MiB after sizing", async () => {
    const f = await receiptFixture("copy");
    try {
      const original = JSON.stringify(f.plan);
      const grown = original + " ".repeat(1_048_577 - Buffer.byteLength(original));
      let injected = false,
        oversizedHydrated = false;
      const observed = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (!injected && result.rows.some((row) => "bytes" in row && "op_count" in row)) {
            injected = true;
            await f.db
              .updateTable("import_plans")
              .set({ plan: grown })
              .where("id", "=", f.plan.id)
              .execute();
          }
          if (result.rows.some((row) => row.plan === grown)) oversizedHydrated = true;
          return result;
        },
      });
      const budget = { remainingBytes: 1_048_576 };
      await expect(
        readBoundedImportJournal(observed, f.plan.id, undefined, budget)
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
      expect(injected).toBe(true);
      expect(oversizedHydrated).toBe(false);
      expect(budget.remainingBytes).toBe(1_048_576);
    } finally {
      await f.cleanup();
    }
  });

  it("refuses operation growth after journal hydration without raw operation reads or a charge", async () => {
    const f = await receiptFixture("copy");
    try {
      const snapshot = await journalRows(f.db, f.plan.id);
      const budget = { remainingBytes: snapshot.bytes };
      let injected = false,
        operationsHydrated = false;
      const observed = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (!injected && result.rows.some((row) => typeof row.plan === "string")) {
            injected = true;
            await f.db
              .updateTable("file_operations")
              .set({ error: "private-operation-growth-after-journal" })
              .where("id", "=", f.step.id)
              .execute();
          }
          if (result.rows.some((row) => "expected" in row)) operationsHydrated = true;
          return result;
        },
      });
      await expect(
        readBoundedImportJournal(observed, f.plan.id, undefined, budget)
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
      expect(injected).toBe(true);
      expect(operationsHydrated).toBe(false);
      expect(budget.remainingBytes).toBe(snapshot.bytes);
    } finally {
      await f.cleanup();
    }
  });

  it("retains exact reviewed-plan matching without charging refused evidence", async () => {
    const f = await receiptFixture("copy");
    try {
      const budget = { remainingBytes: 1_048_576 };
      await expect(
        readBoundedImportJournal(f.db, f.plan.id, { ...f.plan, preserveSource: false }, budget)
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
      expect(budget.remainingBytes).toBe(1_048_576);
    } finally {
      await f.cleanup();
    }
  });
});

describe("bounded multipart import journal", () => {
  it("hydrates a complete multipart journal above 64 operations", async () => {
    const f = await multipartFixture();
    try {
      expect(f.steps.length).toBeGreaterThan(64);
      const budget = { remainingBytes: 2 * f.bytes + 7 };
      const proof = await readBoundedMultipartImportJournal(f.db, f.plan.id, {
        targetCount: 24,
        budget,
      });
      expect(proof).toEqual({ journal: f.journal, steps: f.steps });
      expect(budget.remainingBytes).toBe(f.bytes + 7);
      expect(
        await readBoundedMultipartImportJournal(f.db, f.plan.id, { targetCount: 24, budget })
      ).toEqual(proof);
      expect(budget.remainingBytes).toBe(7);
      expect(
        await f.db
          .selectFrom("import_plans")
          .selectAll()
          .where("id", "=", f.plan.id)
          .executeTakeFirst()
      ).toEqual(f.journal);
      expect(
        await f.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", f.plan.id)
          .orderBy("step_index")
          .execute()
      ).toEqual(f.steps);
    } finally {
      await f.cleanup();
    }
  });

  it("keeps the 65-operation default refusal and single-file receipt requirement", async () => {
    const f = await multipartFixture(13);
    try {
      expect(f.steps).toHaveLength(65);
      await expect(readBoundedImportJournal(f.db, f.plan.id)).rejects.toBeInstanceOf(
        ImportJournalProofConflict
      );
      await expect(readBoundedImportJournal(f.db, f.plan.id, f.plan)).rejects.toBeInstanceOf(
        ImportJournalProofConflict
      );
      const budget = { remainingBytes: 1_048_576 };
      await expect(
        readBoundedImportJournal(f.db, f.plan.id, undefined, budget)
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
      expect(budget.remainingBytes).toBe(1_048_576);
      expect(
        (
          await readBoundedMultipartImportJournal(f.db, f.plan.id, {
            targetCount: 13,
            budget: { remainingBytes: f.bytes },
          })
        ).steps
      ).toHaveLength(65);
      const small = await multipartFixture(2);
      try {
        await small.db
          .updateTable("import_plans")
          .set({ status: "completed", completed_at: new Date().toISOString() })
          .where("id", "=", small.plan.id)
          .execute();
        await expect(readCompletedImportReceipt(small.db, small.plan)).rejects.toThrow(
          "Completed import no longer binds its reviewed plan"
        );
      } finally {
        await small.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  });

  it.each([0, -1, 1.5, 4100, NaN, Infinity])(
    "refuses invalid target count %s before SQL",
    async (targetCount) => {
      await expect(
        readBoundedMultipartImportJournal({} as Db, randomUUID(), {
          targetCount,
          budget: { remainingBytes: 1_048_576 },
        })
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
    }
  );

  it.each([-1, 0.5, 1_048_577, NaN, Infinity])(
    "refuses invalid remaining budget %s before SQL",
    async (remainingBytes) => {
      await expect(
        readBoundedMultipartImportJournal({} as Db, randomUUID(), {
          targetCount: 1,
          budget: { remainingBytes },
        })
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
    }
  );

  it.each(["zero", "one-byte-short"])(
    "refuses the %s aggregate budget before any raw hydration",
    async (limit) => {
      const f = await multipartFixture();
      try {
        const budget = { remainingBytes: limit === "zero" ? 0 : f.bytes - 1 };
        const before = budget.remainingBytes;
        let rawHydrated = false;
        const observed = f.db.withPlugin({
          transformQuery: ({ node }) => node,
          async transformResult({ result }) {
            if (result.rows.some((row) => "plan" in row || "expected" in row)) rawHydrated = true;
            return result;
          },
        });
        await expect(
          readBoundedMultipartImportJournal(observed, f.plan.id, { targetCount: 24, budget })
        ).rejects.toBeInstanceOf(ImportJournalProofConflict);
        expect(rawHydrated).toBe(false);
        expect(budget.remainingBytes).toBe(before);
      } finally {
        await f.cleanup();
      }
    }
  );

  it("charges every text field by UTF-8 bytes, including journal and operation metadata", async () => {
    const f = await multipartFixture(1);
    try {
      const journalError = "journal-\u03b2",
        operationError = "operation-\u03b2";
      await f.db
        .updateTable("import_plans")
        .set({ error: journalError })
        .where("id", "=", f.plan.id)
        .execute();
      await f.db
        .updateTable("file_operations")
        .set({ error: operationError })
        .where("id", "=", f.steps[0]!.id)
        .execute();
      const budget = {
        remainingBytes:
          f.bytes + Buffer.byteLength(journalError) + Buffer.byteLength(operationError),
      };
      await readBoundedMultipartImportJournal(f.db, f.plan.id, { targetCount: 1, budget });
      expect(budget.remainingBytes).toBe(0);
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    ["expected", 64_000],
    ["error", 64_000],
    ["source_path", 32_768],
    ["target_path", 32_768],
    ["id", 36],
    ["started_at", 40],
    ["finished_at", 40],
    ["kind", 32],
    ["state", 32],
  ] as const)("never hydrates an oversized or unknown late %s field", async (column, limit) => {
    const f = await multipartFixture();
    try {
      const marker = `private-large-${"x".repeat(limit)}`;
      await f.db
        .updateTable("file_operations")
        .set({ [column]: marker })
        .where("id", "=", f.steps.at(-1)!.id)
        .execute();
      let markerHydrated = false;
      const observed = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (result.rows.some((row) => Object.values(row).includes(marker))) markerHydrated = true;
          return result;
        },
      });
      const budget = { remainingBytes: 1_048_576 };
      await expect(
        readBoundedMultipartImportJournal(observed, f.plan.id, { targetCount: 24, budget })
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
      expect(markerHydrated).toBe(false);
      expect(budget.remainingBytes).toBe(1_048_576);
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "missing",
    "extra",
    "declared-count",
    "gap",
    "target-count",
    "malformed-plan",
    "plan-id",
  ])("refuses %s drift without charging the budget", async (drift) => {
    const f = await multipartFixture();
    try {
      const last = f.steps.at(-1)!;
      if (drift === "missing")
        await f.db.deleteFrom("file_operations").where("id", "=", last.id).execute();
      if (drift === "extra")
        await f.db
          .insertInto("file_operations")
          .values({ ...last, id: randomUUID(), step_index: last.step_index + 1 })
          .execute();
      if (drift === "declared-count")
        await f.db
          .updateTable("import_plans")
          .set({ op_count: f.steps.length - 1 })
          .where("id", "=", f.plan.id)
          .execute();
      if (drift === "gap")
        await f.db
          .updateTable("file_operations")
          .set({ step_index: last.step_index + 1 })
          .where("id", "=", last.id)
          .execute();
      if (drift === "malformed-plan" || drift === "plan-id")
        await f.db
          .updateTable("import_plans")
          .set({
            plan:
              drift === "malformed-plan" ? "{" : JSON.stringify({ ...f.plan, id: randomUUID() }),
          })
          .where("id", "=", f.plan.id)
          .execute();
      const budget = { remainingBytes: 1_048_576 };
      await expect(
        readBoundedMultipartImportJournal(f.db, f.plan.id, {
          targetCount: drift === "target-count" ? 23 : 24,
          budget,
        })
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
      expect(budget.remainingBytes).toBe(1_048_576);
    } finally {
      await f.cleanup();
    }
  });

  it("refuses the maximum-plus-one operation sentinel before raw hydration", async () => {
    const f = await multipartFixture(1);
    try {
      const last = f.steps.at(-1)!;
      for (const index of [5, 6])
        await f.db
          .insertInto("file_operations")
          .values({ ...last, id: randomUUID(), step_index: index })
          .execute();
      await f.db
        .updateTable("import_plans")
        .set({ op_count: 6 })
        .where("id", "=", f.plan.id)
        .execute();
      let rawHydrated = false;
      const observed = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (result.rows.some((row) => "plan" in row || "expected" in row)) rawHydrated = true;
          return result;
        },
      });
      const budget = { remainingBytes: 1_048_576 };
      await expect(
        readBoundedMultipartImportJournal(observed, f.plan.id, { targetCount: 1, budget })
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
      expect(rawHydrated).toBe(false);
      expect(budget.remainingBytes).toBe(1_048_576);
    } finally {
      await f.cleanup();
    }
  });

  it.each(["bytes", "count", "budget"])(
    "refuses %s drift after journal hydration without charging the budget",
    async (drift) => {
      const f = await multipartFixture();
      try {
        const budget = { remainingBytes: f.bytes };
        let changed = false,
          operationsHydrated = false;
        const observed = f.db.withPlugin({
          transformQuery: ({ node }) => node,
          async transformResult({ result }) {
            if (!changed && result.rows.some((row) => "plan" in row)) {
              changed = true;
              const last = f.steps.at(-1)!;
              if (drift === "bytes")
                await f.db
                  .updateTable("file_operations")
                  .set({ error: "private-growth-after-journal" })
                  .where("id", "=", last.id)
                  .execute();
              else if (drift === "count")
                await f.db
                  .insertInto("file_operations")
                  .values({ ...last, id: randomUUID(), step_index: last.step_index + 1 })
                  .execute();
              else budget.remainingBytes--;
            }
            if (result.rows.some((row) => "expected" in row)) operationsHydrated = true;
            return result;
          },
        });
        await expect(
          readBoundedMultipartImportJournal(observed, f.plan.id, { targetCount: 24, budget })
        ).rejects.toBeInstanceOf(ImportJournalProofConflict);
        expect(changed).toBe(true);
        if (drift !== "budget") expect(operationsHydrated).toBe(false);
        expect(budget.remainingBytes).toBe(f.bytes - (drift === "budget" ? 1 : 0));
      } finally {
        await f.cleanup();
      }
    }
  );

  it("pins the admitted byte totals when evidence grows between preflight and hydration", async () => {
    const f = await multipartFixture();
    try {
      let changed = false,
        rawHydrated = false;
      const observed = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (!changed && result.rows.some((row) => "count" in row && "bytes" in row)) {
            changed = true;
            await f.db
              .updateTable("file_operations")
              .set({ error: "private-growth-after-preflight" })
              .where("id", "=", f.steps.at(-1)!.id)
              .execute();
          }
          if (result.rows.some((row) => "plan" in row || "expected" in row)) rawHydrated = true;
          return result;
        },
      });
      const budget = { remainingBytes: f.bytes };
      await expect(
        readBoundedMultipartImportJournal(observed, f.plan.id, { targetCount: 24, budget })
      ).rejects.toBeInstanceOf(ImportJournalProofConflict);
      expect(changed).toBe(true);
      expect(rawHydrated).toBe(false);
      expect(budget.remainingBytes).toBe(f.bytes);
    } finally {
      await f.cleanup();
    }
  });
});

describe("shared completed import receipt proof", () => {
  it("filters a nonmatching oversized journal plan before hydrating its bytes", async () => {
    const f = await receiptFixture("copy");
    try {
      await f.db
        .updateTable("import_plans")
        .set({ plan: "x".repeat(100_000) })
        .where("id", "=", f.plan.id)
        .execute();
      let oversized = 0;
      const observed = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          for (const row of result.rows)
            for (const value of Object.values(row as Record<string, unknown>))
              if (typeof value === "string" && value.length > 16_384) oversized++;
          return result;
        },
      });
      await expect(readCompletedImportReceipt(observed, f.plan)).rejects.toThrow();
      expect(oversized).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it.each(["copy", "reflink", "hardlink", "move"] as const)(
    "binds %s receipt identity to the reviewed strategy",
    async (strategy) => {
      const f = await receiptFixture(strategy);
      try {
        expect(await readCompletedImportReceipt(f.db, f.plan)).toEqual(f.receipt);
        f.expected.targetReceipt.inode =
          strategy === "copy" || strategy === "reflink" ? "10" : "11";
        await f.db
          .updateTable("file_operations")
          .set({ expected: JSON.stringify(f.expected) })
          .where("id", "=", f.step.id)
          .execute();
        await expect(readCompletedImportReceipt(f.db, f.plan)).rejects.toThrow(/receipt/i);
      } finally {
        await f.cleanup();
      }
    }
  );

  it("requires a distinct cross-device move object but permits coincident inode numbers on different devices", async () => {
    const f = await receiptFixture("move", true);
    try {
      expect(await readCompletedImportReceipt(f.db, f.plan)).toEqual(f.receipt);
      f.file.targetDevice = f.file.sourceDevice;
      f.expected.targetReceipt.deviceId = f.file.sourceDevice;
      await f.db
        .updateTable("import_plans")
        .set({ plan: JSON.stringify(f.plan) })
        .where("id", "=", f.plan.id)
        .execute();
      await f.db
        .updateTable("file_operations")
        .set({ expected: JSON.stringify(f.expected) })
        .where("id", "=", f.step.id)
        .execute();
      await expect(readCompletedImportReceipt(f.db, f.plan)).rejects.toThrow(/receipt/i);
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "zero-attempt",
    "fractional-attempt",
    "missing-start",
    "missing-finish",
    "missing-completion",
    "invalid-start",
    "invalid-finish",
    "invalid-completion",
    "impossible-date",
  ])("refuses completed proof with %s", async (drift) => {
    const f = await fixture();
    try {
      if (drift === "zero-attempt" || drift === "fractional-attempt")
        await f.db
          .updateTable("file_operations")
          .set({ attempt: drift === "zero-attempt" ? 0 : 1.5 })
          .where("id", "=", f.place.id)
          .execute();
      else if (drift === "missing-completion" || drift === "invalid-completion")
        await f.db
          .updateTable("import_plans")
          .set({ completed_at: drift === "missing-completion" ? null : "not-a-date" })
          .where("id", "=", f.plan.id)
          .execute();
      else if (drift === "missing-start" || drift === "invalid-start")
        await f.db
          .updateTable("file_operations")
          .set({ started_at: drift === "missing-start" ? null : "not-a-date" })
          .where("id", "=", f.place.id)
          .execute();
      else
        await f.db
          .updateTable("file_operations")
          .set({
            finished_at:
              drift === "missing-finish"
                ? null
                : drift === "impossible-date"
                  ? "2026-02-30T00:00:00.000Z"
                  : "not-a-date",
          })
          .where("id", "=", f.place.id)
          .execute();
      await expect(readCompletedImportReceipt(f.db, f.plan)).rejects.toThrow(/import/i);
    } finally {
      await f.cleanup();
    }
  });

  it("accepts valid ISO timestamps with offsets and without fractional seconds", async () => {
    const f = await receiptFixture("copy");
    try {
      const stamp = "2026-03-01T01:02:03+01:00";
      await f.db
        .updateTable("import_plans")
        .set({ completed_at: stamp })
        .where("id", "=", f.plan.id)
        .execute();
      await f.db
        .updateTable("file_operations")
        .set({ started_at: stamp, finished_at: stamp })
        .where("plan_id", "=", f.plan.id)
        .execute();
      expect(await readCompletedImportReceipt(f.db, f.plan)).toEqual(f.receipt);
    } finally {
      await f.cleanup();
    }
  });

  it("reads exact real copy materialization without consuming the original", async () => {
    const f = await fixture();
    try {
      const receipt = await readCompletedImportReceipt(f.db, f.plan);
      expect(receipt.sha256).toBe(f.sha256);
      expect(receipt.inode).not.toBe(f.plan.files[0]!.sourceInode);
      expect(await readFile(f.source)).toEqual(await readFile(f.target));
    } finally {
      await f.cleanup();
    }
  });

  it.each(["source", "count", "state", "receipt", "oversized"])(
    "refuses %s drift despite completed status",
    async (drift) => {
      const f = await fixture();
      try {
        if (drift === "count")
          await f.db
            .updateTable("import_plans")
            .set({ op_count: 1 })
            .where("id", "=", f.plan.id)
            .execute();
        else if (drift === "state")
          await f.db
            .updateTable("file_operations")
            .set({ state: "pending" })
            .where("id", "=", f.place.id)
            .execute();
        else {
          const expected = JSON.parse(f.place.expected);
          if (drift === "source") expected.sourceInode = "999999";
          if (drift === "receipt") expected.targetReceipt.sha256 = "b".repeat(64);
          await f.db
            .updateTable("file_operations")
            .set({
              expected: drift === "oversized" ? "x".repeat(64_001) : JSON.stringify(expected),
            })
            .where("id", "=", f.place.id)
            .execute();
        }
        await expect(readCompletedImportReceipt(f.db, f.plan)).rejects.toThrow(/journal|import/i);
      } finally {
        await f.cleanup();
      }
    }
  );

  it("refuses unrelated receipt injection, extra rows and a substituted reviewed plan", async () => {
    const f = await fixture();
    try {
      await expect(
        readCompletedImportReceipt(f.db, { ...f.plan, preserveSource: false })
      ).rejects.toThrow();
      const verify = await f.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", f.plan.id)
        .where("kind", "=", "verify")
        .executeTakeFirstOrThrow();
      const expected = JSON.parse(verify.expected);
      expected.targetReceipt = JSON.parse(f.place.expected).targetReceipt;
      await f.db
        .updateTable("file_operations")
        .set({ expected: JSON.stringify(expected) })
        .where("id", "=", verify.id)
        .execute();
      await expect(readCompletedImportReceipt(f.db, f.plan)).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  });
});

it("proves a same-device copied move with a new inode and rejects a forged original-inode receipt", async () => {
  const f = await fixture(createSqliteTestDb, false, true);
  try {
    const file = f.plan.files[0]!;
    expect(file.crossDevice).toBe(false); expect(file.sourceDevice).toBe(file.targetDevice);
    const receipt = await readCompletedImportReceipt(f.db, f.plan);
    expect(receipt.inode).not.toBe(file.sourceInode);
    const expected = JSON.parse(f.place.expected);
    await f.db.updateTable("file_operations").set({ expected: JSON.stringify({ ...expected, targetReceipt: { ...expected.targetReceipt, inode: file.sourceInode } }) }).where("id", "=", f.place.id).execute();
    await expect(readCompletedImportReceipt(f.db, f.plan)).rejects.toThrow(ImportJournalProofConflict);
  } finally { await f.cleanup(); }
});

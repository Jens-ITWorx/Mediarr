import { randomUUID } from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { ImportExecutor, importOperationsForPlan } from "./executor.js";
import { partialPathFor } from "./fsops.js";
import type { ImportPlan, ImportStrategy } from "./plan.js";

function plan(strategy: ImportStrategy, crossDevice: boolean): ImportPlan {
  return {
    id: randomUUID(),
    correlationId: randomUUID(),
    captureTargetIdentity: true,
    files: [
      {
        sourcePath: path.resolve("synthetic/source.flac"),
        targetPath: path.resolve("synthetic/library/target.flac"),
        sizeBytes: 12,
        sourceQuickHash: "a".repeat(64),
        sourceDevice: "1",
        sourceInode: "2",
        sourceType: "file",
        sourceContentSha256: "b".repeat(64),
        sourceLinkCount: 1,
        targetDevice: crossDevice ? "3" : "1",
        strategy,
        crossDevice,
        role: "media",
      },
    ],
    collisions: [],
    requiredBytes: 12,
    targetVolumeRoot: path.resolve("synthetic"),
    volumeReservations: [],
    minFreeBytes: 0,
    preserveSource: false,
    permissions: { mode: null },
    warnings: [],
  };
}

const cases = [
  ["hardlink", false, ["mkdir", "hardlink"]],
  ["reflink", false, ["mkdir", "reflink", "verify"]],
  ["copy", false, ["mkdir", "copy", "verify", "place", "verify"]],
  ["copy", true, ["mkdir", "copy", "verify", "place", "verify"]],
  ["move", false, ["mkdir", "place", "verify"]],
  ["move", true, ["mkdir", "copy", "verify", "place", "verify", "unlink"]],
] as const;

describe("pure import operation proof", () => {
  it.each(cases)(
    "preserves %s cross-device=%s sequence and exact evidence",
    (strategy, crossDevice, kinds) => {
      const input = plan(strategy, crossDevice);
      const original = structuredClone(input);
      const file = input.files[0]!;
      const operations = importOperationsForPlan(input);
      expect(operations.map((step) => step.kind)).toEqual(kinds);
      expect(input).toEqual(original);
      expect(importOperationsForPlan(input)).toEqual(operations);
      const usesPartial = strategy === "copy" || (strategy === "move" && crossDevice);
      expect(operations).toEqual(
        kinds.map((kind, index) => ({
          plan_id: input.id,
          step_index: index,
          kind,
          source_path: index === 0 ? null : file.sourcePath,
          target_path:
            index === 0
              ? path.dirname(file.targetPath)
              : usesPartial && index === 2
                ? partialPathFor(file.targetPath)
                : file.targetPath,
          expected: JSON.stringify({
            sizeBytes: file.sizeBytes,
            quickHash: file.sourceQuickHash,
            strategy,
            sourceInode: file.sourceInode,
            sourceDevice: file.sourceDevice,
            sourceLinkCount: 1,
            sourceType: "file",
            sourceContentSha256: file.sourceContentSha256,
            ...(kind === "place" ? { placeMode: usesPartial ? "partial" : "rename-source" } : {}),
          }),
          state: "pending",
          attempt: 0,
          started_at: null,
          finished_at: null,
          error: null,
        }))
      );
    }
  );

  it("preserves legacy omitted optional evidence and continuous multi-file indexes", () => {
    const input = plan("copy", false);
    delete input.files[0]!.sourceContentSha256;
    delete input.files[0]!.sourceLinkCount;
    input.files.push({ ...input.files[0]!, strategy: "hardlink" });
    const steps = importOperationsForPlan(input);
    expect(steps.map((step) => step.step_index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(JSON.parse(steps[0]!.expected)).not.toHaveProperty("sourceContentSha256");
    expect(JSON.parse(steps[0]!.expected)).not.toHaveProperty("sourceLinkCount");
  });
});

describe.each(await testDialects())("materialized operation proof [$name]", ({ create }) => {
  it("persists precisely the pure builder output for every strategy", async () => {
    const { handle, cleanup } = await create();
    try {
      const executor = new ImportExecutor(handle.db, { authorizeWrite: async () => null });
      for (const [strategy, crossDevice] of cases) {
        const input = plan(strategy, crossDevice);
        await executor.createPlan(input);
        const stored = await handle.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", input.id)
          .orderBy("step_index")
          .execute();
        expect(stored.map(({ id: _id, ...step }) => step)).toEqual(importOperationsForPlan(input));
        await executor.createPlan(input);
        expect(
          await handle.db
            .selectFrom("file_operations")
            .selectAll()
            .where("plan_id", "=", input.id)
            .orderBy("step_index")
            .execute()
        ).toEqual(stored);
      }
    } finally {
      await cleanup();
    }
  });
});

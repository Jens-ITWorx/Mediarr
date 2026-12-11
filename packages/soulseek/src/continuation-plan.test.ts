import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import {
  importOperationsForPlan,
  ImportExecutor,
  planImport,
  sourceContentSnapshot,
  type ImportPlan,
  type ImportStrategy,
} from "@mediarr/storage";
import type { MusicFulfillmentPayload } from "./fulfillment.js";
import { MusicFulfillmentConflict, readMusicImportJournal } from "./journal.js";
import { assertUntouchedMusicImportPlan } from "./continuation-plan.js";

type Evidence = Awaited<ReturnType<typeof readMusicImportJournal>>;
const source = path.resolve("fixture/source.flac");
const target = path.resolve("fixture/library/target.flac");
// This pure proof consumes only these payload fields; binding/containment validation belongs to admission.
const payload = { source, fulfillment: { file: target } } as MusicFulfillmentPayload;

function makePlan(strategy: ImportStrategy = "move", crossDevice = false): ImportPlan {
  const requiredBytes = strategy === "copy" || (strategy === "move" && crossDevice) ? 12 : 0;
  return {
    id: randomUUID(),
    correlationId: randomUUID(),
    captureTargetIdentity: true,
    files: [
      {
        sourcePath: source,
        targetPath: target,
        sizeBytes: 12,
        sourceQuickHash: "a".repeat(64),
        sourceContentSha256: "b".repeat(64),
        sourceDevice: "1",
        sourceInode: "2",
        sourceType: "file",
        targetDevice: crossDevice ? "3" : "1",
        strategy,
        crossDevice,
        role: "media",
      },
    ],
    collisions: [],
    requiredBytes,
    targetVolumeRoot: path.resolve("fixture"),
    volumeReservations:
      strategy === "copy" || (strategy === "move" && crossDevice)
        ? [
            {
              deviceId: crossDevice ? "3" : "1",
              volumeRoot: path.resolve("fixture"),
              bytes: requiredBytes,
            },
          ]
        : [],
    minFreeBytes: 0,
    preserveSource: false,
    permissions: { mode: null },
    warnings: [],
  };
}

function evidence(plan = makePlan()): Evidence {
  const steps = importOperationsForPlan(plan).map((step) => ({ ...step, id: randomUUID() }));
  const now = new Date().toISOString();
  return {
    journal: {
      id: plan.id,
      status: "planned",
      plan: JSON.stringify(plan),
      correlation_id: plan.correlationId,
      created_at: now,
      updated_at: now,
      completed_at: null,
      error: null,
      op_count: steps.length,
    },
    steps,
  };
}

describe("unchanged Music continuation plan proof", () => {
  it.each([
    ["hardlink", false],
    ["reflink", false],
    ["copy", false],
    ["copy", true],
    ["move", false],
    ["move", true],
  ] as const)(
    "accepts original %s cross-device=%s without changing evidence",
    (strategy, crossDevice) => {
      const current = evidence(makePlan(strategy, crossDevice));
      const before = structuredClone(current);
      expect(assertUntouchedMusicImportPlan(current.journal.id, payload, current)).toBeUndefined();
      expect(current).toEqual(before);
    }
  );

  it.each(["planned", "failed", "needs_review"] as const)(
    "accepts untouched %s and semantic expectation key order",
    (status) => {
      const current = evidence();
      current.journal.status = status;
      for (const step of current.steps)
        step.expected = JSON.stringify(
          Object.fromEntries(Object.entries(JSON.parse(step.expected)).reverse()),
          null,
          2
        );
      expect(() =>
        assertUntouchedMusicImportPlan(current.journal.id, payload, current)
      ).not.toThrow();
    }
  );

  it("accepts complete optional link count and legitimate permissions/warnings", () => {
    const plan = makePlan("copy", true);
    plan.files[0]!.sourceLinkCount = 2;
    plan.permissions.mode = "0644";
    plan.warnings = ["Source must remain for seeding."];
    plan.preserveSource = true;
    const current = evidence(plan);
    expect(() => assertUntouchedMusicImportPlan(plan.id, payload, current)).not.toThrow();
  });

  const planMutations: [string, (plan: ImportPlan) => void][] = [
    [
      "plan id",
      (p) => {
        p.id = randomUUID();
      },
    ],
    [
      "correlation",
      (p) => {
        p.correlationId = randomUUID();
      },
    ],
    [
      "capture disabled",
      (p) => {
        p.captureTargetIdentity = false;
      },
    ],
    [
      "collision",
      (p) => {
        p.collisions = [{ kind: "exact", targetPath: target, existingPath: target }];
      },
    ],
    [
      "empty files",
      (p) => {
        p.files = [];
      },
    ],
    [
      "extra file",
      (p) => {
        p.files.push({ ...p.files[0]! });
      },
    ],
    [
      "source",
      (p) => {
        p.files[0]!.sourcePath += ".changed";
      },
    ],
    [
      "target",
      (p) => {
        p.files[0]!.targetPath += ".changed";
      },
    ],
    [
      "strategy",
      (p) => {
        p.files[0]!.strategy = "hardlink";
      },
    ],
    [
      "unknown strategy",
      (p) => {
        Object.assign(p.files[0]!, { strategy: "delete" });
      },
    ],
    [
      "cross device",
      (p) => {
        p.files[0]!.crossDevice = true;
      },
    ],
    [
      "size",
      (p) => {
        p.files[0]!.sizeBytes++;
      },
    ],
    [
      "unsafe size",
      (p) => {
        p.files[0]!.sizeBytes = Number.MAX_SAFE_INTEGER + 1;
      },
    ],
    [
      "inode",
      (p) => {
        p.files[0]!.sourceInode = "9";
      },
    ],
    [
      "invalid inode",
      (p) => {
        p.files[0]!.sourceInode = "";
      },
    ],
    [
      "invalid device",
      (p) => {
        p.files[0]!.sourceDevice = "unknown";
      },
    ],
    [
      "nonregular source",
      (p) => {
        p.files[0]!.sourceType = "symlink";
      },
    ],
    [
      "missing full digest",
      (p) => {
        delete p.files[0]!.sourceContentSha256;
      },
    ],
    [
      "invalid full digest",
      (p) => {
        p.files[0]!.sourceContentSha256 = "g".repeat(64);
      },
    ],
    [
      "changed full digest",
      (p) => {
        p.files[0]!.sourceContentSha256 = "c".repeat(64);
      },
    ],
    [
      "quick hash",
      (p) => {
        p.files[0]!.sourceQuickHash = "c".repeat(64);
      },
    ],
    [
      "invalid link count",
      (p) => {
        p.files[0]!.sourceLinkCount = 0;
      },
    ],
    [
      "unknown file field",
      (p) => {
        Object.assign(p.files[0]!, { targetReceipt: {} });
      },
    ],
    [
      "unknown plan field",
      (p) => {
        Object.assign(p, { resumeReviewedMoves: true });
      },
    ],
    [
      "preserve source move",
      (p) => {
        p.preserveSource = true;
      },
    ],
    [
      "reservation bypass",
      (p) => {
        p.requiredBytes = 5;
      },
    ],
    [
      "extra reservation",
      (p) => {
        p.volumeReservations = [{ deviceId: "1", volumeRoot: "/", bytes: 1 }];
      },
    ],
    [
      "invalid permissions",
      (p) => {
        p.permissions.mode = "invalid";
      },
    ],
    [
      "unexpected permission",
      (p) => {
        Object.assign(p.permissions, { owner: "root" });
      },
    ],
    [
      "overbound warnings",
      (p) => {
        p.warnings = Array(65).fill("warning");
      },
    ],
  ];
  it.each(planMutations)("refuses changed plan %s", (_name, mutate) => {
    const plan = makePlan();
    const current = evidence(plan);
    mutate(plan);
    current.journal.plan = JSON.stringify(plan);
    expect(() => assertUntouchedMusicImportPlan(current.journal.id, payload, current)).toThrow(
      MusicFulfillmentConflict
    );
  });

  const journalMutations: [string, (value: Evidence) => void][] = [
    [
      "row id",
      (v) => {
        v.journal.id = randomUUID();
      },
    ],
    [
      "executing",
      (v) => {
        v.journal.status = "executing";
      },
    ],
    [
      "completed",
      (v) => {
        v.journal.status = "completed";
      },
    ],
    [
      "invalidated",
      (v) => {
        v.journal.status = "invalidated";
      },
    ],
    [
      "completion date",
      (v) => {
        v.journal.completed_at = new Date().toISOString();
      },
    ],
    [
      "null count",
      (v) => {
        v.journal.op_count = null;
      },
    ],
    [
      "count mismatch",
      (v) => {
        v.journal.op_count = 1;
      },
    ],
    [
      "missing operation",
      (v) => {
        v.steps.pop();
        v.journal.op_count = v.steps.length;
      },
    ],
    [
      "extra operation",
      (v) => {
        v.steps.push({ ...v.steps[0]!, id: randomUUID() });
        v.journal.op_count = v.steps.length;
      },
    ],
    [
      "source path",
      (v) => {
        v.steps[1]!.source_path = "/other";
      },
    ],
    [
      "target path",
      (v) => {
        v.steps[1]!.target_path = "/other";
      },
    ],
    [
      "mkdir path",
      (v) => {
        v.steps[0]!.target_path = "/other";
      },
    ],
    [
      "kind",
      (v) => {
        v.steps[1]!.kind = "unlink";
      },
    ],
    [
      "sequence",
      (v) => {
        v.steps.reverse();
      },
    ],
    [
      "index",
      (v) => {
        v.steps[1]!.step_index = 0;
      },
    ],
    [
      "wrong plan",
      (v) => {
        v.steps[1]!.plan_id = randomUUID();
      },
    ],
    [
      "duplicate id",
      (v) => {
        v.steps[1]!.id = v.steps[0]!.id;
      },
    ],
    [
      "attempt",
      (v) => {
        v.steps[0]!.attempt = 1;
      },
    ],
    [
      "started",
      (v) => {
        v.steps[0]!.started_at = new Date().toISOString();
      },
    ],
    [
      "finished",
      (v) => {
        v.steps[0]!.finished_at = new Date().toISOString();
      },
    ],
    [
      "error",
      (v) => {
        v.steps[0]!.error = "failed";
      },
    ],
    [
      "state",
      (v) => {
        v.steps[0]!.state = "in_progress";
      },
    ],
    [
      "done",
      (v) => {
        v.steps[0]!.state = "done";
      },
    ],
    [
      "unknown operation field",
      (v) => {
        Object.assign(v.steps[0]!, { other: true });
      },
    ],
    [
      "malformed plan",
      (v) => {
        v.journal.plan = "{";
      },
    ],
    [
      "null plan",
      (v) => {
        v.journal.plan = "null";
      },
    ],
    [
      "oversized plan",
      (v) => {
        v.journal.plan = " ".repeat(8_000_001);
      },
    ],
    [
      "oversized expectation",
      (v) => {
        v.steps[0]!.expected = " ".repeat(64_001);
      },
    ],
  ];
  it.each(journalMutations)("refuses journal mutation %s", (_name, mutate) => {
    const current = evidence();
    const id = current.journal.id;
    mutate(current);
    expect(() => assertUntouchedMusicImportPlan(id, payload, current)).toThrow(
      MusicFulfillmentConflict
    );
  });

  it.each([
    "sizeBytes",
    "quickHash",
    "strategy",
    "sourceInode",
    "sourceDevice",
    "sourceType",
    "sourceContentSha256",
    "placeMode",
  ])("refuses missing or changed expected %s", (key) => {
    const current = evidence();
    const original = JSON.parse(current.steps[1]!.expected);
    current.steps[1]!.expected = JSON.stringify({ ...original, [key]: "changed" });
    expect(() => assertUntouchedMusicImportPlan(current.journal.id, payload, current)).toThrow(
      MusicFulfillmentConflict
    );
    delete original[key];
    current.steps[1]!.expected = JSON.stringify(original);
    expect(() => assertUntouchedMusicImportPlan(current.journal.id, payload, current)).toThrow(
      MusicFulfillmentConflict
    );
  });

  it.each(["{", "null", "[]", '{"targetReceipt":null}', '{"targetReceipt":{"sha256":"x"}}'])(
    "rejects malformed/receipt expected %s",
    (expected) => {
      const current = evidence();
      current.steps[1]!.expected = expected;
      expect(() => assertUntouchedMusicImportPlan(current.journal.id, payload, current)).toThrow(
        MusicFulfillmentConflict
      );
    }
  );

  it("rejects extra expectation fields even when all known fields match", () => {
    const current = evidence();
    current.steps[1]!.expected = JSON.stringify({
      ...JSON.parse(current.steps[1]!.expected),
      unexpected: true,
    });
    expect(() => assertUntouchedMusicImportPlan(current.journal.id, payload, current)).toThrow(
      MusicFulfillmentConflict
    );
  });
});

describe.each(await testDialects())("generated Music continuation proof [$name]", ({ create }) => {
  it("accepts a real planner/materialized/reader round trip without optional link count", async () => {
    const ctx = await create();
    const root = await mkdtemp(path.join(tmpdir(), "mediarr-continuation-proof-"));
    try {
      const source = path.join(root, "source.flac");
      const target = path.join(root, "library", "target.flac");
      await writeFile(source, "synthetic original-plan proof");
      const plan = await planImport({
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
      });
      plan.captureTargetIdentity = true;
      await new ImportExecutor(ctx.handle.db, { authorizeWrite: async () => null }).createPlan(
        plan
      );
      const current = await readMusicImportJournal(ctx.handle.db, plan.id);
      expect(() =>
        assertUntouchedMusicImportPlan(
          plan.id,
          { ...payload, source, fulfillment: { ...payload.fulfillment, file: target } },
          current
        )
      ).not.toThrow();
    } finally {
      await ctx.cleanup();
      await rm(root, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it } from "vitest";
import {
  approveDuplicateRepairPlan,
  buildDuplicateClusters,
  createDuplicateRepairPlan,
  revalidateDuplicateRepairPlan,
  type DuplicateCandidate,
} from "./duplicates.js";

const fingerprint = "ab".repeat(32);

function candidate(
  assetId: string,
  overrides: Partial<DuplicateCandidate> = {}
): DuplicateCandidate {
  return {
    assetId,
    path: "/library/" + assetId + ".mkv",
    integrityStatus: "healthy",
    fingerprint: {
      status: "available",
      algorithm: "pcm-s16le-mono-16000-sha256",
      value: fingerprint,
    },
    durationSeconds: 3_600,
    audioCodec: "flac",
    physicalFileId: "physical-" + assetId,
    owners: [{ ownerKind: "library", ownerRef: assetId }],
    source: {
      deviceId: "1",
      inode: "inode-" + assetId,
      sizeBytes: 1_000,
      mtimeMs: 1_000,
      quickHash: "quick-" + assetId,
    },
    ...overrides,
  };
}

describe("explainable duplicate clusters", () => {
  it("requires exact audio identity plus duration, codec and distinct physical bytes", () => {
    const result = buildDuplicateClusters([
      candidate("keep"),
      candidate("copy", { durationSeconds: 3_600.4, audioCodec: "FLAC" }),
      candidate("hardlink", {
        physicalFileId: "physical-keep",
        source: {
          deviceId: "1",
          inode: "inode-keep",
          sizeBytes: 1_000,
          mtimeMs: 1_000,
          quickHash: "quick-keep",
        },
      }),
    ]);

    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0]!.evidence).toMatchObject({
      audioCodec: "flac",
      distinctPhysicalFiles: 2,
    });
    expect(result.clusters[0]!.explanation.join(" ")).toMatch(/hardlinks.*never/i);
  });

  it("does not cluster a matching fingerprint when duration is not corroborated", () => {
    const result = buildDuplicateClusters([
      candidate("one"),
      candidate("two", { durationSeconds: 3_602 }),
    ]);
    expect(result.clusters).toEqual([]);
    expect(result.excluded).toEqual([
      { assetId: "one", reason: "no_corroborating_peer" },
      { assetId: "two", reason: "no_corroborating_peer" },
    ]);
  });

  it("excludes corrupt and unavailable fingerprint evidence", () => {
    const result = buildDuplicateClusters([
      candidate("corrupt", { integrityStatus: "corrupt" }),
      candidate("missing", {
        fingerprint: {
          status: "unavailable",
          algorithm: "pcm-s16le-mono-16000-sha256",
          value: null,
        },
      }),
    ]);
    expect(result.excluded).toEqual([
      { assetId: "corrupt", reason: "integrity_not_healthy" },
      { assetId: "missing", reason: "fingerprint_unavailable" },
    ]);
  });
});

describe("reviewed dry-run duplicate repair plans", () => {
  const cluster = buildDuplicateClusters([
    candidate("keep"),
    candidate("copy"),
    candidate("hardlink", {
      physicalFileId: "physical-keep",
      source: {
        deviceId: "1",
        inode: "inode-keep",
        sizeBytes: 1_000,
        mtimeMs: 1_000,
        quickHash: "quick-keep",
      },
    }),
  ]).clusters[0]!;

  it("never proposes byte removal for a hardlink alias and starts review-gated", () => {
    const plan = createDuplicateRepairPlan(cluster, "keep", () => new Date("2026-09-07T00:00:00Z"));
    expect(plan.mode).toBe("dry-run");
    expect(plan.review).toBeNull();
    expect(plan.actions.find((action) => action.assetId === "keep")!.kind).toBe("retain");
    expect(plan.actions.find((action) => action.assetId === "copy")!.kind).toBe(
      "review-for-recycle"
    );
    expect(plan.actions.find((action) => action.assetId === "hardlink")!.kind).toBe(
      "preserve-hardlink-alias"
    );
    expect(plan.actions.some((action) => (action.kind as string) === "delete")).toBe(false);
  });

  it("revalidates every source but remains blocked until explicit review", async () => {
    const plan = createDuplicateRepairPlan(cluster, "keep");
    const current = new Map(plan.actions.map((action) => [action.assetId, action.expected]));
    const seen: string[] = [];
    const result = await revalidateDuplicateRepairPlan(plan, async (assetId) => {
      seen.push(assetId);
      return current.get(assetId) ?? null;
    });
    expect(seen.sort()).toEqual(["copy", "hardlink", "keep"]);
    expect(result).toMatchObject({
      status: "review-required",
      readyForJournal: false,
      mismatches: [],
    });
  });

  it("allows only journal handoff after review and exact evidence revalidation", async () => {
    const plan = approveDuplicateRepairPlan(createDuplicateRepairPlan(cluster, "keep"), {
      reviewer: "operator",
      reviewedAt: "2026-09-07T01:00:00Z",
    });
    const current = new Map(plan.actions.map((action) => [action.assetId, action.expected]));
    const result = await revalidateDuplicateRepairPlan(
      plan,
      async (assetId) => current.get(assetId) ?? null
    );
    expect(result).toMatchObject({
      status: "ready-for-journal",
      readyForJournal: true,
      mismatches: [],
    });
    expect(result.explanation.join(" ")).toMatch(/never deletes/i);
  });

  it("fails closed when any source identity or evidence changes after review", async () => {
    const plan = approveDuplicateRepairPlan(createDuplicateRepairPlan(cluster, "keep"), {
      reviewer: "operator",
    });
    const current = new Map(plan.actions.map((action) => [action.assetId, action.expected]));
    current.set(
      "copy",
      candidate("copy", {
        source: {
          ...current.get("copy")!.source,
          inode: "replacement-inode",
          quickHash: "replacement-content",
        },
      })
    );

    const result = await revalidateDuplicateRepairPlan(
      plan,
      async (assetId) => current.get(assetId) ?? null
    );
    expect(result.status).toBe("stale");
    expect(result.readyForJournal).toBe(false);
    expect(result.mismatches).toEqual([
      { assetId: "copy", fields: ["source_inode", "source_quick_hash"] },
    ]);
  });
});

describe("legitimate variants are never consolidation candidates", () => {
  const plan = (a: DuplicateCandidate, b: DuplicateCandidate) => {
    const [cluster] = buildDuplicateClusters([a, b]).clusters;
    return createDuplicateRepairPlan(cluster!, a.assetId);
  };

  it.each([
    ["HD and UHD slots of one movie", ["movie:m1|slot:1080p"], ["movie:m1|slot:2160p"]],
    ["two editions of one movie", ["movie:m1|edition:theatrical"], ["movie:m1|edition:directors"]],
    [
      "two renditions of one track",
      ["track:t1|rendition:flac-cd"],
      ["track:t1|rendition:flac-hires"],
    ],
    ["two formats of one work", ["work:w1|edition:e1:epub"], ["work:w1|edition:e1:pdf"]],
  ])("preserves %s", (_name, left, right) => {
    const result = plan(candidate("a", { variants: left }), candidate("b", { variants: right }));
    expect(result.actions.find((action) => action.assetId === "b")).toMatchObject({
      kind: "preserve-variant",
    });
    expect(
      buildDuplicateClusters([
        candidate("a", { variants: left }),
        candidate("b", { variants: right }),
      ]).clusters[0]!.explanation.some((line) => line.includes("different variants"))
    ).toBe(true);
  });

  it.each([
    ["the same declared slot twice", ["movie:m1|slot:1080p"], ["movie:m1|slot:1080p"]],
    ["different titles", ["movie:m1|slot:1080p"], ["movie:m2|slot:1080p"]],
    ["one side undeclared", ["movie:m1|slot:1080p"], undefined],
  ])("still reviews %s as a possible duplicate", (_name, left, right) => {
    const result = plan(
      candidate("a", { variants: left }),
      candidate("b", right ? { variants: right } : {})
    );
    expect(result.actions.find((action) => action.assetId === "b")).toMatchObject({
      kind: "review-for-recycle",
    });
  });

  it("treats overlapping declarations of one title as the same variant", () => {
    const result = plan(
      candidate("a", { variants: ["movie:m1|slot:1080p", "movie:m1|slot:default"] }),
      candidate("b", { variants: ["movie:m1|slot:default"] })
    );
    expect(result.actions.find((action) => action.assetId === "b")?.kind).toBe(
      "review-for-recycle"
    );
  });
});

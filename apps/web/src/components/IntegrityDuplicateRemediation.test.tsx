import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type * as ReactModule from "react";

const harness = vi.hoisted(() => ({
  remediations: [] as unknown[],
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof ReactModule>()),
}));
vi.mock("../lib/api.js", () => ({ api: vi.fn() }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    isPending: false,
    isError: false,
    data: { remediations: harness.remediations },
    refetch: vi.fn(),
  }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import {
  IntegrityDuplicateRemediation,
  type DuplicateRemediationPlanContext,
} from "./IntegrityDuplicateRemediation.js";

type Element = ReactElement<Record<string, unknown>>;
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  return text((node as Element).props.children);
}

const plan: DuplicateRemediationPlanContext = {
  id: "33333333-3333-4333-8333-333333333333",
  status: "ready_for_journal",
  canonicalAssetId: "11111111-1111-4111-8111-111111111111",
  actions: [
    {
      assetId: "11111111-1111-4111-8111-111111111111",
      relativePath: "Artist/Album/01.flac",
      locationAvailable: true,
      kind: "retain",
      sizeBytes: 1024,
    },
    {
      assetId: "22222222-2222-4222-8222-222222222222",
      relativePath: "Artist/Album/01 copy.flac",
      locationAvailable: true,
      kind: "review-for-recycle",
      sizeBytes: 1024,
    },
  ],
};

beforeEach(() => {
  harness.remediations = [];
});

describe("IntegrityDuplicateRemediation", () => {
  it("explains the stronger byte proof and offers preparation for a ready review", () => {
    const tree = elements(IntegrityDuplicateRemediation({ plan, observe: false }));
    const rendered = text(tree[0]);
    expect(rendered).toContain("complete files");
    expect(rendered).toContain("non-byte-identical match is refused");
    expect(rendered).toContain("Verify full bytes & prepare");
    expect(rendered).toContain("Artist/Album/01 copy.flac");
  });

  it("keeps planning available in Observe while byte execution remains suppressed", () => {
    const tree = elements(IntegrityDuplicateRemediation({ plan, observe: true }));
    const prepareButton = tree.find((element) => text(element) === "Verify full bytes & prepare");
    expect(prepareButton?.props.disabled).toBe(false);
    expect(text(tree[0])).toContain("Observe allows complete-file verification");
  });

  it("disables alias placement in Observe after a plan has been prepared", () => {
    harness.remediations = [
      {
        id: "44444444-4444-4444-8444-444444444444",
        parentPlanId: plan.id,
        duplicateAssetId: "22222222-2222-4222-8222-222222222222",
        revision: "a".repeat(64),
        status: "planned",
        phase: "planned",
        sizeBytes: 1024,
        retainedBytes: 0,
        reclaimedBytes: 0,
        executable: true,
        reason: null,
      },
    ];
    const tree = elements(IntegrityDuplicateRemediation({ plan, observe: true }));
    const executeButton = tree.find(
      (element) => text(element) === "Place recoverable hardlink alias"
    );
    expect(executeButton?.props.disabled).toBe(true);
    expect(text(tree[0])).toContain("Leave Observe before applying this reviewed plan");
  });

  it("requires a separate finalization after recoverable alias placement", () => {
    harness.remediations = [
      {
        id: "44444444-4444-4444-8444-444444444444",
        parentPlanId: plan.id,
        duplicateAssetId: "22222222-2222-4222-8222-222222222222",
        revision: "a".repeat(64),
        status: "completed",
        phase: "placed_backup_retained",
        sizeBytes: 1024,
        retainedBytes: 1024,
        reclaimedBytes: 0,
        executable: true,
        reason: null,
      },
    ];
    const tree = elements(IntegrityDuplicateRemediation({ plan, observe: false }));
    const rendered = text(tree[0]);
    expect(rendered).toContain("original duplicate remains retained as a recoverable backup");
    expect(rendered).toContain("Finalize & reclaim");
    expect(rendered).not.toContain("Finalized safely");
  });
});

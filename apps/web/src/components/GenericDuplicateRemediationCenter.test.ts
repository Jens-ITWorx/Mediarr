import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  observe: true,
  role: "admin",
  candidates: {
    candidates: [
      {
        id: "candidate-ready",
        libraryRootId: "library:movies",
        domain: "movie",
        relativePath: "Fixture (2026)/Fixture.mkv",
        sizeBytes: 1_048_576,
        wasteBytes: 1_048_576,
        ready: true,
        blockers: [],
      },
      {
        id: "candidate-blocked",
        libraryRootId: "library:movies",
        domain: "movie",
        relativePath: "Fixture (2026)/Blocked.mkv",
        sizeBytes: 2_048,
        wasteBytes: 2_048,
        ready: false,
        blockers: ["library-root-read-only"],
      },
    ],
    truncated: false,
  },
  remediations: {
    remediations: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        candidateId: "candidate-planned",
        revision: "a".repeat(64),
        status: "planned",
        phase: "planned",
        sizeBytes: 1_048_576,
        retainedBytes: 0,
        reclaimedBytes: 0,
        executable: true,
        reason: null,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        candidateId: "candidate-gone",
        revision: "b".repeat(64),
        status: "completed",
        phase: "placed_backup_retained",
        sizeBytes: 4_096,
        retainedBytes: 4_096,
        reclaimedBytes: 0,
        executable: true,
        reason: null,
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        candidateId: "candidate-finalized",
        revision: "c".repeat(64),
        status: "completed",
        phase: "finalized",
        sizeBytes: 8_192,
        retainedBytes: 0,
        reclaimedBytes: 8_192,
        executable: true,
        reason: null,
      },
    ],
  },
}));

vi.mock("../auth.js", () => ({
  useSession: () => ({
    isPending: false,
    isError: false,
    data: { user: { role: harness.role } },
    refetch: vi.fn(),
  }),
}));
vi.mock("../lib/api.js", () => ({ api: vi.fn() }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => {
    const data =
      queryKey[0] === "operations-observe"
        ? { observe: harness.observe }
        : queryKey[0] === "integrity-generic-duplicate-candidates"
          ? harness.candidates
          : harness.remediations;
    return {
      isSuccess: true,
      isPending: false,
      isError: false,
      data,
      refetch: vi.fn(),
    };
  },
  useMutation: () => ({
    mutate: vi.fn(),
    isPending: false,
    isError: false,
    variables: undefined,
    error: null,
  }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import { GenericDuplicateRemediationCenter } from "./GenericDuplicateRemediationCenter.js";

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

function button(tree: Element[], label: string): Element | undefined {
  return tree.find((element) => text(element) === label);
}

beforeEach(() => {
  harness.observe = true;
  harness.role = "admin";
});

describe("generic duplicate-copy remediation center", () => {
  it("shows only safe library evidence and keeps preparation available in Observe", () => {
    const tree = elements(GenericDuplicateRemediationCenter());
    const rendered = text(tree[0]);

    expect(rendered).toContain("Exact-byte duplicate repair");
    expect(rendered).toContain("movie · Fixture (2026)/Fixture.mkv");
    expect(rendered).toContain("Library root is read-only");
    expect(rendered).not.toContain("torrent hash");
    expect(rendered).not.toContain("C:\\downloads");
    expect(button(tree, "Verify full bytes & prepare")?.props.disabled).toBe(false);
  });

  it("disables media mutations in Observe and separates retained from reclaimed bytes", () => {
    const tree = elements(GenericDuplicateRemediationCenter());
    const rendered = text(tree[0]);

    expect(button(tree, "Place recoverable hardlink alias")?.props.disabled).toBe(true);
    const finalize = tree.find(
      (element) => text(element).startsWith("Finalize & reclaim") && "disabled" in element.props
    );
    expect(finalize?.props.disabled).toBe(true);
    expect(rendered).toMatch(/4[.,]1\s?kB retained as a recoverable backup/);
    expect(rendered).toMatch(/8[.,]2\s?kB reclaimed after finalization/);
    expect(rendered).toContain("Observe allows full-byte verification and plan preparation");
  });

  it("does not expose the operator surface to non-administrators", () => {
    harness.role = "user";
    expect(GenericDuplicateRemediationCenter()).toBeNull();
  });
});

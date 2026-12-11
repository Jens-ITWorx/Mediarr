import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { Link } from "@tanstack/react-router";
import type * as ReactModule from "react";

interface IntegrityReportFixture {
  scannedAt?: string | null;
  filesOnDisk?: number;
  markedMissing?: number;
  unknownFileCount?: number;
  potentialDuplicateCopyCount?: number;
  potentialDuplicateCopyWasteBytes?: number;
  potentialDuplicateCopies?: {
    rootId: string;
    domain: string | null;
    relativePath: string;
    suspectedCopies: number;
    wasteBytes: number;
  }[];
  potentialDuplicateCopiesTruncated?: boolean;
  corruptionEvidence?: {
    sampleLimit: number;
    sampledAssetCount: number;
    sampleTruncated: boolean;
    nextCursor?: string | null;
    findingCount: number;
    reviewableCount: number;
    staleCount: number;
    unavailableCount: number;
    findings: {
      assetId: string;
      rootId?: string;
      domain?: string;
      relativePath?: string;
      status: "reviewable" | "stale" | "unavailable";
      reviewable: boolean;
      unavailableReason?:
        "unregistered_root" | "root_unavailable" | "source_unavailable" | "path_not_contained";
    }[];
    findingsTruncated: boolean;
  };
}

const harness = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  reportRequests: [] as string[],
  integrityQueryFn: null as (() => Promise<unknown>) | null,
  observe: false,
  role: "admin",
  report: {
    scannedAt: "2026-09-14T12:00:00.000Z",
    filesOnDisk: 2,
    markedMissing: 0,
    unknownFileCount: 0,
    potentialDuplicateCopyCount: 1,
    potentialDuplicateCopyWasteBytes: 1_024,
    potentialDuplicateCopies: [
      {
        rootId: "movie-root",
        domain: "movie",
        relativePath: "Integrity Fixture (2026)/same-name.mkv",
        suspectedCopies: 1,
        wasteBytes: 1_024,
      },
    ],
    potentialDuplicateCopiesTruncated: false,
    corruptionEvidence: {
      sampleLimit: 250,
      sampledAssetCount: 0,
      sampleTruncated: false,
      findingCount: 0,
      reviewableCount: 0,
      staleCount: 0,
      unavailableCount: 0,
      findings: [],
      findingsTruncated: false,
    },
  } as IntegrityReportFixture,
  audioEvidence: {
    clusters: [] as unknown[],
    clusterCount: 0,
    clustersTruncated: false,
    candidateCount: 0,
    excludedCandidateCount: 0,
    truncatedInput: false,
  },
  duplicatePlans: { plans: [] as unknown[] },
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof ReactModule>()),
  useState(initial: unknown) {
    const index = harness.cursor++;
    if (!(index in harness.states)) harness.states[index] = initial;
    const setState = (value: unknown) => {
      harness.states[index] =
        typeof value === "function"
          ? (value as (current: unknown) => unknown)(harness.states[index])
          : value;
    };
    return [harness.states[index], setState];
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
vi.mock("../lib/api.js", () => ({
  api: vi.fn((request: string) => {
    harness.reportRequests.push(request);
    return Promise.resolve(harness.report);
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({
    queryKey,
    queryFn,
  }: {
    queryKey: (string | null)[];
    queryFn?: () => Promise<unknown>;
  }) => {
    if (queryKey[0] === "operations-observe")
      return {
        isSuccess: true,
        isPending: false,
        isError: false,
        data: { observe: harness.observe },
        refetch: vi.fn(),
      };
    if (queryKey[0] === "integrity-report") {
      harness.integrityQueryFn = queryFn ?? null;
      return {
        isSuccess: true,
        isPending: false,
        isError: false,
        isFetching: false,
        data: harness.report,
        refetch: vi.fn(),
      };
    }
    if (queryKey[0] === "integrity-audio-duplicates")
      return {
        isSuccess: true,
        isPending: false,
        isError: false,
        data: harness.audioEvidence,
        refetch: vi.fn(),
      };
    if (queryKey[0] === "integrity-audio-duplicate-plans")
      return {
        isSuccess: true,
        isPending: false,
        isError: false,
        data: harness.duplicatePlans,
        refetch: vi.fn(),
      };
    return {
      isSuccess: true,
      isPending: false,
      isError: false,
      data: { conflicts: [] },
      refetch: vi.fn(),
    };
  },
  useMutation: () => ({ mutate: vi.fn(), isPending: false, isError: false, data: undefined }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import { ExactAudioDuplicateEvidence, IntegrityStudio } from "./StudioPage.js";
import { GenericDuplicateRemediationCenter } from "../components/GenericDuplicateRemediationCenter.js";

type Element = ReactElement<Record<string, unknown>>;
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
function render() {
  harness.cursor = 0;
  return elements(IntegrityStudio());
}
function renderAudioEvidence() {
  harness.cursor = 0;
  return elements(ExactAudioDuplicateEvidence({ isAdmin: true }));
}
function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  return text((node as Element).props.children);
}

beforeEach(() => {
  harness.states = [];
  harness.reportRequests = [];
  harness.integrityQueryFn = null;
  harness.observe = false;
  harness.role = "admin";
  harness.report = {
    scannedAt: "2026-09-14T12:00:00.000Z",
    filesOnDisk: 2,
    markedMissing: 0,
    unknownFileCount: 0,
    potentialDuplicateCopyCount: 1,
    potentialDuplicateCopyWasteBytes: 1_024,
    potentialDuplicateCopies: [
      {
        rootId: "movie-root",
        domain: "movie",
        relativePath: "Integrity Fixture (2026)/same-name.mkv",
        suspectedCopies: 1,
        wasteBytes: 1_024,
      },
    ],
    potentialDuplicateCopiesTruncated: false,
    corruptionEvidence: {
      sampleLimit: 250,
      sampledAssetCount: 0,
      sampleTruncated: false,
      findingCount: 0,
      reviewableCount: 0,
      staleCount: 0,
      unavailableCount: 0,
      findings: [],
      findingsTruncated: false,
    },
  };
  harness.audioEvidence = {
    clusters: [],
    clusterCount: 0,
    clustersTruncated: false,
    candidateCount: 0,
    excludedCandidateCount: 0,
    truncatedInput: false,
  };
  harness.duplicatePlans = { plans: [] };
});

describe("Integrity Studio physical ownership review", () => {
  it("explains the bounded review signal, preserves a root-relative path and links to the next operator surface", () => {
    const tree = render();
    const serialized = JSON.stringify(tree);
    const rendered = text(tree[0]);
    expect(rendered).toContain("potential duplicate copy need review");
    expect(rendered).toContain("movie · Integrity Fixture (2026)/same-name.mkv");
    expect(rendered).toContain(
      "Mediarr will not relink, remove, or change either file automatically"
    );
    expect(serialized).not.toContain("C:\\private");
    const downloadLink = tree.find(
      (element) => element.type === Link && element.props.to === "/downloads"
    );
    expect(downloadLink?.props.children).toBe("Review download state");
    const relativePath = tree.find(
      (element) => element.props.className === "min-w-0 break-all font-mono text-meta text-ink-2"
    );
    expect(relativePath).toBeDefined();
    expect(tree.some((element) => element.type === GenericDuplicateRemediationCenter)).toBe(true);
  });

  it("does not create an empty physical-ownership warning when the report has no safe evidence", () => {
    harness.report = {
      scannedAt: "2026-09-14T12:00:00.000Z",
      filesOnDisk: 0,
      markedMissing: 0,
      unknownFileCount: 0,
      potentialDuplicateCopyCount: 0,
      potentialDuplicateCopyWasteBytes: 0,
      potentialDuplicateCopies: [],
      potentialDuplicateCopiesTruncated: false,
    };
    const tree = render();
    expect(text(tree[0])).not.toContain("potential duplicate copy need review");
  });

  it("renders fresh, stale, and unavailable corruption evidence without exposing stored diagnostics", () => {
    harness.report = {
      scannedAt: "2026-09-14T12:00:00.000Z",
      filesOnDisk: 4,
      markedMissing: 0,
      unknownFileCount: 0,
      potentialDuplicateCopyCount: 0,
      potentialDuplicateCopyWasteBytes: 0,
      potentialDuplicateCopies: [],
      potentialDuplicateCopiesTruncated: false,
      corruptionEvidence: {
        sampleLimit: 250,
        sampledAssetCount: 3,
        sampleTruncated: false,
        findingCount: 3,
        reviewableCount: 1,
        staleCount: 1,
        unavailableCount: 1,
        findings: [
          {
            assetId: "11111111-1111-4111-8111-111111111111",
            rootId: "library:movie",
            domain: "movie",
            relativePath: "Corruption Fixture/fresh.mkv",
            status: "reviewable",
            reviewable: true,
          },
          {
            assetId: "22222222-2222-4222-8222-222222222222",
            rootId: "library:movie",
            domain: "movie",
            relativePath: "Corruption Fixture/stale.mkv",
            status: "stale",
            reviewable: false,
          },
          {
            assetId: "33333333-3333-4333-8333-333333333333",
            status: "unavailable",
            reviewable: false,
            unavailableReason: "unregistered_root",
          },
        ],
        findingsTruncated: false,
      },
    };
    const tree = render();
    const rendered = text(tree[0]);
    const serialized = JSON.stringify(tree);
    expect(rendered).toContain("Full-decode corruption evidence");
    expect(rendered).toContain("1 fresh finding needs review");
    expect(rendered).toContain("1 stale");
    expect(rendered).toContain("1 unavailable");
    expect(rendered).toContain("movie · Corruption Fixture/fresh.mkv");
    expect(rendered).toContain("stale");
    expect(rendered).toContain("Outside a registered library root");
    expect(serialized).not.toContain("C:\\private");
    expect(serialized).not.toContain("/private/media");
    expect(serialized).not.toContain("raw ffmpeg diagnostics");
    expect(serialized).not.toContain("apiKey");
  });

  it("explains capped corruption lists and renders an explicit empty state", () => {
    harness.report = {
      scannedAt: "2026-09-14T12:00:00.000Z",
      filesOnDisk: 0,
      markedMissing: 0,
      unknownFileCount: 0,
      potentialDuplicateCopyCount: 0,
      potentialDuplicateCopyWasteBytes: 0,
      potentialDuplicateCopies: [],
      potentialDuplicateCopiesTruncated: false,
      corruptionEvidence: {
        sampleLimit: 250,
        sampledAssetCount: 250,
        sampleTruncated: true,
        nextCursor: "44444444-4444-4444-8444-444444444444",
        findingCount: 101,
        reviewableCount: 0,
        staleCount: 101,
        unavailableCount: 0,
        findings: Array.from({ length: 50 }, (_, index) => ({
          assetId: `asset-${index}`,
          rootId: "library:movie",
          domain: "movie",
          relativePath: `stale-${index}.mkv`,
          status: "stale",
          reviewable: false,
        })),
        findingsTruncated: true,
      },
    };
    const boundedText = text(render()[0]);
    expect(boundedText).toContain("Page 1 · 250 file records checked");
    expect(boundedText).toContain("Showing 50 of 101 corruption findings");
    expect(boundedText).toContain("Additional findings are omitted from this bounded view.");
    expect(boundedText).toContain(
      "More file records remain. Up to 250 records were rechecked on this page."
    );
    expect(boundedText).toContain("Next page");

    harness.report.corruptionEvidence = {
      sampleLimit: 250,
      sampledAssetCount: 0,
      sampleTruncated: false,
      nextCursor: null,
      findingCount: 0,
      reviewableCount: 0,
      staleCount: 0,
      unavailableCount: 0,
      findings: [],
      findingsTruncated: false,
    };
    expect(text(render()[0])).toContain(
      "No persisted full-decode corruption evidence needs review."
    );
  });

  it("navigates corruption evidence by opaque cursor and reports empty results per page", async () => {
    const cursor = "44444444-4444-4444-8444-444444444444";
    harness.report.corruptionEvidence = {
      sampleLimit: 250,
      sampledAssetCount: 250,
      sampleTruncated: true,
      nextCursor: cursor,
      findingCount: 0,
      reviewableCount: 0,
      staleCount: 0,
      unavailableCount: 0,
      findings: [],
      findingsTruncated: false,
    };

    const firstPage = render();
    expect(text(firstPage[0])).toContain(
      "No persisted full-decode corruption evidence was found on this page."
    );
    const next = firstPage.find(
      (element) =>
        text(element.props.children) === "Next page" && typeof element.props.onClick === "function"
    );
    expect(next).toBeDefined();
    (next!.props.onClick as () => void)();

    const secondPage = render();
    expect(text(secondPage[0])).toContain("Page 2 · 250 file records checked");
    expect(text(secondPage[0])).toContain("Previous page");
    await harness.integrityQueryFn?.();
    expect(harness.reportRequests.at(-1)).toBe(
      `/library/integrity/report?corruptionAfterAssetId=${encodeURIComponent(cursor)}`
    );

    const previous = secondPage.find(
      (element) =>
        text(element.props.children) === "Previous page" &&
        typeof element.props.onClick === "function"
    );
    expect(previous).toBeDefined();
    (previous!.props.onClick as () => void)();
    expect(text(render()[0])).toContain("Page 1 · 250 file records checked");
  });

  it("does not render corruption asset details to non-administrators", () => {
    harness.role = "user";
    harness.report.corruptionEvidence = {
      sampleLimit: 250,
      sampledAssetCount: 1,
      sampleTruncated: false,
      nextCursor: "44444444-4444-4444-8444-444444444444",
      findingCount: 1,
      reviewableCount: 1,
      staleCount: 0,
      unavailableCount: 0,
      findings: [
        {
          assetId: "11111111-1111-4111-8111-111111111111",
          domain: "movie",
          relativePath: "private/review.mkv",
          status: "reviewable",
          reviewable: true,
        },
      ],
      findingsTruncated: false,
    };
    const rendered = text(render()[0]);
    expect(rendered).not.toContain("private/review.mkv");
    expect(rendered).not.toContain("Next page");
  });

  it("renders corroborated audio evidence and review-only plans without raw paths or fingerprints", () => {
    harness.audioEvidence = {
      clusters: [
        {
          id: "exact-audio:deadbeef",
          candidateCount: 2,
          distinctPhysicalFiles: 2,
          audioCodec: "flac",
          minDurationSeconds: 120,
          maxDurationSeconds: 120,
          durationSpreadSeconds: 0,
          ownerKinds: ["library"],
          truncated: false,
          candidates: [
            {
              assetId: "11111111-1111-4111-8111-111111111111",
              rootId: "library:music",
              domain: "music",
              relativePath: "Artist/Album/01 - Fixture.flac",
              sizeBytes: 1024,
              ownerKinds: ["library"],
            },
            {
              assetId: "22222222-2222-4222-8222-222222222222",
              rootId: "library:music",
              domain: "music",
              relativePath: "Artist/Album/01 - Fixture copy.flac",
              sizeBytes: 1024,
              ownerKinds: ["library"],
            },
          ],
        },
      ],
      clusterCount: 1,
      clustersTruncated: false,
      candidateCount: 2,
      excludedCandidateCount: 0,
      truncatedInput: false,
    };
    harness.duplicatePlans = {
      plans: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          status: "approved",
          createdAt: "2026-09-14T12:00:00.000Z",
          reviewedAt: "2026-09-14T12:01:00.000Z",
          lastRevalidatedAt: "2026-09-14T12:01:00.000Z",
          canonicalAssetId: "11111111-1111-4111-8111-111111111111",
          actions: [
            {
              assetId: "11111111-1111-4111-8111-111111111111",
              rootId: "library:music",
              domain: "music",
              relativePath: "Artist/Album/01 - Fixture.flac",
              locationAvailable: true,
              kind: "retain",
              reason: "Operator-selected canonical asset; always retained.",
              sizeBytes: 1024,
              ownerKinds: ["library"],
            },
          ],
          revalidation: null,
        },
      ],
    };
    const tree = renderAudioEvidence();
    const rendered = text(tree[0]);
    expect(rendered).toContain("Corroborated audio matches");
    expect(rendered).toContain("Artist/Album/01 - Fixture.flac");
    expect(rendered).toContain("Create review-only plan");
    expect(rendered).toContain("Reviewed — revalidate");
    expect(rendered).toContain("Revalidate plan");
    expect(rendered).not.toContain("delete");
    expect(JSON.stringify(tree)).not.toContain("C:\\private");
    const wrappedPaths = tree.filter(
      (element) => element.props.className === "block break-all font-mono text-meta text-ink-2"
    );
    expect(wrappedPaths.length).toBeGreaterThan(0);
  });
});

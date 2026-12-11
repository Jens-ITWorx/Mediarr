import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ReadinessPreflight, type RestoreRebuildPreflight } from "./VideoRecoveryPage.js";

type Element = ReactElement<Record<string, unknown>>;

function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}

const empty: RestoreRebuildPreflight = {
  roots: [],
  categories: {
    actionableExistingBinding: {
      count: 0,
      total: 0,
      reviewRequired: 0,
      evaluation: { sourceAssets: 0, evaluatedAssets: 0, limit: 5000, truncated: false },
    },
    reviewOnlyUnregistered: {
      count: 0,
      stale: 0,
      scannedAt: null,
      evaluation: {
        observedUniquePaths: 0,
        evaluatedCandidates: 0,
        limit: 500,
        truncated: false,
      },
    },
    representationGaps: {
      count: 0,
      truncated: false,
      byDomain: {},
      byKind: {},
    },
    unsupportedOrUnavailableRoots: {
      count: 0,
      unavailableRoots: 0,
      unsupportedRoots: 0,
    },
  },
  handoffs: {
    repairs: "/workbench#workbench-repairs",
    representationGaps: "/workbench#workbench-representation-gaps",
    unregisteredMedia: "/workbench#workbench-unregistered-media",
    integrity: "/studio#studio-integrity",
  },
};

function markup(props: Parameters<typeof ReadinessPreflight>[0]): string {
  return renderToStaticMarkup(createElement(ReadinessPreflight, props));
}

describe("Restore/Rebuild readiness preflight", () => {
  it("shows the exact approved title and loading state", () => {
    const html = markup({ data: undefined, pending: true, error: null, onRetry: vi.fn() });
    expect(html).toContain("Readiness preflight");
    expect(html).toContain("Checking readiness");
    expect(html).not.toContain("Restore / Rebuild readiness");
  });

  it("invokes retry from the error state", () => {
    const onRetry = vi.fn();
    const tree = elements(
      ReadinessPreflight({
        data: undefined,
        pending: false,
        error: new Error("offline"),
        onRetry,
      })
    );
    const retry = tree.find((element) => element.props.children === "Retry");
    expect(retry).toBeDefined();
    (retry!.props.onClick as () => void)();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("renders the empty state without inventing evidence", () => {
    const html = markup({ data: empty, pending: false, error: null, onRetry: vi.fn() });
    expect(html).toContain("No Restore / Rebuild evidence yet");
    expect(html).not.toContain("Review repairs");
  });

  it("renders mixed counts, stale exclusions, root classes and all handoffs", () => {
    const data = {
      ...empty,
      roots: [
        { id: "library:movie", domain: "movie", status: "available" as const },
        { id: "library:series", domain: "series", status: "unavailable" as const },
        { id: "library:photo", domain: "photo", status: "unsupported" as const },
      ],
      categories: {
        actionableExistingBinding: {
          count: 2,
          total: 3,
          reviewRequired: 1,
          evaluation: { sourceAssets: 3, evaluatedAssets: 3, limit: 5000, truncated: false },
        },
        reviewOnlyUnregistered: {
          count: 4,
          stale: 2,
          scannedAt: "2026-09-20T00:00:00.000Z",
          evaluation: {
            observedUniquePaths: 6,
            evaluatedCandidates: 6,
            limit: 500,
            truncated: false,
          },
        },
        representationGaps: {
          count: 3,
          truncated: true,
          byDomain: { movie: 1, series: 2 },
          byKind: { stale_asset: 3 },
        },
        unsupportedOrUnavailableRoots: {
          count: 2,
          unavailableRoots: 1,
          unsupportedRoots: 1,
        },
      },
    };
    const html = markup({ data, pending: false, error: null, onRetry: vi.fn() });
    expect(html).toContain("2 ready");
    expect(html).toContain("1 review");
    expect(html).toContain("4 review");
    expect(html).toContain("2 stale excluded");
    expect(html).toContain("3 contradictions");
    expect(html).toContain("bounded");
    expect(html).toContain("1 unavailable");
    expect(html).toContain("1 unsupported");
    expect(html).toContain('href="/workbench#workbench-repairs"');
    expect(html).toContain('href="/workbench#workbench-representation-gaps"');
    expect(html).toContain('href="/workbench#workbench-unregistered-media"');
    expect(html).toContain('href="/studio#studio-integrity"');
  });

  it("discloses bounded repair and Integrity evidence", () => {
    const data = {
      ...empty,
      categories: {
        ...empty.categories,
        actionableExistingBinding: {
          ...empty.categories.actionableExistingBinding,
          evaluation: {
            sourceAssets: 5001,
            evaluatedAssets: 5000,
            limit: 5000,
            truncated: true,
          },
        },
        reviewOnlyUnregistered: {
          ...empty.categories.reviewOnlyUnregistered,
          evaluation: {
            observedUniquePaths: 501,
            evaluatedCandidates: 500,
            limit: 500,
            truncated: true,
          },
        },
      },
    };
    const html = markup({ data, pending: false, error: null, onRetry: vi.fn() });
    expect(html).toContain("Repair evidence is bounded to 5,000 of 5,001 assets");
    expect(html).toContain("Integrity evidence is bounded to 500 of 501 unique paths");
  });
});

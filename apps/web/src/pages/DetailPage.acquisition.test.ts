import { statusLabel } from "../lib/status-catalog.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  AcquisitionEvidence,
  isClientAcceptedStatus,
  TransferActivitySection,
  transferStatusTone,
} from "./DetailPage.js";

const resourceRef = "movie:fixture-1";

function renderEvidence(downloads: Record<string, unknown>[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(["attempts", resourceRef], { attempts: [] });
  client.setQueryData(["decisions", resourceRef], {
    decisions: [
      {
        id: "decision-1",
        winnerTitle: "Decision candidate",
        decidedAt: "2026-09-25T10:00:00.000Z",
        candidates: [],
      },
    ],
    soulseekCandidates: [],
  });
  client.setQueryData(["downloads", resourceRef], { downloads });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(AcquisitionEvidence, { resourceRef })
    )
  );
}

describe("detail acquisition evidence", () => {
  it("shows decision selection separately from newest-first transfer records and marks accepted statuses", () => {
    const html = renderEvidence([
      {
        id: "older",
        title: "Older transfer",
        status: "failed",
        progress: null,
        failureReason: "request failed at https://indexer.example/api?apikey=fixture-secret",
        grabbedAt: "2026-09-24T10:00:00.000Z",
        completedAt: null,
      },
      ...["sent", "downloading", "completed", "imported"].map((status, index) => ({
        id: status,
        title: `${status} transfer`,
        status,
        progress: null,
        failureReason: null,
        grabbedAt: `2026-09-25T0${index + 1}:00:00.000Z`,
        completedAt: null,
      })),
      ...[
        "pending",
        "dispatching",
        "unknown",
        "dispatch_unknown",
        "reconciliation_required",
        "abandoned",
      ].map((status, index) => ({
        id: status,
        title: `${status} transfer`,
        status,
        progress: null,
        failureReason: null,
        grabbedAt: new Date(Date.UTC(2026, 8, 25, index + 5)).toISOString(),
        completedAt: null,
      })),
    ]);

    expect(html).toContain("Transfer activity");
    expect(html).toContain("selected");
    expect(html).not.toContain("grabbed</span>");
    expect(html).toMatch(/class="[^"]*text-info[^"]*"[^>]*>[\s\S]*?selected<\/span>/);
    expect(html.match(/client accepted/g)).toHaveLength(4);
    for (const status of [
      "sent",
      "downloading",
      "completed",
      "imported",
      "pending",
      "dispatching",
      "unknown",
      "dispatch_unknown",
      "reconciliation_required",
      "abandoned",
      "failed",
    ]) {
      expect(html).toContain(statusLabel(status));
    }
    expect(html.indexOf("unknown transfer")).toBeLessThan(html.indexOf("imported transfer"));
    expect(html.indexOf("imported transfer")).toBeLessThan(html.indexOf("Older transfer"));
    expect(html).not.toContain("fixture-secret");
    expect(html).not.toContain("indexer.example");
    expect(html).toContain("Decision snapshots above are independent records");
    for (const status of [
      "pending",
      "dispatching",
      "unknown",
      "dispatch_unknown",
      "reconciliation_required",
      "abandoned",
      "failed",
    ]) {
      expect(isClientAcceptedStatus(status)).toBe(false);
    }
    expect(transferStatusTone("dispatch_unknown")).toBe("warning");
    expect(transferStatusTone("reconciliation_required")).toBe("warning");
    expect(transferStatusTone("abandoned")).toBe("blocked");
  });

  it("renders loading, empty, and retryable transfer errors distinctly", () => {
    const onRetry = vi.fn();
    const loading = renderToStaticMarkup(
      createElement(TransferActivitySection, {
        downloads: [],
        isPending: true,
        isError: false,
        error: null,
        onRetry,
      })
    );
    const empty = renderToStaticMarkup(
      createElement(TransferActivitySection, {
        downloads: [],
        isPending: false,
        isError: false,
        error: null,
        onRetry,
      })
    );
    const failed = renderToStaticMarkup(
      createElement(TransferActivitySection, {
        downloads: [],
        isPending: false,
        isError: true,
        error: new Error("transfer service unavailable"),
        onRetry,
      })
    );

    expect(loading).toContain("Loading");
    expect(loading).not.toContain("No transfer records");
    expect(empty).toContain("No transfer records");
    expect(failed).toContain("transfer service unavailable");
    expect(failed).toContain("Retry");
  });
});

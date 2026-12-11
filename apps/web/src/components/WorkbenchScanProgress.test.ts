import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { WorkbenchScanProgress } from "./WorkbenchScanProgress.js";
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: ReactNode }) => createElement("span", null, children) }));
const id = "11111111-1111-4111-8111-111111111111";
function view(status: string, error = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: false } });
  const key = ["workbench-scan", "actor", false, "admin", id];
  qc.setQueryData(key, { jobId: id, status, scanned: 1, remaining: 2, incomplete: true, stoppedReason: "budget", candidates: [] });
  if (error) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("Scan unavailable") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(WorkbenchScanProgress, { jobId: id, scope: ["actor", false], reviewGeneration: () => 0, onJobId: vi.fn(), onResults: vi.fn(), onForget: vi.fn() }))); }
  finally { qc.clear(); }
}
it("shows real durable progress and cancellation without preloading an import plan", () => {
  const html = view("running");
  expect(html).toContain('<progress');
  expect(html).toContain('value="1"');
  expect(html).toContain('max="3"');
  expect(html).toContain("Cancel analysis");
  expect(html).not.toContain("Recheck and load analysis results");
  expect(html).not.toContain("Execute");
});
it("offers explicit fresh results after a partial stop and hides cached progress after a failed read", () => {
  const stopped = view("failed");
  expect(stopped).toContain("result budget");
  expect(stopped).toContain("Recheck and load analysis results");
  expect(stopped).toContain("Analyze selection again");
  const failed = view("running", true);
  expect(failed).not.toContain("<progress");
  expect(failed).not.toContain("Cancel analysis");
  expect(failed).toContain("Retry");
});

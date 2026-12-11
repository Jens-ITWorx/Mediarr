import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { PushJobRetryPrompt } from "./PushJobRetryPrompt.js";
vi.mock("./WorkspaceDialog.js", () => ({ WorkspaceDialog: ({ children, footer, description }: { children?: ReactNode; footer?: ReactNode; description?: string }) => createElement("section", null, description, children, footer) }));
const jobId = "11111111-2222-4333-8444-555555555555";
function render(reason = "ready", failure = false, role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: false });
  const key = ["push-job-retry-preview", "actor", false, "admin", jobId];
  qc.setQueryData(key, { jobId, type: "acquire.search", status: "failed", retryAllowed: reason === "ready", reason, reviewToken: reason === "ready" ? `1234567890123.${"a".repeat(64)}` : null, expiresAt: reason === "ready" ? new Date(Date.now() + 300000).toISOString() : null });
  if (failure) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("refused") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(PushJobRetryPrompt, { jobId, onClose: () => undefined }))); } finally { qc.clear(); }
}
it("renders only authenticated review text, never the token or captured job payload", () => {
  const html = render();
  expect(html).toContain("Confirm and retry this task");
  expect(html).toContain("notification has not started anything");
  expect(html).not.toContain("1234567890123.");
});
it("disables denied, errored and non-admin confirmations", () => {
  expect(render("mode-blocked")).toMatch(/<button[^>]*disabled[^>]*>Confirm and retry this task/);
  expect(render("ready", true)).toMatch(/<button[^>]*disabled[^>]*>Confirm and retry this task/);
  expect(render("ready", false, "user")).not.toContain("Confirm and retry this task");
});

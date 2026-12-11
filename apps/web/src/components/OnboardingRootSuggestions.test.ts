import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { OnboardingRootSuggestions } from "./OnboardingRootSuggestions.js";
vi.mock("@tanstack/react-router", () => ({ Link: ({ children, to, hash }: { children?: ReactNode; to: string; hash?: string }) => createElement("a", { href: `${to}#${hash ?? ""}` }, children) }));
function render(failed = false, role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  const key = ["onboarding-root-suggestions", "actor", false, "admin"];
  qc.setQueryData(key, { suggestions: [
    { id: "movie", path: "/media/Films", suggestedDomain: "movie", fileCount: 3, countComplete: false, evidence: "folder-name", filesystem: { status: "unsupported-platform", type: null, pooled: null }, writable: false },
    { id: "unknown", path: "/media/Unknown", suggestedDomain: null, fileCount: null, countComplete: false, evidence: "unavailable", filesystem: { status: "unavailable", type: null, pooled: null }, writable: false },
  ], incomplete: true, reasons: ["entry-limit"], limits: { roots: 24, suggestions: 32, entries: 5000, directories: 512, depth: 4 } });
  if (failed) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("refused") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(OnboardingRootSuggestions))); } finally { qc.clear(); }
}
it("shows type suggestions and lower bounds without claiming unavailable counts or Linux mount facts", () => {
  const html = render();
  expect(html).toContain("At least 3 recognized media files");
  expect(html).toContain("File count unknown");
  expect(html).toContain("Media type needs review");
  expect(html).toContain("Filesystem / pool evidence unavailable");
  expect(html).toContain('href="/storage#root-folders"');
  expect(html).not.toContain("0 recognized media files");
});
it("hides cached paths after current-scope refusal and has no ordinary-user surface", () => {
  expect(render(true)).not.toContain("/media/Films");
  expect(render(false, "user")).toBe("");
});

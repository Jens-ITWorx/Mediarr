import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { AudioLanguageClaimNotice } from "./AudioLanguageClaimNotice.js";
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ history: { push: vi.fn() } }) }));
const mismatch = { state: "mismatch", claimedLanguage: "nl", measuredLanguages: ["en"], source: "import-release-claim", reason: "different-language", analyzedAt: "2026-11-16T10:00:00.000Z" };
const search = { resourceRef: "movie:11111111-2222-4333-8444-555555555555", title: "Canonical movie" };
function render(role: string, readReady = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(AudioLanguageClaimNotice, { value: mismatch, search, readReady }))); } finally { qc.clear(); }
}
it("shows dated, measured-versus-import warning and a reviewed search only to current admin/operator roles", () => {
  const html = render("admin");
  expect(html).toContain("At the last analysis"); expect(html).toContain("Dutch claimed, English measured");
  expect(html).toContain("not a live file check"); expect(html).toContain("Review replacement search");
  expect(render("operator")).toContain("Review replacement search");
  expect(render("user")).toContain("At the last analysis"); expect(render("user")).not.toContain("Review replacement search");
  expect(render("admin", false)).toBe("");
});
it("does not turn unknown, malformed or matching analysis into a mismatch warning", () => {
  for (const value of [undefined, { ...mismatch, state: "unknown", reason: "source-changed" }, { ...mismatch, source: null }, { ...mismatch, state: "match", measuredLanguages: ["nl"], reason: null }]) {
    expect(renderToStaticMarkup(createElement(AudioLanguageClaimNotice, { value, search, readReady: true }))).toBe("");
  }
});

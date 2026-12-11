import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { AudiobookChapterTitles } from "./AudiobookChapterTitles.js";
function render(role = "admin", readReady = true, manualEditing = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } }); qc.setQueryData(["operations-observe"], { observe: true });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(AudiobookChapterTitles, { editionId: "11111111-2222-4333-8444-555555555555", representations: [{ key: "22222222-2222-4333-8444-555555555555", label: "Recorded representation" }], chapters: [{ idx: 0, title: "Track 01", startSeconds: 0, endSeconds: 10 }], readReady, manualEditing, onRefresh: async () => undefined }))); } finally { qc.clear(); }
}
it("offers explicit Observe-safe source review and explains metadata-only scope before any write", () => {
  const html = render(); expect(html).toContain("whole-book title is never treated as a chapter title"); expect(html).toContain("audio bytes and embedded tags stay unchanged");
  expect(html).not.toMatch(/<button[^>]* disabled=""[^>]*>Preview source chapter titles/);
  expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Apply all 0 reviewed title changes/);
  expect(render("user")).toBe("");
});
it("pauses the proposal while manual editing or current representation reads are unknown", () => {
  expect(render("admin", true, true)).toContain("Finish or discard the manual chapter edit");
  expect(render("admin", true, true)).toMatch(/<button[^>]* disabled=""[^>]*>Preview source chapter titles/);
  expect(render("admin", false)).toContain("Current edition and representation reads are required");
  expect(render("admin", false)).toMatch(/<button[^>]* disabled=""[^>]*>Preview source chapter titles/);
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { BookEditionBibliography } from "./BookEditionBibliography.js";
import { BookTranslationCredits } from "./BookTranslationCredits.js";

const facts = {
  publisher: null, publishDate: null, year: null, pageCount: null, coverUrl: null,
  originalTitle: "Recorded original", translators: ["Recorded translator"], revision: "a".repeat(64),
  sourceProvider: null, creditsSourceProvider: "manual", fetchedAt: null,
};
function render(detailReady = true, role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: true });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(BookEditionBibliography, {
    workId: "work", editionId: "11111111-2222-4333-8444-555555555555", kind: "ebook", isbn: "9780306406157", facts, detailReady,
  }))); } finally { qc.clear(); }
}
it("keeps edition refresh and explicit credit writes disabled under Observe or unknown current detail", () => {
  expect(render()).toMatch(/<button[^>]*disabled[^>]*>Refresh edition metadata/);
  expect(render()).toContain('<fieldset disabled=""');
  expect(render()).toContain('value="Recorded original"');
  expect(render(false)).not.toContain('value="Recorded original"');
  expect(render(false)).toContain("A current edition read is required");
  expect(render(true, "user")).toBe("");
});
it("displays explicit credits as escaped text, omitting unavailable evidence", () => {
  const html = renderToStaticMarkup(createElement(BookTranslationCredits, { value: { ...facts, originalTitle: "<script>Original</script>" } }));
  expect(html).toContain("&lt;script&gt;Original&lt;/script&gt;");
  expect(html).toContain("Recorded translator");
  expect(renderToStaticMarkup(createElement(BookTranslationCredits, { value: null }))).toBe("");
});

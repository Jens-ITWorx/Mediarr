import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { LetterboxdDiaryFacts, LetterboxdImport, LetterboxdReviewRows } from "./LetterboxdImport.js";
import { formatNumber } from "../lib/format.js";
import type { LetterboxdReview } from "../lib/letterboxd-import.js";
const id = "11111111-2222-4333-8444-555555555555";
it("renders actor-only conscious type selection and shared watched-state warning before upload", () => {
  function render(role: string) { const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }); qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } }); qc.setQueryData(["operations-observe"], { observe: true }); try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(LetterboxdImport))); } finally { qc.clear(); } }
  expect(render("user")).toBe(""); const html = render("admin"); expect(html).toContain("never watchlist.csv"); expect(html).toContain("including a ratings import"); expect(html).toContain("Date column is not a viewing date"); expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Review CSV matches/);
});
it("shows only resolved movie selection, explicit unresolved reasons and previous-to-imported half-star values", () => {
  const review: LetterboxdReview = { expiresAt: "2026-11-16T12:00:00Z", totalRows: 2, scope: "household-presentation", matches: [{ movieId: id, rows: [2], title: "<Movie>", year: 2024, sourceKey: "/film/movie/", ratingHalfStars: 7, watchedDate: null, previousRating: 5, previousWatchedDate: null }], unresolved: [{ row: 3, title: "Unresolved", year: 2024, reason: "ambiguous" }] };
  const html = renderToStaticMarkup(createElement(LetterboxdReviewRows, { review, selected: new Set<string>(), onSelected: () => {}, disabled: false, page: 0, onPage: () => {} }));
  expect(html).toContain("&lt;Movie&gt;"); expect(html).toContain(`${formatNumber(3.5)} / 5 stars`); expect(html).toContain(`${formatNumber(2.5)} / 5 stars`); expect(html).toContain("Watched date unknown"); expect(html).toContain("Multiple matching movies; no automatic choice"); expect(html.match(/type="checkbox"/g)?.length).toBe(1);
});
it("keeps imported household facts separate from retention or filesystem evidence", () => {
  const html = renderToStaticMarkup(createElement(LetterboxdDiaryFacts, { value: { rating: 3.5, watchedDate: null, importedAt: "2026-11-16T12:00:00Z", scope: "household-presentation" } }));
  expect(html).toContain(`${formatNumber(3.5)} / 5 stars`); expect(html).toContain("Watched date unknown"); expect(html).toContain("not retention evidence"); expect(renderToStaticMarkup(createElement(LetterboxdDiaryFacts, { value: { rating: 3.5, scope: "retention" } }))).toBe("");
});

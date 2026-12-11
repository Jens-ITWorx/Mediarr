import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { EffectiveEpisodeOrder, SeriesOrderExamples, SeriesOrderReasons } from "./SeriesOrderEvidence.js";
import { SeriesEpisodeOrder } from "./SeriesEpisodeOrder.js";
import type { SeriesOrderView } from "../lib/series-episode-order.js";
it("shows absolute numbers separately without a fabricated season and makes unknown explicit", () => {
  const html = renderToStaticMarkup(createElement(EffectiveEpisodeOrder, { value: { kind: "absolute", season: null, episode: 23, absolute: 23 } }));
  expect(html).toContain("Absolute 23"); expect(html).not.toContain("S00");
  expect(renderToStaticMarkup(createElement(EffectiveEpisodeOrder, { value: null }))).toContain("Selected numbering unavailable");
  expect(renderToStaticMarkup(createElement(EffectiveEpisodeOrder, { value: undefined }))).toBe("");
});
it("labels bounded samples and translates review reasons while preserving escaped technical evidence", () => {
  const view: SeriesOrderView = { revision: "a".repeat(64), selected: { kind: "absolute", providerOrderId: "actual" }, status: "selected", counts: { episodes: 1, mapped: 1, changed: 1, unmapped: 0 }, examples: [{ episodeId: "11111111-2222-4333-8444-555555555555", providerEpisodeId: "101", from: { season: 1, episode: 3, absolute: null }, to: { season: null, episode: 1, absolute: 1 } }], reviewReasons: ["unmapped-canonical-episodes"] };
  const html = renderToStaticMarkup(createElement(SeriesOrderExamples, { view }));
  expect(html).toContain("At most 20 examples"); expect(html).toContain("S01E03"); expect(html).toContain("Absolute 1"); expect(html).not.toContain("S00"); expect(html).toContain("does not map uniquely");
  expect(renderToStaticMarkup(createElement(SeriesOrderReasons, { reasons: ["<unrecognized>"] }))).toContain("&lt;unrecognized&gt;");
});
it("keeps explicit provider review available in Observe but write controls disabled, without household admin actions", () => {
  const render = (role: string) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } }); qc.setQueryData(["operations-observe"], { observe: true });
    try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(SeriesEpisodeOrder, { seriesId: "11111111-2222-4333-8444-555555555555", title: "Series", detailReady: true }))); } finally { qc.clear(); }
  };
  const html = render("admin"); expect(html).toContain("These read-only reviews are available in Observe"); expect(html).toMatch(/<button[^>]*disabled[^>]*>Save reviewed order/);
  expect(render("user")).not.toContain("Save reviewed order");
});

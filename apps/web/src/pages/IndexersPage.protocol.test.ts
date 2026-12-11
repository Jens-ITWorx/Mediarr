import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { IndexerEditor } from "./IndexersPage.js";

type EditorRow = NonNullable<Parameters<typeof IndexerEditor>[0]["row"]>;

function render(protocol: EditorRow["protocol"], releaseProtocol: EditorRow["releaseProtocol"], extra: Partial<EditorRow> = {}) {
  const row: EditorRow = {
    id: "fixture",
    name: "Fixture",
    protocol,
    releaseProtocol,
    url: "https://example.invalid/feed",
    enabled: true,
    priority: 0,
    hasApiKey: false,
    categories: [],
    definitionId: protocol === "definition" ? "fixture" : null,
    requestDelayMs: null,
    rateLimitPerHour: null,
    queryLimitPerDay: null,
    grabLimitPerDay: null,
    minimumSeeders: null,
    seedRatio: null,
    seedTimeMinutes: null,
    state: "untested",
    evidenceAt: null,
    lastSuccessAt: null,
    lastError: null,
    disabledUntil: null,
    searches24h: 0,
    failures24h: 0,
    ...extra,
  };
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(IndexerEditor, { row, effectsDisabled: false, disabledReason: "" })
    )
  );
}

describe("indexer release transport editor", () => {
  it("shows an explicitly configured timeout with its supported bounds", () => {
    const html = render("torznab", "torrent", { requestTimeoutMs: 90_000 });
    expect(html).toContain("Request timeout (ms)");
    expect(html).toMatch(/id="fixture-timeout"[^>]*min="1000"[^>]*max="120000"[^>]*value="90000"/);
  });
  it("offers an explicit RSS transport choice and preserves the saved selection", () => {
    const unknown = render("rss", "unknown");
    expect(unknown).toContain("Release transport");
    expect(unknown).toMatch(/<option value="unknown" selected=""/);
    expect(unknown).toContain("cannot be acquired");
    expect(render("rss", "usenet")).toMatch(/<option value="usenet" selected=""/);
  });

  it("explains how definition transport is declared", () => {
    const html = render("definition", "unknown");
    expect(html).toContain("protocol: torrent");
    expect(html).toContain("protocol: usenet");
  });
});

describe("indexer FlareSolverr proxy editor", () => {
  it("keeps the proxy off by default", () => {
    const html = render("torznab", "torrent");
    expect(html).not.toContain("FlareSolverr URL");
    expect(html).not.toContain("Chromium inside FlareSolverr");
  });

  it("requires the risk acknowledgement before a FlareSolverr proxy can be saved", () => {
    const html = render("torznab", "torrent", { proxy: { kind: "flaresolverr", url: "http://solver.lan:8191", acknowledgeRisk: false } });
    expect(html).toMatch(/<option value="flaresolverr" selected=""/);
    expect(html).toContain("Chromium inside FlareSolverr can still reach LAN and localhost addresses through page scripts");
    expect(html).toMatch(/<input type="checkbox"[^>]*required=""/);
    expect(html).not.toMatch(/<input type="checkbox"[^>]*checked=""[^>]*required=""/);
    expect(html).toContain("needs an http(s) URL and the risk acknowledgement");
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
  });

  it("allows saving once the risk is acknowledged", () => {
    const html = render("torznab", "torrent", { proxy: { kind: "flaresolverr", url: "http://solver.lan:8191", acknowledgeRisk: true } });
    expect(html).toMatch(/<input type="checkbox"[^>]*checked=""/);
    expect(html).not.toContain("needs an http(s) URL and the risk acknowledgement");
    expect(html).not.toMatch(/<button type="submit"[^>]*disabled=""/);
  });
});

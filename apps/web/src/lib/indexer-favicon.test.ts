import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { IndexerFaviconMark } from "../components/IndexerFavicon.js";
import {
  indexerFaviconPath,
  indexerLetter,
  isIndexerWebsiteSaved,
  normalizedIndexerWebsite,
  readIndexerWebsite,
} from "./indexer-favicon.js";
const id = "11111111-2222-4333-8444-555555555555",
  revision = "a".repeat(64),
  nextRevision = "b".repeat(64);
it("uses only the exact authenticated local icon route and keeps a lazy decorative letter fallback", () => {
  expect(indexerFaviconPath(id)).toBe(`/api/v1/indexers/${id}/favicon`);
  for (const bad of ["../private", "https://tracker.example/favicon.ico", "invalid?key=secret"])
    expect(indexerFaviconPath(bad)).toBeNull();
  const html = renderToStaticMarkup(
    createElement(IndexerFaviconMark, { id, name: "Example", ready: true })
  );
  expect(html).toContain(`src="/api/v1/indexers/${id}/favicon"`);
  expect(html).toContain('loading="lazy"');
  expect(html).toContain('alt=""');
  expect(html).toContain('aria-hidden="true"');
  expect(html).not.toContain("https://");
  expect(indexerLetter(" Example")).toBe("E");
  expect(indexerLetter("")).toBe("?");
});
it("does not load any icon when the parent/current account is unknown", () => {
  const html = renderToStaticMarkup(
    createElement(IndexerFaviconMark, { id, name: "Example", ready: false })
  );
  expect(html).toContain("E");
  expect(html).not.toContain("<img");
});
it("accepts explicit public HTTPS origins and rejects API paths, credentials, secret queries and local origins", () => {
  expect(normalizedIndexerWebsite("https://tracker.example/")).toBe("https://tracker.example");
  for (const value of [
    "https://tracker.example/api",
    "https://tracker.example?apikey=secret",
    "https://user:pass@tracker.example",
    "https://tracker.example#part",
    "https://tracker.example:8443",
    "http://tracker.example",
    "https://localhost",
    "https://127.0.0.1",
    "https://10.0.0.1",
    "https://[::1]",
  ])
    expect(normalizedIndexerWebsite(value)).toBeNull();
});
it("requires versioned normalized readback and exact operator/fallback acknowledgement semantics", () => {
  const result = {
    websiteOrigin: "https://tracker.example",
    revision: nextRevision,
    source: "operator",
  };
  expect(readIndexerWebsite(result)).not.toBeNull();
  expect(
    readIndexerWebsite({ ...result, websiteOrigin: "https://tracker.example/api" })
  ).toBeNull();
  expect(readIndexerWebsite({ ...result, revision: "invalid" })).toBeNull();
  expect(isIndexerWebsiteSaved(result, revision, result.websiteOrigin)).toBe(true);
  expect(isIndexerWebsiteSaved(result, nextRevision, result.websiteOrigin)).toBe(false);
  expect(isIndexerWebsiteSaved(result, revision, "https://other.example")).toBe(false);
  expect(isIndexerWebsiteSaved(result, revision, null)).toBe(false);
  expect(isIndexerWebsiteSaved({ ...result, source: "definition" }, revision, null)).toBe(true);
  expect(
    isIndexerWebsiteSaved({ ...result, websiteOrigin: null, source: "unknown" }, revision, null)
  ).toBe(true);
});

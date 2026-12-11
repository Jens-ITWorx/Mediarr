import { describe, expect, it } from "vitest";
import {
  EMPTY_CATALOG_FILTER,
  catalogLanguages,
  filterIndexerCatalog,
  presetFromCatalog,
  type IndexerCatalogEntry,
} from "./indexer-catalog.js";

const entry = (over: Partial<IndexerCatalogEntry>): IndexerCatalogEntry => ({
  id: "x",
  name: "X",
  description: null,
  language: "en-US",
  privacy: "public",
  protocol: "torrent",
  url: "https://x.example/",
  needsLogin: false,
  inUse: false,
  ...over,
});

const entries = [
  entry({ id: "alpha", name: "Alpha Tracker", privacy: "private", language: "nl-NL", needsLogin: true }),
  entry({ id: "beta", name: "Beta", description: "alpha mirror", protocol: null }),
  entry({ id: "gamma", name: "Gamma Usenet", protocol: "usenet" }),
];

describe("indexer catalogue", () => {
  it("lists languages once, sorted", () => {
    expect(catalogLanguages(entries)).toEqual(["en-US", "nl-NL"]);
  });

  it("matches every query word and ranks name hits first", () => {
    expect(filterIndexerCatalog(entries, { ...EMPTY_CATALOG_FILTER, query: "alpha" }).map((e) => e.id)).toEqual(["alpha", "beta"]);
    expect(filterIndexerCatalog(entries, { ...EMPTY_CATALOG_FILTER, query: "alpha mirror" }).map((e) => e.id)).toEqual(["beta"]);
  });

  it("filters on privacy, protocol (unknown included) and language", () => {
    expect(filterIndexerCatalog(entries, { ...EMPTY_CATALOG_FILTER, privacy: "private" }).map((e) => e.id)).toEqual(["alpha"]);
    expect(filterIndexerCatalog(entries, { ...EMPTY_CATALOG_FILTER, protocol: "unknown" }).map((e) => e.id)).toEqual(["beta"]);
    expect(filterIndexerCatalog(entries, { ...EMPTY_CATALOG_FILTER, protocol: "usenet" }).map((e) => e.id)).toEqual(["gamma"]);
    expect(filterIndexerCatalog(entries, { ...EMPTY_CATALOG_FILTER, language: "nl-NL" }).map((e) => e.id)).toEqual(["alpha"]);
  });

  it("prefills a definition indexer from the chosen entry", () => {
    expect(presetFromCatalog(entries[0]!)).toEqual({ name: "Alpha Tracker", protocol: "definition", definitionId: "alpha", url: "https://x.example/" });
    expect(presetFromCatalog(entry({ url: null })).url).toBe("");
  });
});

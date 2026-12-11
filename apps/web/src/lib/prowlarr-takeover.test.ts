import { describe, expect, it } from "vitest";
import { takeoverBlock, takeoverEligibleIds, takeoverPreview } from "./prowlarr-takeover.js";

const missing = [
  { prowlarrId: 7, name: "Usenet One", enable: true, protocol: "usenet", privacy: "private", priority: 10, supportsSearch: true, reason: "" },
  { prowlarrId: 3, name: "Torrent", enable: false, protocol: "torrent", privacy: "public", priority: 25, reason: "" },
  { prowlarrId: 9, name: "Odd", enable: true, protocol: "unknown", privacy: null, reason: "" },
  { prowlarrId: 11, name: "RSS only", enable: true, protocol: "torrent", privacy: null, supportsSearch: false, reason: "" },
];

describe("ST120 Prowlarr takeover preview", () => {
  it("blocks unknown protocols and indexers without search", () => {
    expect(missing.map(takeoverBlock)).toEqual([null, null, "unknown_protocol", "no_search"]);
    expect(takeoverEligibleIds(missing)).toEqual([7, 3]);
  });
  it("shows exactly the endpoint, protocol and state each selected indexer becomes", () => {
    expect(takeoverPreview("http://prowlarr:9696/", missing, new Set([7, 3, 9]))).toEqual([
      { prowlarrId: 3, name: "Torrent (Prowlarr)", protocol: "torznab", endpoint: "http://prowlarr:9696/3/api", enabled: false, priority: 25 },
      { prowlarrId: 7, name: "Usenet One (Prowlarr)", protocol: "newznab", endpoint: "http://prowlarr:9696/7/api", enabled: true, priority: 10 },
    ]);
  });
});
